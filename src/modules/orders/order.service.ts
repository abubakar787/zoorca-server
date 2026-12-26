import type { ListingCondition } from "../listings/listing.validation.js";
import mongoose from "mongoose";
import { createHash } from "node:crypto";
import { ObjectId } from "mongodb";
import type { ClientSession, Filter } from "mongodb";
import { env } from "../../config/env.js";
import { CategoryError, lockActiveCategory } from "../categories/category.service.js";
import type { CheckoutInput, ShippingAddress, OrderQuery } from "./order.validation.js";

type OrderStatus = "pending" | "confirmed" | "shipped" | "delivered" | "cancelled" | "refunded";
type PaymentStatus = "pending" | "paid" | "failed" | "refunded";
type Role = "buyer" | "seller" | "admin";
type Actor = { _id: ObjectId | string; name: string; role: Role; sellerStatus?: string; sellerSuspended?: boolean; isBanned?: boolean };
type Listing = {
  _id: ObjectId; sellerId: string; categoryId: ObjectId; title: string; description: string;
  condition: ListingCondition; location: string; priceMinor: number; currency: "BDT";
  images: { mediaId: ObjectId; url: string; width: number; height: number }[];
  sizes: string[]; colors: string[];
  status: "pending" | "active" | "rejected" | "sold"; isArchived: boolean; isFeatured: boolean;
  reservedOrderId: ObjectId | null; reservationExpiry: Date | null; revision: number; updatedAt: Date;
};
type Snapshot = {
  title: string; description: string; condition: ListingCondition; location: string;
  categoryId: string; category: string; categorySlug: string; images: string[];
  sizes: string[]; colors: string[]; priceMinor: number; sellerName: string;
};
type HistoryEntry = {
  status: OrderStatus; actorId: string; actorRole: Role | "system"; at: Date; reason?: string;
};
export interface OrderDocument {
  _id: ObjectId;
  orderNumber: string;
  buyerId: string;
  sellerId: string;
  listingId: ObjectId;
  amountMinor: number;
  currency: "BDT";
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  refundPending?: boolean;
  shippingAddress: ShippingAddress;
  listingSnapshot: Snapshot;
  buyerName: string;
  statusHistory: HistoryEntry[];
  reservationExpiry: Date;
  // Gateway module MUST claim paymentAttemptId before contacting a gateway.
  // Never clear it until the attempt is reconciled with the actual provider.
  paymentAttemptId: ObjectId | null;
  paymentId: ObjectId | null;
  paidAt: Date | null;
  shippedAt: Date | null;
  deliveredAt: Date | null;
  cancelledAt: Date | null;
  cancelReason: string | null;
  requestId: string | null;
  requestHash: string;
  createdAt: Date;
  updatedAt: Date;
}
type Category = { _id: ObjectId; name: string; slug: string; isActive: boolean };
export class OrderError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = "OrderError";
  }
}
const RESERVATION_MS = 30 * 60_000;
const client = () => mongoose.connection.getClient();
const db = () => client().db(env.DB_NAME);
export const orderCollection = () => db().collection<OrderDocument>("orders");
const listings = () => db().collection<Listing>("listings");
const users = () => db().collection<Actor>("user");
const candidates = (id: string): (string | ObjectId)[] =>
  /^[a-fA-F0-9]{24}$/.test(id) ? [id, new ObjectId(id)] : [id];
const activeSeller = { role: "seller" as const, sellerStatus: "approved", sellerSuspended: { $ne: true }, isBanned: { $ne: true } };
const tx = <T>(work: (session: ClientSession) => Promise<T>) => client().withSession(session =>
  session.withTransaction(() => work(session), { readPreference: "primary", writeConcern: { w: "majority" } }));

