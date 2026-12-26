import mongoose from "mongoose";
import { createHmac } from "node:crypto";
import { ObjectId } from "mongodb";
import type { ClientSession, Document, Filter, Sort } from "mongodb";
import { env } from "../../config/env.js";
import { CategoryError, lockActiveCategory } from "../categories/category.service.js";
import type {
  CreateListingInput, UpdateListingInput, ListingQuery, ModerationInput, FeaturedInput, ListingCondition,
} from "./listing.validation.js";

type Status = "pending" | "active" | "rejected" | "sold";
type ListingImage = { mediaId: ObjectId; url: string; width: number; height: number };
interface ListingDocument {
  _id: ObjectId;
  sellerId: string;
  categoryId: ObjectId;
  title: string;
  description: string;
  condition: ListingCondition;
  priceMinor: number;
  currency: "BDT";
  location: string;
  images: ListingImage[];
  sizes: string[];
  colors: string[];
  status: Status;
  isArchived: boolean;
  archivedAt: Date | null;
  isFeatured: boolean;
  views: number;
  publishedAt: Date | null;
  reservedOrderId: ObjectId | null;
  reservationExpiry: Date | null;
  moderationReason: string | null;
  revision: number;
  createdAt: Date;
  updatedAt: Date;
}
interface Actor extends Document {
  _id: ObjectId | string;
  role: string;
  name: string;
  sellerStatus?: string;
  sellerSuspended?: boolean;
  isBanned?: boolean;
}
interface Media extends Document {
  _id: ObjectId;
  ownerId: string;
  purpose: string;
  status: string;
  visibility: string;
  url: string | null;
  width: number;
  height: number;
}
interface ListingRow extends ListingDocument {
  categoryInfo?: { name: string; slug: string; isActive: boolean };
  sellerInfo?: { _id: string; name: string; image?: string };
}

export class ListingError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = "ListingError";
  }
}

const client = () => mongoose.connection.getClient();
const db = () => client().db(env.DB_NAME);
const listings = () => db().collection<ListingDocument>("listings");
const users = () => db().collection<Actor>("user");
const ids = (id: string): (ObjectId | string)[] =>
  /^[a-fA-F0-9]{24}$/.test(id) ? [id, new ObjectId(id)] : [id];
const eligibleSeller = {
  role: "seller", sellerStatus: "approved", sellerSuspended: { $ne: true }, isBanned: { $ne: true },
};
const eligibleListing: Filter<ListingDocument> = {
  status: "active", isArchived: false, reservedOrderId: null,
};

let indexPromise: Promise<void> | undefined;
const ensureIndexes = async () => {
  if (!indexPromise) indexPromise = (async () => {
    const l = listings();
    await l.createIndex({ categoryId: 1, status: 1, priceMinor: 1 }, { name: "listing_category_status_price" });
    await l.createIndex({ sellerId: 1, status: 1, updatedAt: -1 }, { name: "listing_seller_status_date" });
    await l.createIndex({ status: 1, isArchived: 1, publishedAt: -1, _id: -1 }, { name: "listing_public_date" });
    await l.createIndex({ status: 1, views: -1, _id: -1 }, { name: "listing_public_views" });
    await db().collection("listingViewWindows").createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0, name: "listing_view_expiry" });
  })();
  try { await indexPromise; } catch (error) { indexPromise = undefined; throw error; }
};
const tx = <T>(work: (session: ClientSession) => Promise<T>) =>
  client().withSession(session => session.withTransaction(() => work(session), {
    readPreference: "primary", writeConcern: { w: "majority" },
  }));
