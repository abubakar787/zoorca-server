import mongoose from "mongoose";
import { ObjectId } from "mongodb";
import type { ClientSession, Filter } from "mongodb";
import { env } from "../../config/env.js";
import { ListingService } from "../listings/listing.service.js";
import { validSchedule } from "./product-update.validation.js";
import type {
  CreateProductUpdate, PatchProductUpdate, AdminProductUpdateQuery,
} from "./product-update.validation.js";

interface ProductUpdate extends CreateProductUpdate {
  _id: ObjectId;
  revision: number;
  createdAt: Date;
  updatedAt: Date;
  createdBy: string;
  updatedBy: string;
}

export class ProductUpdateError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = "ProductUpdateError";
  }
}

const client = () => mongoose.connection.getClient();
const db = () => client().db(env.DB_NAME);
const updates = () => db().collection<ProductUpdate>("productUpdates");
const tx = <T>(work: (session: ClientSession) => Promise<T>) =>
  client().withSession(session => session.withTransaction(() => work(session), {
    readPreference: "primary", writeConcern: { w: "majority" },
  }));

let indexPromise: Promise<void> | undefined;
const ensureIndexes = async () => {
  if (!indexPromise) {
    indexPromise = (async () => {
      await updates().createIndex({ isActive: 1, priority: -1, createdAt: -1, _id: -1 }, {
        name: "product_update_visible_priority",
      });
      await updates().createIndex({ createdAt: -1, _id: -1 }, { name: "product_update_admin_date" });
    })();
  }
  try { await indexPromise; }
  catch (error) { indexPromise = undefined; throw error; }
};

const requireAdmin = async (id: string, session: ClientSession) => {
  const ids: (string | ObjectId)[] = /^[a-fA-F0-9]{24}$/.test(id) ? [id, new ObjectId(id)] : [id];
  const actor = await db().collection<{ _id: ObjectId | string; role: string; isBanned?: boolean }>("user")
    .findOne({ _id: { $in: ids }, role: "admin", isBanned: { $ne: true } }, { session, projection: { _id: 1 } });
  if (!actor) throw new ProductUpdateError(403, "Access forbidden");
  return String(actor._id);
};
const scheduleState = (d: ProductUpdate, now: Date) => {
  if (!d.isActive) return "hidden";
  if (d.endsAt && d.endsAt <= now) return "expired";
  if (d.startsAt && d.startsAt > now) return "scheduled";
  return "live";
};
const adminView = (d: ProductUpdate, now = new Date()) => ({
  id: d._id.toHexString(), message: d.message, href: d.href,
  priority: d.priority, durationSeconds: d.durationSeconds,
  isActive: d.isActive, startsAt: d.startsAt, endsAt: d.endsAt,
  state: scheduleState(d, now), revision: d.revision, createdAt: d.createdAt, updatedAt: d.updatedAt,
});
const audit = (actor: string, action: "create" | "update", d: ProductUpdate, session: ClientSession) =>
  db().collection("auditEvents").insertOne({
    actor: { id: actor, role: "admin" }, action: "productUpdate." + action,
    resource: { type: "productUpdate", id: d._id.toHexString() },
    timestamp: new Date(), metadata: { revision: d.revision, isActive: d.isActive, priority: d.priority },
  }, { session });

const create = async (actor: string, input: CreateProductUpdate) => {
  await ensureIndexes();
  return tx(async session => {
    const admin = await requireAdmin(actor, session);
    const now = new Date();
    const d: ProductUpdate = {
      ...input, _id: new ObjectId(), revision: 1, createdAt: now, updatedAt: now,
      createdBy: admin, updatedBy: admin,
    };
    await updates().insertOne(d, { session });
    await audit(admin, "create", d, session);
    return adminView(d);
  });
};