let indexPromise: Promise<void> | undefined;
export const ensureOrderIndexes = async () => {
  if (!indexPromise) indexPromise = (async () => {
    const orders = orderCollection();
    await orders.createIndex({ orderNumber: 1 }, { unique: true, name: "order_number_unique" });
    await orders.createIndex({ buyerId: 1, requestId: 1 }, {
      unique: true, partialFilterExpression: { requestId: { $type: "string" } }, name: "order_checkout_request_unique",
    });
    await orders.createIndex({ buyerId: 1, createdAt: -1, _id: -1 }, { name: "order_buyer_date" });
    await orders.createIndex({ sellerId: 1, status: 1, createdAt: -1 }, { name: "order_seller_status_date" });
    await orders.createIndex({ listingId: 1, status: 1 }, { name: "order_listing_status" });
    await orders.createIndex({ status: 1, paymentStatus: 1, reservationExpiry: 1 }, { name: "order_expiration" });
  })();
  try { await indexPromise; } catch (error) { indexPromise = undefined; throw error; }
};
const actor = async (id: string, scope: "buy" | "sell" | "admin", session?: ClientSession) => {
  const filter: Filter<Actor> = {
    _id: { $in: candidates(id) }, isBanned: { $ne: true },
    ...(scope === "sell" ? activeSeller : scope === "admin" ? { role: "admin" as const } : { role: { $in: ["buyer", "seller"] as Role[] } }),
  };
  const found = await users().findOne(filter, { session, projection: { _id: 1, name: 1, role: 1 } });
  if (!found) throw new OrderError(403, "Access forbidden");
  return { id: found._id.toString(), name: found.name, role: found.role };
};

type Scope = { kind: "buyer"; id: string } | { kind: "seller"; id: string } | { kind: "admin" };
const verifiedPaid = (order: OrderDocument) =>
  order.paymentStatus === "paid" && order.paymentId instanceof ObjectId && order.paidAt instanceof Date;
const safeOrder = (order: OrderDocument, scope: Scope, detail = false) => {
  const { priceMinor, ...snapshot } = order.listingSnapshot;
  const maySeeShipping = scope.kind !== "seller" || verifiedPaid(order);
  return {
    id: order._id.toHexString(), orderNumber: order.orderNumber,
    listingId: order.listingId.toString(), sellerId: order.sellerId,
    ...(maySeeShipping ? { buyerId: order.buyerId, buyerName: order.buyerName } : {}),
    amount: order.amountMinor / 100, currency: order.currency, status: order.status, paymentStatus: order.paymentStatus,
    refundPending: order.refundPending === true,
    listingSnapshot: { ...snapshot, price: priceMinor / 100 },
    reservationExpiry: order.reservationExpiry,
    reservationExpired: order.status === "pending" && order.reservationExpiry <= new Date(),
    paidAt: order.paidAt, shippedAt: order.shippedAt, deliveredAt: order.deliveredAt, cancelledAt: order.cancelledAt,
    cancelReason: order.cancelReason, createdAt: order.createdAt, updatedAt: order.updatedAt,
    ...(detail ? {
      ...(maySeeShipping ? { shippingAddress: order.shippingAddress } : {}),
      statusHistory: order.statusHistory.map(h => ({ status: h.status, at: h.at, reason: h.reason })),
    } : {}),
  };
};
const audit = async (order: OrderDocument, action: string, a: { id: string; role: Role | "system" }, session: ClientSession) => {
  await db().collection("auditEvents").insertOne({
    actor: { id: a.id, role: a.role }, action: "order." + action,
    resource: { type: "order", id: order._id.toString() }, timestamp: new Date(),
    metadata: { status: order.status, paymentStatus: order.paymentStatus, listingId: order.listingId.toString() },
  }, { session });
};
const notify = async (o: OrderDocument, recipient: string, type: string, title: string, message: string, session: ClientSession) => {
  await db().collection("notifications").insertOne({
    userId: recipient, type, title, message, resourceType: "order", resourceId: o._id.toString(),
    readAt: null, dedupeKey: "order:" + o._id.toString() + ":" + type + ":" + recipient, createdAt: new Date(),
  }, { session });
};
const loadOrder = async (id: string, filter: Filter<OrderDocument> = {}, session?: ClientSession) => {
  const order = await orderCollection().findOne({ _id: new ObjectId(id), ...filter }, { session });
  if (!order) throw new OrderError(404, "Order not found");
  return order;
};