const requireActor = async (id: string, role: "seller" | "admin", session: ClientSession) => {
  const actor = await users().findOne({
    _id: { $in: ids(id) },
    ...(role === "seller" ? eligibleSeller : { role: "admin", isBanned: { $ne: true } }),
  }, { session, projection: { _id: 1 } });
  if (!actor) throw new ListingError(403, "Access forbidden");
  return actor._id.toString();
};
const lockCategory = async (categoryId: ObjectId, session: ClientSession) => {
  try { await lockActiveCategory(categoryId, session); }
  catch (error) {
    if (error instanceof CategoryError) throw new ListingError(error.status, error.message);
    throw error;
  }
};
const loadImages = async (ownerId: string, imageIds: string[], session: ClientSession): Promise<ListingImage[]> => {
  const documents = await db().collection<Media>("media").find({
    _id: { $in: imageIds.map(id => new ObjectId(id)) },
    ownerId, purpose: "product", visibility: "public", status: "ready",
  }, { session }).toArray();
  const map = new Map(documents.map(d => [d._id.toHexString(), d]));
  return imageIds.map(id => {
    const document = map.get(id.toLowerCase());
    if (!document?.url || !document.url.startsWith("https://")) {
      throw new ListingError(400, "Select ready product images uploaded by your account");
    }
    return { mediaId: document._id, url: document.url, width: document.width, height: document.height };
  });
};

const safeListing = (d: ListingRow, privateView: boolean) => ({
  id: d._id.toString(), sellerId: d.sellerId, title: d.title, description: d.description,
  categoryId: d.categoryId.toString(), category: d.categoryInfo?.name ?? null,
  categorySlug: d.categoryInfo?.slug ?? null,
  seller: d.sellerInfo ? { id: d.sellerInfo._id, name: d.sellerInfo.name } : null,
  price: d.priceMinor / 100, currency: d.currency,
  condition: d.condition, location: d.location, images: d.images.map(image => image.url),
  sizes: d.sizes, colors: d.colors, status: d.status, isFeatured: d.isFeatured,
  views: d.views, publishedAt: d.publishedAt, createdAt: d.createdAt, updatedAt: d.updatedAt,
  ...(privateView ? {
    mediaIds: d.images.map(image => image.mediaId.toString()),
    isArchived: d.isArchived, archivedAt: d.archivedAt,
    isReserved: d.reservedOrderId !== null, moderationReason: d.moderationReason,
    revision: d.revision,
  } : {}),
});
const audit = (actorId: string, role: string, action: string, d: ListingDocument, session: ClientSession) =>
  db().collection("auditEvents").insertOne({
    actor: { id: actorId, role }, action: "listing." + action,
    resource: { type: "listing", id: d._id.toString() },
    timestamp: new Date(), metadata: { status: d.status, isArchived: d.isArchived, revision: d.revision },
  }, { session });
const notifyDecision = (d: ListingDocument, decision: string, session: ClientSession) =>
  db().collection("notifications").insertOne({
    userId: d.sellerId, type: "listing_moderation",
    title: "Listing " + decision, message: "Your product listing has been " + decision + ". Review your listing for details.",
    resourceType: "listing", resourceId: d._id.toString(), readAt: null,
    dedupeKey: "listing:" + d._id.toString() + ":" + d.revision + ":" + decision, createdAt: new Date(),
  }, { session });

const getOwned = async (id: string, sellerId: string, session: ClientSession) => {
  const d = await listings().findOne({ _id: new ObjectId(id), sellerId }, { session });
  if (!d) throw new ListingError(404, "Listing not found");
  return d;
};
const getAdmin = async (id: string, session: ClientSession) => {
  const d = await listings().findOne({ _id: new ObjectId(id) }, { session });
  if (!d) throw new ListingError(404, "Listing not found");
  return d;
};
const editable = (d: ListingDocument) => {
  if (d.isArchived || d.status === "sold" || d.reservedOrderId) {
    throw new ListingError(409, "Archived, sold or reserved listings cannot be changed");
  }
};
const write = async (before: ListingDocument, patch: Partial<ListingDocument>, session: ClientSession) => {
  const after: ListingDocument = { ...before, ...patch, revision: before.revision + 1, updatedAt: new Date() };
  const changes = { ...patch, revision: after.revision, updatedAt: after.updatedAt };
  const result = await listings().updateOne({ _id: before._id, revision: before.revision }, { $set: changes }, { session });
  if (result.matchedCount !== 1) throw new ListingError(409, "Listing changed; reload before retrying");
  return after;
};

