import mongoose from "mongoose";
import { ObjectId } from "mongodb";
import type { Filter } from "mongodb";
import { env } from "../../config/env.js";
import { ListingError, ListingService } from "../listings/listing.service.js";
import type { WishlistQuery } from "./wishlist.validation.js";

// Architecture: store bounded listing ID strings in the existing Better Auth
// user document. New saves go first; no extra business collection or snapshot.
interface WishlistUser {
  _id: ObjectId | string;
  role: "buyer" | "seller" | "admin";
  isBanned?: boolean;
  wishlist?: string[];
  updatedAt?: Date;
}
const MAX_SAVED = 500;
const users = () => mongoose.connection.getClient().db(env.DB_NAME)
  .collection<WishlistUser>("user");
const idCandidates = (id: string): (ObjectId | string)[] =>
  /^[a-fA-F0-9]{24}$/.test(id) ? [id, new ObjectId(id)] : [id];
const buyCapable = (): Filter<WishlistUser> => ({
  role: { $in: ["buyer", "seller"] }, isBanned: { $ne: true },
});
const projection = { _id: 1, wishlist: 1 };

export class WishlistError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = "WishlistError";
  }
}
const savedIds = (row: WishlistUser): string[] => {
  if (row.wishlist === undefined) return [];
  // Preserve unknown/legacy malformed data. Never silently replace it.
  if (!Array.isArray(row.wishlist) || row.wishlist.length > MAX_SAVED ||
      row.wishlist.some(id => typeof id !== "string" || !/^[a-f0-9]{24}$/.test(id)) ||
      new Set(row.wishlist).size !== row.wishlist.length) {
    throw new WishlistError(409, "Wishlist data requires review");
  }
  return row.wishlist;
};
const getAccount = async (actorId: string) => {
  const row = await users().findOne({ _id: { $in: idCandidates(actorId) }, ...buyCapable() }, { projection });
  if (!row) throw new WishlistError(403, "Access forbidden");
  savedIds(row);
  return row;
};

const currentPublic = async (listingId: string) => {
  try { return await ListingService.detail({ kind: "public" }, listingId); }
  catch (error) {
    if (error instanceof ListingError && error.status === 404) return null;
    throw error; // Never disguise database/server errors as unavailable products.
  }
};

const state = (row: WishlistUser, listingId: string, changed = false) => {
  const ids = savedIds(row);
  return { listingId, saved: ids.includes(listingId), count: ids.length, changed };
};
const getState = async (actorId: string, listingId: string) => state(await getAccount(actorId), listingId);
const count = async (actorId: string) => ({ count: savedIds(await getAccount(actorId)).length });

const save = async (actorId: string, listingId: string) => {
  const before = await getAccount(actorId);
  const ids = savedIds(before);
  // Existing saves remain idempotent even if a listing has since become unavailable.
  if (ids.includes(listingId)) return state(before, listingId);
  if (!await currentPublic(listingId)) throw new WishlistError(404, "Listing not available");
  if (ids.length >= MAX_SAVED) throw new WishlistError(409, "Wishlist limit reached");
  // One atomic conditional write: concurrent saves cannot duplicate an ID or
  // exceed the limit. $position keeps the most recently saved products first.
  const updated = await users().findOneAndUpdate({
    _id: before._id, ...buyCapable(),
    wishlist: { $ne: listingId },
    $expr: { $lt: [
      { $size: { $ifNull: ["$wishlist", []] } },
      MAX_SAVED,
    ] },
  }, {
    $push: { wishlist: { $each: [listingId], $position: 0 } },
    $set: { updatedAt: new Date() },
  }, { projection, returnDocument: "after", includeResultMetadata: false });
  if (updated) return state(updated, listingId, true);
  // Distinguish a concurrent identical save, a full wishlist and changed account.
  const after = await getAccount(actorId);
  const afterIds = savedIds(after);
  if (afterIds.includes(listingId)) return state(after, listingId);
  if (afterIds.length >= MAX_SAVED) throw new WishlistError(409, "Wishlist limit reached");
  throw new WishlistError(409, "Wishlist changed; reload and try again");
};

const remove = async (actorId: string, listingId: string) => {
  const before = await getAccount(actorId);
  // Explicit remove works even if listing is archived, sold or deleted.
  const updated = await users().findOneAndUpdate({
    _id: before._id, ...buyCapable(), wishlist: listingId,
  }, {
    $pull: { wishlist: listingId },
    $set: { updatedAt: new Date() },
  }, { projection, returnDocument: "after", includeResultMetadata: false });
  return state(updated ?? await getAccount(actorId), listingId, !!updated);
};

const item = async (listingId: string) => {
  // Reuse the public listing visibility pipeline; never return private listing
  // titles/prices, moderation reasons, reserved state or seller contact details.
  const product = await currentPublic(listingId);
  return {
    listingId, available: !!product,
    listing: product ? {
      id: product.id, title: product.title, price: product.price, currency: product.currency,
      condition: product.condition, location: product.location,
      category: product.category, categorySlug: product.categorySlug,
      imageUrl: product.images[0] ?? null, href: "/listings/" + product.id,
    } : null,
  };
};
const list = async (actorId: string, query: WishlistQuery) => {
  const ids = savedIds(await getAccount(actorId));
  const offset = (query.page - 1) * query.limit;
  const pageIds = ids.slice(offset, offset + query.limit);
  // Bounded page and concurrency: at most twenty public lookups, four at a
  // time. No unbounded per-user loading or duplicate public visibility policy.
  const data: Awaited<ReturnType<typeof item>>[] = [];
  for(let i=0;i<pageIds.length;i+=4) {
    data.push(...await Promise.all(pageIds.slice(i,i+4).map(item)));
  }
  return { data, meta: {
    page: query.page, limit: query.limit, total: ids.length,
    totalPages: Math.ceil(ids.length / query.limit),
  } };
};

export const WishlistService = { list, count, getState, save, remove };