// Check both the order's payment claim and the payments collection.
// This phase never starts or settles a payment. Later provider integration
// must reconcile attempts before allowing a reservation to reopen.
const canRelease = async (order: OrderDocument, session: ClientSession) => {
  if (order.status !== "pending" || !["pending", "failed"].includes(order.paymentStatus) ||
      order.paymentAttemptId !== null || order.paymentId !== null || order.paidAt !== null) {
    throw new OrderError(409, "Order cannot be cancelled while payment or fulfillment may be in progress");
  }
  const attempt = await db().collection<{ orderId: ObjectId | string }>("payments").findOne({
    orderId: { $in: [order._id, order._id.toString()] },
  }, { session, projection: { _id: 1 } });
  if (attempt) throw new OrderError(409, "Payment attempt requires provider reconciliation before release");
};
const release = async (
  order: OrderDocument, action: "cancel" | "expire", a: { id: string; role: Role | "system" }, session: ClientSession
) => {
  if (order.status === "cancelled") return order;
  const now = new Date();
  if (action === "expire" && order.reservationExpiry > now) throw new OrderError(409, "Reservation has not expired");
  await canRelease(order, session);
  const reason = action === "expire" ? "Reservation expired" : "Buyer cancelled before payment";
  const changes = { status: "cancelled" as const, cancelledAt: now, cancelReason: reason, updatedAt: now };
  const history: HistoryEntry = { status: "cancelled", actorId: a.id, actorRole: a.role, at: now, reason };
  const updated = await orderCollection().updateOne({
    _id: order._id, status: "pending", paymentStatus: order.paymentStatus,
    paymentAttemptId: null, paymentId: null, paidAt: null,
  }, { $set: changes, $push: { statusHistory: history } }, { session });
  if (!updated.matchedCount) throw new OrderError(409, "Order changed; reload");
  const released = await listings().updateOne({
    _id: order.listingId, reservedOrderId: order._id, status: "active", isArchived: false,
  }, { $set: { reservedOrderId: null, reservationExpiry: null, updatedAt: now }, $inc: { revision: 1 } }, { session });
  if (!released.matchedCount) throw new OrderError(409, "Reservation state changed; admin reconciliation required");
  const after: OrderDocument = { ...order, ...changes, statusHistory: [...order.statusHistory, history] };
  await audit(after, action, a, session);
  return after;
};

const checkout = async (id: string, input: CheckoutInput) => {
  await ensureOrderIndexes();
  const listingId = new ObjectId(input.listingId);
  const requestHash = createHash("sha256").update(JSON.stringify({
    listingId: listingId.toHexString(), shippingAddress: input.shippingAddress,
  })).digest("hex");
  const replay = (existing: OrderDocument) => {
    if (existing.requestHash !== requestHash) throw new OrderError(409, "Checkout request ID already used for different details");
    return { data: safeOrder(existing, { kind: "buyer", id: existing.buyerId }, true), created: false };
  };
  try {
    return await tx(async session => {
      const buyer = await actor(id, "buy", session);
      if (input.requestId) {
        const existing = await orderCollection().findOne({ buyerId: buyer.id, requestId: input.requestId }, { session });
        if (existing) return replay(existing);
      }
      const listing = await listings().findOne({ _id: listingId, status: "active", isArchived: false }, { session });
      if (!listing) throw new OrderError(409, "Listing is unavailable");
      if (listing.sellerId === buyer.id) throw new OrderError(403, "You cannot buy your own listing");
      const seller = await users().findOne({ _id: { $in: candidates(listing.sellerId) }, ...activeSeller }, {
        session, projection: { _id: 1, name: 1 },
      });
      if (!seller) throw new OrderError(409, "Listing is unavailable");
      try { await lockActiveCategory(listing.categoryId, session); }
      catch (error) {
        if (error instanceof CategoryError) throw new OrderError(409, "Listing is unavailable");
        throw error;
      }
      const category = await db().collection<Category>("categories").findOne({ _id: listing.categoryId, isActive: true }, { session });
      if (!category || listing.currency !== "BDT" || !Number.isSafeInteger(listing.priceMinor) ||
          listing.priceMinor <= 0 || listing.priceMinor > 1_000_000_000) throw new OrderError(409, "Listing is unavailable");

      // Expired reservation can only be released if no payment attempt exists.
      // Do this in the SAME transaction as the new reservation, not a race-prone pre-check.
      if (listing.reservedOrderId) {
        if (!listing.reservationExpiry || listing.reservationExpiry > new Date()) throw new OrderError(409, "Listing is already reserved");
        const previous = await loadOrder(listing.reservedOrderId.toString(), { listingId }, session);
        await release(previous, "expire", { id: "checkout-expiry", role: "system" }, session);
      }
      const now = new Date();
      const _id = new ObjectId();
      const expiry = new Date(now.getTime() + RESERVATION_MS);
      const order: OrderDocument = {
        _id, orderNumber: "ZC-" + _id.toHexString().toUpperCase(), buyerId: buyer.id, buyerName: buyer.name,
        sellerId: seller._id.toString(), listingId,
        amountMinor: listing.priceMinor, currency: "BDT", status: "pending", paymentStatus: "pending",
        shippingAddress: input.shippingAddress,
        listingSnapshot: {
          title: listing.title, description: listing.description, condition: listing.condition, location: listing.location,
          categoryId: category._id.toString(), category: category.name, categorySlug: category.slug,
          images: listing.images.map(image => image.url), sizes: listing.sizes, colors: listing.colors,
          priceMinor: listing.priceMinor, sellerName: seller.name,
        },
        statusHistory: [{ status: "pending", actorId: buyer.id, actorRole: buyer.role, at: now }],
        reservationExpiry: expiry, paymentAttemptId: null, paymentId: null, paidAt: null, shippedAt: null,
        deliveredAt: null, cancelledAt: null, cancelReason: null,
        requestId: input.requestId ?? null, requestHash, createdAt: now, updatedAt: now,
      };
      const reserved = await listings().updateOne({
        _id: listingId, status: "active", isArchived: false, reservedOrderId: null, priceMinor: order.amountMinor,
      }, {
        $set: { reservedOrderId: _id, reservationExpiry: expiry, updatedAt: now }, $inc: { revision: 1 },
      }, { session });
      if (!reserved.matchedCount) throw new OrderError(409, "Listing is already reserved or unavailable");
      await orderCollection().insertOne(order, { session });
      await audit(order, "checkout", buyer, session);
      return { data: safeOrder(order, { kind: "buyer", id: buyer.id }, true), created: true };
    });
  } catch (error) {
    // Two requests with the same request ID may race across different listings.
    // Transaction rolls back; return that request's original order only if its payload matches.
    if ((error as { code?: number })?.code === 11000 && input.requestId) {
      const buyer = await actor(id, "buy");
      const existing = await orderCollection().findOne({ buyerId: buyer.id, requestId: input.requestId });
      if (existing) return replay(existing);
    }
    throw error;
  }
};
const cancel = (id: string, orderId: string) => tx(async session => {
  const buyer = await actor(id, "buy", session);
  const order = await loadOrder(orderId, { buyerId: buyer.id }, session);
  const after = await release(order, "cancel", buyer, session);
  return safeOrder(after, { kind: "buyer", id: buyer.id }, true);
});
const expire = (id: string, orderId: string) => tx(async session => {
  const admin = await actor(id, "admin", session);
  const order = await loadOrder(orderId, {}, session);
  return safeOrder(await release(order, "expire", admin, session), { kind: "admin" }, true);
});