const create = async (actor: string, input: CreateListingInput) => {
  await ensureIndexes();
  return tx(async session => {
    const sellerId = await requireActor(actor, "seller", session);
    const categoryId = new ObjectId(input.categoryId);
    await lockCategory(categoryId, session);
    const images = await loadImages(sellerId, input.mediaIds, session);
    const now = new Date();
    const d: ListingDocument = {
      _id: new ObjectId(), sellerId, categoryId, images,
      title: input.title, description: input.description, priceMinor: Math.round(input.price * 100),
      currency: "BDT", condition: input.condition, location: input.location,
      sizes: input.sizes, colors: input.colors,
      status: "pending", isArchived: false, archivedAt: null, isFeatured: false,
      views: 0, publishedAt: null, reservedOrderId: null, reservationExpiry: null,
      moderationReason: null, revision: 1, createdAt: now, updatedAt: now,
    };
    await listings().insertOne(d, { session });
    await audit(sellerId, "seller", "create", d, session);
    return safeListing(d, true);
  });
};

const update = (actor: string, id: string, input: UpdateListingInput) => tx(async session => {
  const sellerId = await requireActor(actor, "seller", session);
  const before = await getOwned(id, sellerId, session);
  editable(before);
  const categoryId = input.categoryId ? new ObjectId(input.categoryId) : before.categoryId;
  await lockCategory(categoryId, session);
  const images = input.mediaIds ? await loadImages(sellerId, input.mediaIds, session) : before.images;
  const patch: Partial<ListingDocument> = {
    categoryId, images,
    title: input.title ?? before.title, description: input.description ?? before.description,
    condition: input.condition ?? before.condition, location: input.location ?? before.location,
    priceMinor: input.price === undefined ? before.priceMinor : Math.round(input.price * 100),
    sizes: input.sizes ?? before.sizes, colors: input.colors ?? before.colors,
  };
  const changed = Object.entries(patch).some(([k, v]) =>
    JSON.stringify(v) !== JSON.stringify(before[k as keyof ListingDocument]));
  if (!changed) return { data: safeListing(before, true), changed: false };
  const after = await write(before, {
    ...patch, status: "pending", isFeatured: false, publishedAt: null, moderationReason: null,
  }, session);
  await audit(sellerId, "seller", "update", after, session);
  return { data: safeListing(after, true), changed: true };
});

const archive = (actor: string, id: string) => tx(async session => {
  const sellerId = await requireActor(actor, "seller", session);
  const before = await getOwned(id, sellerId, session);
  if (before.isArchived) return { data: safeListing(before, true), changed: false };
  if (before.reservedOrderId) throw new ListingError(409, "Reserved listings cannot be archived");
  const after = await write(before, { isArchived: true, archivedAt: new Date(), isFeatured: false }, session);
  await audit(sellerId, "seller", "archive", after, session);
  return { data: safeListing(after, true), changed: true };
});

const moderate = (actor: string, id: string, input: ModerationInput) => tx(async session => {
  const adminId = await requireActor(actor, "admin", session);
  const before = await getAdmin(id, session);
  if (before.revision !== input.revision) throw new ListingError(409, "Listing changed; reload before reviewing");
  if (before.reservedOrderId) throw new ListingError(409, "Reserved listings cannot be moderated");
  let patch: Partial<ListingDocument>;
  if (input.decision === "archived") {
    if (before.isArchived) return { data: safeListing(before, true), changed: false };
    patch = { isArchived: true, archivedAt: new Date(), isFeatured: false, moderationReason: input.reason ?? null };
  } else {
    editable(before);
    if (before.status !== "pending") throw new ListingError(409, "Only pending listings can be reviewed");
    if (input.decision === "approved") {
      await lockCategory(before.categoryId, session);
      await requireActor(before.sellerId, "seller", session);
      // Revalidate uploaded images before making the listing public.
      await loadImages(before.sellerId, before.images.map(image => image.mediaId.toString()), session);
      patch = { status: "active", publishedAt: new Date(), moderationReason: null };
    } else {
      patch = { status: "rejected", isFeatured: false, publishedAt: null, moderationReason: input.reason ?? null };
    }
  }
  const after = await write(before, patch, session);
  await audit(adminId, "admin", input.decision, after, session);
  await notifyDecision(after, input.decision, session);
  return { data: safeListing(after, true), changed: true };
});

