import mongoose from "mongoose";
import { ObjectId } from "mongodb";
import type { ClientSession, Filter } from "mongodb";
import { env } from "../../config/env.js";
import { normalizeCategoryName, slugFromName } from "./category.validation.js";
import type { CategoryQuery, CreateCategoryInput, UpdateCategoryInput } from "./category.validation.js";

export interface CategoryDocument {
  _id: ObjectId;
  name: string;
  nameKey: string;
  slug: string;
  description: string;
  imageUrl: string | null;
  isActive: boolean;
  // Future listing creation/recategorization writes this counter in the same
  // transaction as the listing to serialize with deleting/deactivating categories.
  usageVersion: number;
  createdAt: Date;
  updatedAt: Date;
}

export class CategoryError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = "CategoryError";
  }
}

const client = () => mongoose.connection.getClient();
const db = () => client().db(env.DB_NAME);
export const categoryCollection = () => db().collection<CategoryDocument>("categories");

let indexPromise: Promise<void> | undefined;
export const ensureCategoryIndexes = async () => {
  if (!indexPromise) {
    indexPromise = (async () => {
      const categories = categoryCollection();
      await categories.createIndex({ slug: 1 }, { name: "category_unique_slug", unique: true });
      await categories.createIndex({ nameKey: 1 }, { name: "category_unique_name", unique: true });
      await categories.createIndex({ isActive: 1, nameKey: 1, _id: 1 }, { name: "category_active_sort" });
    })();
  }
  try { await indexPromise; }
  catch (error) { indexPromise = undefined; throw error; }
};

const toCategory = (document: CategoryDocument) => ({
  id: document._id.toHexString(), name: document.name, slug: document.slug,
  description: document.description, imageUrl: document.imageUrl,
  isActive: document.isActive, createdAt: document.createdAt, updatedAt: document.updatedAt,
});

const idCandidates = (id: string): (ObjectId | string)[] =>
  ObjectId.isValid(id) ? [id, new ObjectId(id)] : [id];

const requireActiveAdmin = async (actorId: string, session: ClientSession) => {
  const actor = await db().collection<{ _id: ObjectId | string; role: string }>("user")
    .findOne({
      _id: { $in: idCandidates(actorId) },
      role: "admin", isBanned: { $ne: true },
    }, { session });
  if (!actor) throw new CategoryError(403, "Access forbidden");
  return actor._id.toString();
};

const transactionOptions = {
  readPreference: "primary" as const,
  writeConcern: { w: "majority" as const },
};

const duplicateError = (error: unknown): never => {
  if ((error as { code?: number })?.code === 11000) {
    throw new CategoryError(409, "Category name or slug already exists");
  }
  throw error;
};