const patch = async (actor: string, id: string, input: PatchProductUpdate) => {
  await ensureIndexes();
  return tx(async session => {
    const admin = await requireAdmin(actor, session);
    const before = await updates().findOne({ _id: new ObjectId(id) }, { session });
    if (!before) throw new ProductUpdateError(404, "Announcement not found");
    if (before.revision !== input.revision) {
      throw new ProductUpdateError(409, "Announcement changed; reload before saving");
    }
    const fields: CreateProductUpdate = {
      message: input.message ?? before.message,
      href: input.href === undefined ? before.href : input.href,
      priority: input.priority ?? before.priority,
      durationSeconds: input.durationSeconds ?? before.durationSeconds,
      isActive: input.isActive ?? before.isActive,
      startsAt: input.startsAt === undefined ? before.startsAt : input.startsAt,
      endsAt: input.endsAt === undefined ? before.endsAt : input.endsAt,
    };
    if (!validSchedule(fields.startsAt, fields.endsAt)) {
      throw new ProductUpdateError(400, "End must be after start");
    }
    const after: ProductUpdate = {
      ...before, ...fields, updatedBy: admin, updatedAt: new Date(), revision: before.revision + 1,
    };
    const result = await updates().updateOne({ _id: before._id, revision: before.revision }, {
      $set: { ...fields, updatedBy: admin, updatedAt: after.updatedAt, revision: after.revision },
    }, { session });
    if (result.matchedCount !== 1) throw new ProductUpdateError(409, "Announcement changed; reload before saving");
    await audit(admin, "update", after, session);
    return adminView(after);
  });
};

const adminDetail = async (id: string) => {
  await ensureIndexes();
  const d = await updates().findOne({ _id: new ObjectId(id) });
  if (!d) throw new ProductUpdateError(404, "Announcement not found");
  return adminView(d);
};
const escapeRegex = (value: string) => new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");

const adminList = async (query: AdminProductUpdateQuery) => {
  await ensureIndexes();
  const filter: Filter<ProductUpdate> = {};
  if (query.visibility !== undefined) filter.isActive = query.visibility === "active";
  if (query.q) filter.message = escapeRegex(query.q);
  const [rows, total] = await Promise.all([
    updates().find(filter, { maxTimeMS: 10_000 }).sort({ createdAt: -1, _id: -1 })
      .skip((query.page - 1) * query.limit).limit(query.limit).toArray(),
    updates().countDocuments(filter, { maxTimeMS: 10_000 }),
  ]);
  const now = new Date();
  return { data: rows.map(row => adminView(row, now)), meta: {
    page: query.page, limit: query.limit, total, totalPages: Math.ceil(total / query.limit),
  } };
};

const PRODUCT_LIMIT = 10;
const ANNOUNCEMENT_LIMIT = 5;

// Do not build a second listing-visibility query. Reuse the same service that
// powers public browse, so moderation, reservations, seller and category state
// apply immediately to the ticker too. No cached copies of listing titles/prices.
const publicFeed = async () => {
  await ensureIndexes();
  const now = new Date();
  const filter: Filter<ProductUpdate> = {
    isActive: true,
    $and: [
      { $or: [{ startsAt: null }, { startsAt: { $lte: now } }] },
      { $or: [{ endsAt: null }, { endsAt: { $gt: now } }] },
    ],
  };
  const [announcements, listings] = await Promise.all([
    updates().find(filter, { maxTimeMS: 10_000 })
      .sort({ priority: -1, createdAt: -1, _id: -1 }).limit(ANNOUNCEMENT_LIMIT).toArray(),
    ListingService.list({ kind: "public" }, { q: "", page: 1, limit: PRODUCT_LIMIT, sort: "newest" }),
  ]);
  return {
    data: [
      ...announcements.map(a => ({
        id: "announcement:" + a._id.toHexString(), kind: "announcement" as const,
        message: a.message, href: a.href, durationSeconds: a.durationSeconds,
      })),
      ...listings.data.map(l => ({
        id: "product:" + l.id, kind: "product" as const,
        listingId: l.id, title: l.title, price: l.price, currency: l.currency,
        href: "/listings/" + l.id, durationSeconds: 5,
      })),
    ],
    meta: { refreshAfterSeconds: 30, productCount: listings.data.length, announcementCount: announcements.length },
  };
};

export const ProductUpdateService = { publicFeed, adminList, adminDetail, create, patch };