const feature = (actor: string, id: string, input: FeaturedInput) => tx(async session => {
  const adminId = await requireActor(actor, "admin", session);
  const before = await getAdmin(id, session);
  if (before.revision !== input.revision) throw new ListingError(409, "Listing changed; reload before reviewing");
  if (input.isFeatured) {
    if (before.status !== "active") throw new ListingError(409, "Only active listings can be featured");
    editable(before);
    await lockCategory(before.categoryId, session);
    await requireActor(before.sellerId, "seller", session);
  }
  if (before.isFeatured === input.isFeatured) return { data: safeListing(before, true), changed: false };
  const after = await write(before, { isFeatured: input.isFeatured }, session);
  await audit(adminId, "admin", "feature", after, session);
  return { data: safeListing(after, true), changed: true };
});

// Shared visibility pipeline: use for browse, featured, details and later AI/marquee.
// Check live category and seller eligibility before pagination or returning any row.
const joins = (publicOnly: boolean): Document[] => [
  { $lookup: { from: "categories", localField: "categoryId", foreignField: "_id",
    pipeline: [
      ...(publicOnly ? [{ $match: { isActive: true } }] : []),
      { $project: { _id: 0, name: 1, slug: 1, isActive: 1 } },
    ], as: "categories" } },
  { $lookup: { from: "user", let: { sellerId: "$sellerId" }, pipeline: [
    { $match: { ...(publicOnly ? eligibleSeller : {}),
      $expr: { $eq: [{ $toString: "$_id" }, "$$sellerId"] } } },
    { $project: { _id: { $toString: "$_id" }, name: 1 } },
  ], as: "sellers" } },
  ...(publicOnly ? [{ $match: { "categories.0": { $exists: true }, "sellers.0": { $exists: true } } }] : []),
  { $set: { categoryInfo: { $arrayElemAt: ["$categories", 0] }, sellerInfo: { $arrayElemAt: ["$sellers", 0] } } },
  { $unset: ["categories", "sellers"] },
];

const escapeRegex = (value: string) => new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
type Scope = { kind: "public"; featured?: boolean; sellerId?: string }
  | { kind: "seller"; sellerId: string } | { kind: "admin" };