const list = async (query: CategoryQuery, publicOnly: boolean) => {
  await ensureCategoryIndexes();
  const { page, limit, status, search } = query;
  const filter: Filter<CategoryDocument> = {};
  if (publicOnly) filter.isActive = true;
  else if (status) filter.isActive = status === "active";

  if (search) {
    const normalized = normalizeCategoryName(search);
    const regex = new RegExp(normalized.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    filter.$or = [{ nameKey: regex }, { slug: regex }];
  }

  const [documents, total] = await Promise.all([
    categoryCollection().find(filter).sort({ nameKey: 1, _id: 1 })
      .skip((page - 1) * limit).limit(limit).toArray(),
    categoryCollection().countDocuments(filter),
  ]);
  return { data: documents.map(toCategory), meta: {
    page, limit, total, totalPages: Math.ceil(total / limit),
  } };
};

const getPublicBySlug = async (slug: string) => {
  const document = await categoryCollection().findOne({ slug, isActive: true });
  if (!document) throw new CategoryError(404, "Category not found");
  return toCategory(document);
};

const getById = async (id: string) => {
  const document = await categoryCollection().findOne({ _id: new ObjectId(id) });
  if (!document) throw new CategoryError(404, "Category not found");
  return toCategory(document);
};

const create = async (actorId: string, input: CreateCategoryInput) => {
  await ensureCategoryIndexes();
  const _id = new ObjectId();
  try {
    return await client().withSession((session) =>
      session.withTransaction(async () => {
        const adminId = await requireActiveAdmin(actorId, session);
        const now = new Date();
        const document: CategoryDocument = {
          _id, name: input.name, nameKey: normalizeCategoryName(input.name),
          slug: input.slug ?? slugFromName(input.name), description: input.description,
          imageUrl: input.imageUrl, isActive: input.isActive,
          usageVersion: 0, createdAt: now, updatedAt: now,
        };
        await categoryCollection().insertOne(document, { session });
        await db().collection("auditEvents").insertOne({
          actor: { id: adminId, role: "admin" },
          action: "category.create", resource: { type: "category", id: _id.toHexString() },
          timestamp: now, metadata: { slug: document.slug, isActive: document.isActive },
        }, { session });
        return toCategory(document);
      }, transactionOptions)
    );
  } catch (error) { return duplicateError(error); }
};

const update = async (actorId: string, id: string, input: UpdateCategoryInput) => {
  await ensureCategoryIndexes();
  const _id = new ObjectId(id);
  try {
    return await client().withSession((session) =>
      session.withTransaction(async () => {
        const adminId = await requireActiveAdmin(actorId, session);
        const before = await categoryCollection().findOne({ _id }, { session });
        if (!before) throw new CategoryError(404, "Category not found");

        const changes = {
          ...input,
          ...(input.name !== undefined ? { nameKey: normalizeCategoryName(input.name) } : {}),
        };
        const same = Object.entries(changes).every(([key, value]) =>
          before[key as keyof CategoryDocument] === value);
        if (same) return { data: toCategory(before), changed: false };

        const now = new Date();
        const updated = await categoryCollection().findOneAndUpdate({ _id }, {
          $set: { ...changes, updatedAt: now },
        }, { session, returnDocument: "after", includeResultMetadata: false });
        if (!updated) throw new CategoryError(409, "Category changed");
        await db().collection("auditEvents").insertOne({
          actor: { id: adminId, role: "admin" },
          action: "category.update", resource: { type: "category", id },
          timestamp: now,
          metadata: {
            fields: Object.keys(input),
            previous: { slug: before.slug, isActive: before.isActive },
            next: { slug: updated.slug, isActive: updated.isActive },
          },
        }, { session });
        return { data: toCategory(updated), changed: true };
      }, transactionOptions)
    );
  } catch (error) { return duplicateError(error); }
};

const remove = async (actorId: string, id: string) => {
  await ensureCategoryIndexes();
  const _id = new ObjectId(id);
  return client().withSession((session) =>
    session.withTransaction(async () => {
      const adminId = await requireActiveAdmin(actorId, session);
      const document = await categoryCollection().findOne({ _id }, { session });
      if (!document) throw new CategoryError(404, "Category not found");
      // Include archived/historical listings and either BSON/string reference form.
      // Product creation must use lockActiveCategory in its own transaction.
      const listing = await db().collection<{ categoryId: ObjectId | string }>("listings")
        .findOne({ categoryId: { $in: [_id, _id.toHexString()] } }, {
          session, projection: { _id: 1 },
        });
      if (listing) throw new CategoryError(409, "Category has listings; deactivate it instead");
      const removed = await categoryCollection().deleteOne({ _id }, { session });
      if (removed.deletedCount !== 1) throw new CategoryError(409, "Category changed");
      await db().collection("auditEvents").insertOne({
        actor: { id: adminId, role: "admin" },
        action: "category.delete", resource: { type: "category", id },
        timestamp: new Date(), metadata: { slug: document.slug },
      }, { session });
      return { id, deleted: true };
    }, transactionOptions)
  );
};

// For upcoming listing module: call this on every create or category change in
// the SAME transaction as the listing write. The counter prevents write skew
// with deletion/deactivation of the referenced category.
export const lockActiveCategory = async (categoryId: ObjectId, session: ClientSession) => {
  const result = await categoryCollection().updateOne(
    { _id: categoryId, isActive: true }, { $inc: { usageVersion: 1 } }, { session }
  );
  if (result.matchedCount !== 1) throw new CategoryError(400, "Select an active category");
};

export const CategoryService = { list, getPublicBySlug, getById, create, update, remove };