// Safe CLI maintenance. No TTL deletion and no unsafe release of gateway attempts.
const expireDue = async (limit = 100) => {
  await ensureOrderIndexes();
  const due = await orderCollection().find({
    status: "pending", paymentStatus: { $in: ["pending", "failed"] },
    paymentAttemptId: null, paymentId: null, paidAt: null, reservationExpiry: { $lte: new Date() },
  }, { projection: { _id: 1 } }).sort({ reservationExpiry: 1 }).limit(limit).toArray();
  let expired = 0, skipped = 0;
  for (const item of due) {
    try {
      const changed = await tx(async session => {
        const order = await loadOrder(item._id.toString(), {}, session);
        if (order.status !== "pending") return false;
        await release(order, "expire", { id: "expiry-maintenance", role: "system" }, session);
        return true;
      });
      if (changed) expired++; else skipped++;
    } catch (error) {
      if (error instanceof OrderError && [404, 409].includes(error.status)) skipped++;
      else throw error;
    }
  }
  return { scanned: due.length, expired, skipped };
};

const transition = (id: string, orderId: string, action: "ship" | "deliver") => tx(async session => {
  const a = await actor(id, action === "ship" ? "sell" : "buy", session);
  const scope: Scope = { kind: action === "ship" ? "seller" : "buyer", id: a.id };
  const order = await loadOrder(orderId, action === "ship" ? { sellerId: a.id } : { buyerId: a.id }, session);
  const target = action === "ship" ? "shipped" : "delivered";
  const expected = action === "ship" ? "confirmed" : "shipped";
  if (order.refundPending) throw new OrderError(409, "Refund is being verified; fulfillment blocked");
  if (!verifiedPaid(order)) throw new OrderError(409, "Verified payment is required");
  if (order.status === target || (action === "ship" && order.status === "delivered")) return safeOrder(order, scope, true);
  if (order.status !== expected) throw new OrderError(409, "Invalid order state transition");
  const now = new Date();
  const changes = { status: target as OrderStatus, ...(action === "ship" ? { shippedAt: now } : { deliveredAt: now }), updatedAt: now };
  const history: HistoryEntry = { status: target, actorId: a.id, actorRole: a.role, at: now };
  const updated = await orderCollection().updateOne({
    _id: order._id, status: expected, paymentStatus: "paid", refundPending: { $ne: true }, paymentId: order.paymentId, paidAt: order.paidAt,
  }, { $set: changes, $push: { statusHistory: history } }, { session });
  if (!updated.matchedCount) throw new OrderError(409, "Order changed; reload");
  const after: OrderDocument = { ...order, ...changes, statusHistory: [...order.statusHistory, history] };
  await audit(after, action, a, session);
  await notify(after, action === "ship" ? order.buyerId : order.sellerId,
    "order_" + target, "Order " + target,
    action === "ship" ? "Your order has been shipped." : "Your buyer confirmed delivery.", session);
  return safeOrder(after, scope, true);
});