const buildPipeline = (scope: Scope, query: ListingQuery): Document[] => {
  const publicOnly = scope.kind === "public";
  const match: Filter<ListingDocument> = publicOnly ? { ...eligibleListing } : {};
  if ("sellerId" in scope && scope.sellerId) match.sellerId = scope.sellerId;
  if (scope.kind === "admin" && query.sellerId) match.sellerId = query.sellerId;
  if (scope.kind === "public" && scope.featured) match.isFeatured = true;
  if (!publicOnly && query.status) match.status = query.status;
  if (!publicOnly && query.archived !== undefined) match.isArchived = query.archived === "true";
  if (query.q) match.$or = [{ title: escapeRegex(query.q) }, { description: escapeRegex(query.q) }];
  if (query.condition) match.condition = query.condition;
  if (query.location) match.location = escapeRegex(query.location);
  // Exact attribute matches, escaped before use as regex, before sorting/pagination.
  if (query.size) match.sizes = new RegExp("^" + escapeRegex(query.size).source + "$", "i");
  if (query.color) match.colors = new RegExp("^" + escapeRegex(query.color).source + "$", "i");
  if (query.minPrice !== undefined || query.maxPrice !== undefined) {
    match.priceMinor = {
      ...(query.minPrice !== undefined ? { $gte: Math.round(query.minPrice * 100) } : {}),
      ...(query.maxPrice !== undefined ? { $lte: Math.round(query.maxPrice * 100) } : {}),
    };
  }
  return [{ $match: match }, ...joins(publicOnly),
    ...(query.category ? [{ $match: { "categoryInfo.slug": query.category } }] : [])];
};
const sorting = (query: ListingQuery, publicOnly: boolean): Sort => {
  switch (query.sort) {
    case "price_asc": return { priceMinor: 1, _id: 1 };
    case "price_desc": return { priceMinor: -1, _id: -1 };
    case "popular": return { views: -1, _id: -1 };
    case "oldest": return publicOnly ? { publishedAt: 1, _id: 1 } : { createdAt: 1, _id: 1 };
    default: return publicOnly ? { publishedAt: -1, _id: -1 } : { createdAt: -1, _id: -1 };
  }
};
const list = async (scope: Scope, query: ListingQuery) => {
  await ensureIndexes();
  const publicOnly = scope.kind === "public";
  const [result] = await listings().aggregate<{ rows: ListingRow[]; counts: { total: number }[] }>([
    ...buildPipeline(scope, query),
    { $facet: {
      rows: [{ $sort: sorting(query, publicOnly) }, { $skip: (query.page - 1) * query.limit }, { $limit: query.limit }],
      counts: [{ $count: "total" }],
    } },
  ], { maxTimeMS: 10_000 }).toArray();
  const total = result?.counts[0]?.total ?? 0;
  return { data: (result?.rows ?? []).map(d => safeListing(d, !publicOnly)),
    meta: { page: query.page, limit: query.limit, total, totalPages: Math.ceil(total / query.limit) } };
};
const detail = async (scope: Scope, id: string) => {
  const publicOnly = scope.kind === "public";
  const match: Filter<ListingDocument> = { _id: new ObjectId(id), ...(publicOnly ? eligibleListing : {}) };
  if ("sellerId" in scope && scope.sellerId) match.sellerId = scope.sellerId;
  const [d] = await listings().aggregate<ListingRow>([{ $match: match }, ...joins(publicOnly)]).toArray();
  if (!d) throw new ListingError(404, "Listing not found");
  return safeListing(d, !publicOnly);
};
// One counted view per listing and client network address per 30-minute window.
// Only an HMAC is stored, not the raw IP. Deployment must set trust proxy correctly.
const view = async (id: string, address: string) => {
  await ensureIndexes();
  const _id = new ObjectId(id);
  const windowMs = 30 * 60 * 1000;
  const bucket = Math.floor(Date.now() / windowMs);
  const key = createHmac("sha256", env.BETTER_AUTH_SECRET)
    .update(JSON.stringify([id.toLowerCase(), address, bucket])).digest("hex");
  try {
    return await tx(async session => {
      const [row] = await listings().aggregate<ListingRow>(
        [{ $match: { _id, ...eligibleListing } }, ...joins(true)], { session }).toArray();
      if (!row) throw new ListingError(404, "Listing not found");
      const claimed = await db().collection<{ _id: string; expiresAt: Date }>("listingViewWindows").updateOne(
        { _id: key }, { $setOnInsert: { expiresAt: new Date((bucket + 2) * windowMs) } },
        { upsert: true, session });
      if (!claimed.upsertedCount) return { counted: false };
      const updated = await listings().updateOne({ _id, ...eligibleListing }, { $inc: { views: 1 } }, { session });
      if (!updated.matchedCount) throw new ListingError(404, "Listing not found");
      return { counted: true };
    });
  } catch (error) {
    if ((error as { code?: number })?.code === 11000) return { counted: false };
    throw error;
  }
};
const store = async (id: string, query: ListingQuery) => {
  const seller = await users().findOne({ _id: { $in: ids(id) }, ...eligibleSeller }, { projection: { _id: 1, name: 1 } });
  if (!seller) throw new ListingError(404, "Seller not found");
  return { seller: { id: seller._id.toString(), name: seller.name },
    ...await list({ kind: "public", sellerId: seller._id.toString() }, query) };
};

export const ListingService = { ensureIndexes, create, update, archive, moderate, feature, list, detail, store, view };