const regex = (value: string) => new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
const list = async (scope: Scope, query: OrderQuery) => {
  await ensureOrderIndexes();
  const filter: Filter<OrderDocument> = {};
  if (scope.kind === "buyer") filter.buyerId = scope.id;
  if (scope.kind === "seller") filter.sellerId = scope.id;
  if (scope.kind === "admin") {
    if (query.buyerId) filter.buyerId = query.buyerId;
    if (query.sellerId) filter.sellerId = query.sellerId;
  }
  if (query.status) filter.status = query.status;
  if (query.paymentStatus) filter.paymentStatus = query.paymentStatus;
  if (query.q) {
    filter.$or = [{ orderNumber: regex(query.q) }, { "listingSnapshot.title": regex(query.q) }];
    if (scope.kind === "admin") {
      filter.$or.push({ buyerName: regex(query.q) });
      if (/^[a-fA-F0-9]{24}$/.test(query.q)) filter.$or.push({ _id: new ObjectId(query.q) });
    }
  }
  if (query.from || query.to) {
    const end = query.to ? new Date(query.to + "T00:00:00.000Z") : undefined;
    if (end) end.setUTCDate(end.getUTCDate() + 1);
    filter.createdAt = {
      ...(query.from ? { $gte: new Date(query.from + "T00:00:00.000Z") } : {}),
      ...(end ? { $lt: end } : {}),
    };
  }
  const [result] = await orderCollection().aggregate<{ rows: OrderDocument[]; counts: { total: number }[] }>([
    { $match: filter },
    { $facet: {
      rows: [{ $sort: { createdAt: -1, _id: -1 } }, { $skip: (query.page - 1) * query.limit }, { $limit: query.limit }],
      counts: [{ $count: "total" }],
    } },
  ], { maxTimeMS: 10_000 }).toArray();
  const total = result?.counts[0]?.total ?? 0;
  return { data: (result?.rows ?? []).map(o => safeOrder(o, scope)), meta: {
    page: query.page, limit: query.limit, total, totalPages: Math.ceil(total / query.limit),
  } };
};
const accessOrder = async (id: string, role: Role, orderId: string) => {
  if (role === "admin") {
    await actor(id, "admin");
    return { order: await loadOrder(orderId), scope: { kind: "admin" } as Scope };
  }
  const buyer = await actor(id, "buy");
  const order = await loadOrder(orderId, { $or: [{ buyerId: buyer.id }, { sellerId: buyer.id }] });
  if (order.buyerId === buyer.id) return { order, scope: { kind: "buyer", id: buyer.id } as Scope };
  await actor(id, "sell");
  return { order, scope: { kind: "seller", id: buyer.id } as Scope };
};
const detail = async (id: string, role: Role, orderId: string) => {
  const { order, scope } = await accessOrder(id, role, orderId);
  return safeOrder(order, scope, true);
};
const receipt = async (id: string, role: Role, orderId: string) => {
  const { order, scope } = await accessOrder(id, role, orderId);
  if (!verifiedPaid(order)) throw new OrderError(409, "Receipt requires a verified paid order");
  return {
    receiptNumber: order.orderNumber, paidAt: order.paidAt, currency: order.currency,
    amount: order.amountMinor / 100, listingTitle: order.listingSnapshot.title,
    sellerName: order.listingSnapshot.sellerName,
    ...(scope.kind !== "seller" ? { buyerName: order.buyerName } : {}),
  };
};
export const OrderService = { checkout, cancel, expire, expireDue, transition, list, detail, receipt };
