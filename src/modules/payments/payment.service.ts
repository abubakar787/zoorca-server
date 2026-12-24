import { ObjectId } from "mongodb";
import type { ClientSession, Filter } from "mongodb";
import { getPaymentConfig } from "../../config/payment-env.js";
import { lockActiveCategory, CategoryError } from "../categories/category.service.js";
import { orderCollection } from "../orders/order.service.js";
import type { OrderDocument } from "../orders/order.service.js";
import type { GatewayEvidence, PaymentGateway, PaymentRequest } from "../../integrations/payments/payment.interface.js";
import { StripePaymentGateway } from "../../integrations/payments/stripe.provider.js";
import { PaymentError, classifyEvidence } from "./payment.types.js";
import type { PaymentDocument } from "./payment.types.js";
import { database, payments, transact, ensurePaymentIndexes } from "./payment.repository.js";
import type { PaymentQuery } from "./payment.validation.js";

type Role = "buyer" | "seller" | "admin";
type User = { _id: ObjectId | string; role: Role; sellerStatus?: string; sellerSuspended?: boolean; isBanned?: boolean };
type Listing = {
  _id: ObjectId; sellerId: string; categoryId: ObjectId; status: string; isArchived: boolean;
  priceMinor: number; reservedOrderId: ObjectId | null; reservationExpiry: Date | null;
  revision: number; isFeatured: boolean; updatedAt: Date;
};
type EventRef = { eventId: string; eventType: string };
type Outcome = "pending" | "paid" | "expired" | "review_required" | "ignored" | "replay";
const listings = () => database().collection<Listing>("listings");
const users = () => database().collection<User>("user");
const oid = (id: string) => new ObjectId(id);
const candidates = (id: string): Array<ObjectId | string> => ObjectId.isValid(id) ? [id, oid(id)] : [id];
const safe = (p: PaymentDocument) => ({
  id: p._id.toHexString(), transactionId: p.transactionId, orderId: p.orderId.toHexString(),
  provider: p.provider, amount: p.amountMinor / 100, currency: p.currency,
  status: p.status, createdAt: p.createdAt, paidAt: p.paidAt, expiresAt: p.expiresAt,
  verifiedAt: p.verifiedAt, requiresReview: !!p.reviewReason,
});
const requireActor = async (id: string, scope: "buyer" | "admin" | "seller", session?: ClientSession) => {
  const filter: Filter<User> = {
    _id: { $in: candidates(id) }, isBanned: { $ne: true },
    ...(scope === "buyer" ? { role: { $in: ["buyer", "seller"] as Role[] } } :
      scope === "admin" ? { role: "admin" as const } :
      { role: "seller" as const, sellerStatus: "approved", sellerSuspended: { $ne: true } }),
  };
  const user = await users().findOne(filter, { session, projection: { _id: 1, role: 1 } });
  if (!user) throw new PaymentError(403, "Access forbidden");
  return user._id.toString();
};
const audit = async (p: PaymentDocument, action: string, session: ClientSession, reason?: string) => {
  await database().collection("auditEvents").insertOne({
    actor: { id: "payment-service", role: "system" }, action: "payment." + action,
    resource: { type: "payment", id: p._id.toHexString() },
    timestamp: new Date(), metadata: { orderId: p.orderId.toHexString(), provider: p.provider, ...(reason ? { reason } : {}) },
  }, { session });
};
const notice = async (p: PaymentDocument, recipient: string, type: string, title: string, message: string, session: ClientSession) => {
  await database().collection("notifications").insertOne({
    userId: recipient, type, title, message, resourceType: "order", resourceId: p.orderId.toHexString(),
    readAt: null, dedupeKey: "order-payment:" + p.orderId.toHexString() + ":" + type,
    createdAt: new Date(),
  }, { session });
};
const gateway = (): PaymentGateway => {
  try { return new StripePaymentGateway(); }
  catch { throw new PaymentError(503, "Stripe sandbox is not configured"); }
};
const orderFor = async (actorId: string, role: Role, orderId: string, session?: ClientSession) => {
  const admin = role === "admin";
  const actor = await requireActor(actorId, admin ? "admin" : "buyer", session);
  const order = await orderCollection().findOne({ _id: oid(orderId), ...(admin ? {} : { buyerId: actor }) }, { session });
  if (!order) throw new PaymentError(404, "Order not found");
  return order;
};

// Stage 1: acquire an order payment claim BEFORE calling the provider.
// A cancellation/expiry request cannot win once the attempt has been claimed.
const claim = async (actorId: string, orderId: string) => {
  const config = getPaymentConfig();
  const resultUrl = new URL(config.PAYMENT_RESULT_URL);
  await ensurePaymentIndexes();
  return transact(async session => {
    const order = await orderFor(actorId, "buyer", orderId, session);
    if (order.paymentAttemptId) {
      const existing = await payments().findOne({ _id: order.paymentAttemptId, orderId: order._id }, { session });
      if (!existing || existing.provider !== "stripe") throw new PaymentError(409, "Payment attempt requires reconciliation");
      if (!existing.gatewayCheckoutId && !["paid", "expired"].includes(existing.status)) {
        // An ambiguous creation may be retried with its original key only if
        // the reserved order is still eligible. Otherwise retain the claim.
        if (order.status !== "pending" || order.paymentStatus !== "pending" || order.reservationExpiry <= new Date()) {
          throw new PaymentError(409, "Payment attempt requires reconciliation");
        }
        const reserved = await listings().findOne({
          _id: order.listingId, sellerId: order.sellerId, status: "active", isArchived: false,
          reservedOrderId: order._id, priceMinor: order.amountMinor,
        }, { session });
        if (!reserved) throw new PaymentError(409, "Payment attempt requires reconciliation");
        await requireActor(order.sellerId, "seller", session);
        try { await lockActiveCategory(reserved.categoryId, session); }
        catch (error) {
          if (error instanceof CategoryError) throw new PaymentError(409, "Payment attempt requires reconciliation");
          throw error;
        }
      }
      return existing;
    }
    const now = new Date();
    if (order.status !== "pending" || order.paymentStatus !== "pending" || order.paymentId !== null ||
      order.paidAt !== null || order.reservationExpiry <= now) throw new PaymentError(409, "Order is not payable");
    if (!Number.isSafeInteger(order.amountMinor) || order.amountMinor <= 0 || order.currency !== "BDT") {
      throw new PaymentError(409, "Invalid stored payment amount");
    }
    const listing = await listings().findOne({
      _id: order.listingId, sellerId: order.sellerId, status: "active", isArchived: false,
      reservedOrderId: order._id, priceMinor: order.amountMinor,
    }, { session });
    if (!listing) throw new PaymentError(409, "Order reservation is unavailable");
    // Recheck seller and active category immediately before opening payment.
    await requireActor(order.sellerId, "seller", session);
    try { await lockActiveCategory(listing.categoryId, session); }
    catch (error) {
      if (error instanceof CategoryError) throw new PaymentError(409, "Listing category is unavailable");
      throw error;
    }
    // Stripe requires at least 30 minutes of session lifetime. Persist a stable
    // 45-minute expiry and extend the listing/order reservation together.
    const expiresAt = new Date(Math.floor(now.getTime() / 1000) * 1000 + 45 * 60_000);
    const _id = new ObjectId();
    const url = (outcome: string) => {
      const target = new URL(resultUrl);
      target.searchParams.set("orderId", orderId);
      target.searchParams.set("outcome", outcome);
      return target.toString();
    };
    const p: PaymentDocument = {
      _id, transactionId: "ZCP-" + _id.toHexString().toUpperCase(),
      orderId: order._id, buyerId: order.buyerId, sellerId: order.sellerId,
      provider: "stripe", amountMinor: order.amountMinor, currency: "BDT",
      status: "creating", paidEver: false, gatewayCheckoutId: null, gatewayPaymentId: null,
      productTitle: order.listingSnapshot.title, successUrl: url("success"), cancelUrl: url("cancel"),
      expiresAt, createDeadline: new Date(now.getTime() + 5 * 60_000),
      verifiedAt: null, paidAt: null, reviewReason: null, createdAt: now, updatedAt: now,
    };
    const locked = await orderCollection().updateOne({
      _id: order._id, status: "pending", paymentStatus: "pending", paymentAttemptId: null,
      paymentId: null, paidAt: null, reservationExpiry: { $gt: now },
    }, { $set: { paymentAttemptId: _id, reservationExpiry: expiresAt, updatedAt: now } }, { session });
    if (!locked.matchedCount) throw new PaymentError(409, "Order changed; reload");
    const extended = await listings().updateOne({
      _id: order.listingId, reservedOrderId: order._id, status: "active", isArchived: false,
    }, { $set: { reservationExpiry: expiresAt }, $inc: { revision: 1 } }, { session });
    if (!extended.matchedCount) throw new PaymentError(409, "Reservation changed; reload");
    await payments().insertOne(p, { session });
    await audit(p, "claim", session);
    return p;
  });
};

const requestFor = (p: PaymentDocument): PaymentRequest => ({
  attemptId: p._id.toHexString(), orderId: p.orderId.toHexString(), title: p.productTitle,
  amountMinor: p.amountMinor, currency: p.currency, expiresAt: p.expiresAt,
  successUrl: p.successUrl, cancelUrl: p.cancelUrl,
});
const markReview = async (p: PaymentDocument, reason: string, session: ClientSession, checkoutId?: string) => {
  const patch: Partial<PaymentDocument> = {
    // Never erase a known successful settlement or safely expired state.
    status: p.status === "paid" || p.status === "expired" ? p.status : "review_required",
    reviewReason: reason, updatedAt: new Date(),
    ...(checkoutId && !p.gatewayCheckoutId ? { gatewayCheckoutId: checkoutId } : {}),
  };
  if (p.reviewReason !== reason || (!p.gatewayCheckoutId && checkoutId)) {
    await payments().updateOne({ _id: p._id }, { $set: patch }, { session });
    await audit(p, "review_required", session, reason);
  }
  return { ...p, ...patch };
};
const orderHasClaim = (o: OrderDocument | null, p: PaymentDocument) => !!o &&
  o.paymentAttemptId?.equals(p._id) && o.amountMinor === p.amountMinor && o.currency === p.currency &&
  o.buyerId === p.buyerId && o.sellerId === p.sellerId;

// Stage 2: accept only a provider-retrieved, exact-match capture. Order
// confirmation, listing sale, payment settlement, audit and notifications
// commit together. Multiple webhook deliveries cannot settle the order twice.
const settle = async (p: PaymentDocument, e: GatewayEvidence, session: ClientSession) => {
  const order = await orderCollection().findOne({ _id: p.orderId }, { session });
  if (!order || !orderHasClaim(order, p) || order.status !== "pending" ||
    order.paymentStatus !== "pending" || order.paymentId !== null || order.paidAt !== null) {
    return { outcome: "review_required" as Outcome, payment: await markReview(p, "captured_order_state_conflict", session, e.sessionId) };
  }
  const listing = await listings().findOne({
    _id: order.listingId, sellerId: order.sellerId, reservedOrderId: order._id, status: "active", isArchived: false,
    priceMinor: p.amountMinor,
  }, { session });
  if (!listing) return { outcome: "review_required" as Outcome, payment: await markReview(p, "captured_reservation_conflict", session, e.sessionId) };
  const duplicatePayment = await payments().findOne({
    _id: { $ne: p._id }, provider: p.provider, gatewayPaymentId: e.gatewayPaymentId,
  }, { session });
  if (duplicatePayment) return { outcome: "review_required" as Outcome, payment: await markReview(p, "duplicate_gateway_payment", session, e.sessionId) };
  const now = new Date();
  const paymentPatch = {
    status: "paid" as const, paidEver: true, gatewayCheckoutId: e.sessionId,
    gatewayPaymentId: e.gatewayPaymentId, paidAt: now, verifiedAt: now, reviewReason: null, updatedAt: now,
  };
  const changed = await payments().updateOne({
    _id: p._id, paidEver: false, status: { $in: ["creating", "pending", "review_required"] },
  }, { $set: paymentPatch }, { session });
  if (!changed.matchedCount) throw new PaymentError(409, "Payment state changed; retry");
  const confirmed = await orderCollection().updateOne({
    _id: order._id, status: "pending", paymentStatus: "pending", paymentAttemptId: p._id, paymentId: null, paidAt: null,
  }, {
    $set: { status: "confirmed", paymentStatus: "paid", paymentId: p._id, paidAt: now, updatedAt: now },
    $push: { statusHistory: { status: "confirmed", actorId: "payment-service", actorRole: "system", at: now, reason: "Verified sandbox capture" } },
  }, { session });
  if (!confirmed.matchedCount) throw new PaymentError(409, "Order state changed; retry");
  const sold = await listings().updateOne({
    _id: listing._id, status: "active", reservedOrderId: order._id, isArchived: false,
  }, {
    $set: { status: "sold", reservedOrderId: null, reservationExpiry: null, isFeatured: false, updatedAt: now },
    $inc: { revision: 1 },
  }, { session });
  if (!sold.matchedCount) throw new PaymentError(409, "Reservation changed; retry");
  await audit(p, "settled", session);
  await notice(p, p.buyerId, "payment_success", "Payment confirmed", "Your order payment is verified.", session);
  await notice(p, p.sellerId, "paid_order_received", "New paid order", "You received a verified paid order.", session);
  return { outcome: "paid" as Outcome, payment: { ...p, ...paymentPatch } };
};

// Stage 3: an expired provider session (not just a local timeout) can release
// the item only after verifying that there is no successful or processing PI.
const expireOrder = async (p: PaymentDocument, e: GatewayEvidence, session: ClientSession) => {
  const order = await orderCollection().findOne({ _id: p.orderId }, { session });
  if (!order || !orderHasClaim(order, p) || order.status !== "pending" ||
    order.paymentStatus !== "pending" || order.paymentId !== null || order.paidAt !== null) {
    return { outcome: "review_required" as Outcome, payment: await markReview(p, "expiry_order_state_conflict", session, e.sessionId) };
  }
  const reserved = await listings().findOne({ _id: order.listingId, reservedOrderId: order._id, status: "active", isArchived: false }, { session });
  if (!reserved) return { outcome: "review_required" as Outcome, payment: await markReview(p, "expiry_reservation_conflict", session, e.sessionId) };
  const now = new Date();
  const patch = { status: "expired" as const, gatewayCheckoutId: e.sessionId, verifiedAt: now, reviewReason: null, updatedAt: now };
  const changed = await payments().updateOne({ _id: p._id, paidEver: false }, { $set: patch }, { session });
  if (!changed.matchedCount) throw new PaymentError(409, "Payment state changed; retry");
  const updated = await orderCollection().updateOne({
    _id: order._id, status: "pending", paymentStatus: "pending", paymentAttemptId: p._id, paymentId: null, paidAt: null,
  }, {
    $set: { status: "cancelled", paymentStatus: "failed", cancelledAt: now, cancelReason: "Stripe session verified expired", updatedAt: now },
    $push: { statusHistory: { status: "cancelled", actorId: "payment-service", actorRole: "system", at: now, reason: "Verified unpaid provider expiry" } },
  }, { session });
  if (!updated.matchedCount) throw new PaymentError(409, "Order changed; retry");
  const released = await listings().updateOne({ _id: reserved._id, reservedOrderId: order._id, status: "active" }, {
    $set: { reservedOrderId: null, reservationExpiry: null, updatedAt: now }, $inc: { revision: 1 },
  }, { session });
  if (!released.matchedCount) throw new PaymentError(409, "Reservation changed; retry");
  await audit(p, "expired", session);
  return { outcome: "expired" as Outcome, payment: { ...p, ...patch } };
};

const applyEvidence = async (e: GatewayEvidence, event?: EventRef) => {
  if (!e.attemptId || !ObjectId.isValid(e.attemptId)) return { outcome: "ignored" as Outcome, payment: undefined };
  await ensurePaymentIndexes();
  const eventKey = event ? "stripe:" + event.eventId : null;
  try {
    return await transact(async session => {
      const events = database().collection<{ _id: string; paymentId: ObjectId; eventType: string; receivedAt: Date }>("providerEvents");
      const p = await payments().findOne({ _id: oid(e.attemptId!) }, { session });
      if (!p) return { outcome: "ignored" as Outcome, payment: undefined };
      if (eventKey && await events.findOne({ _id: eventKey }, { session })) return { outcome: "replay" as Outcome, payment: p };
      const classification = classifyEvidence(p, e);
      let result: { outcome: Outcome; payment: PaymentDocument };
      if (classification === "mismatch") result = { outcome: "review_required", payment: await markReview(p, "gateway_identity_amount_or_currency_mismatch", session) };
      else if (p.status === "paid") {
        result = (classification === "paid" && e.gatewayPaymentId === p.gatewayPaymentId) || classification === "pending"
          ? { outcome: "replay", payment: p }
          : { outcome: "review_required", payment: await markReview(p, "paid_provider_state_changed", session) };
      } else if (p.status === "expired") {
        result = classification === "expired" || classification === "pending"
          ? { outcome: "replay", payment: p }
          : { outcome: "review_required", payment: await markReview(p, "expired_provider_state_changed", session) };
      } else if (classification === "paid") result = await settle(p, e, session);
      else if (classification === "expired") result = await expireOrder(p, e, session);
      else if (classification === "uncertain") result = { outcome: "review_required", payment: await markReview(p, "provider_not_terminal_or_capture_unverified", session, e.sessionId) };
      else {
        // Bind the provider session once. Do not clear an existing safety flag
        // just because a subsequent read reports the session still open.
        const patch = {
          gatewayCheckoutId: e.sessionId, status: p.status === "review_required" ? p.status : "pending" as const,
          verifiedAt: new Date(), updatedAt: new Date(),
        };
        await payments().updateOne({ _id: p._id }, { $set: patch }, { session });
        result = { outcome: patch.status === "review_required" ? "review_required" : "pending", payment: { ...p, ...patch } };
      }
      if (event && eventKey) await events.insertOne({ _id: eventKey, paymentId: p._id, eventType: event.eventType, receivedAt: new Date() }, { session });
      return result;
    });
  } catch (error) {
    if (eventKey && (error as { code?: number })?.code === 11000 &&
      await database().collection<{ _id: string }>("providerEvents").findOne({ _id: eventKey })) {
      return { outcome: "replay" as Outcome, payment: await payments().findOne({ _id: oid(e.attemptId!) }) ?? undefined };
    }
    throw error;
  }
};

const retrieve = async (adapter: PaymentGateway, sessionId: string) => {
  try { return await adapter.retrieve(sessionId); }
  catch { throw new PaymentError(503, "Provider verification unavailable; reservation remains protected"); }
};
const initiate = async (id: string, orderId: string) => {
  const adapter = gateway(); // validate sandbox config before making any DB claim
  const p = await claim(id, orderId);
  if (p.status === "paid" || p.status === "expired") return { data: safe(p), checkoutUrl: null };
  let evidence: GatewayEvidence;
  if (p.gatewayCheckoutId) evidence = await retrieve(adapter, p.gatewayCheckoutId);
  else {
    if (Date.now() >= p.createDeadline.getTime()) {
      await transact(async session => {
        const latest = await payments().findOne({ _id: p._id }, { session });
        if (latest && !latest.gatewayCheckoutId && latest.status !== "paid") await markReview(latest, "session_creation_outcome_unknown", session);
      });
      throw new PaymentError(409, "Payment creation needs reconciliation; reservation remains protected");
    }
    try { evidence = await adapter.create(requestFor(p)); }
    catch {
      // Timeouts are ambiguous: the provider might have created a checkout.
      // Retain claim; retry with the same attempt ID, not a fresh charge.
      throw new PaymentError(503, "Checkout creation uncertain; retry the same order shortly");
    }
  }
  // An unexpected provider response cannot operate on another attempt.
  if (evidence.attemptId !== p._id.toHexString()) {
    await transact(async session => {
      const latest = await payments().findOne({ _id: p._id }, { session });
      if (latest) await markReview(latest, "provider_attempt_mismatch", session);
    });
    throw new PaymentError(409, "Provider identity requires reconciliation");
  }
  const result = await applyEvidence(evidence);
  if (!result.payment) throw new PaymentError(409, "Payment requires reconciliation");
  return {
    data: safe(result.payment),
    // Hosted URL is returned only to the authenticated buyer of this order.
    checkoutUrl: result.outcome === "pending" ? evidence.checkoutUrl : null,
  };
};
const reconcile = async (actorId: string, role: Role, orderId: string, action: "verify" | "cancel") => {
  const adapter = gateway();
  const order = await orderFor(actorId, role, orderId);
  if (!order.paymentAttemptId) throw new PaymentError(409, "No payment attempt; use the normal order cancellation route");
  const p = await payments().findOne({ _id: order.paymentAttemptId, orderId: order._id });
  if (!p || !p.gatewayCheckoutId) throw new PaymentError(409, "Provider session not known; retry initiation or request reconciliation");
  let evidence = await retrieve(adapter, p.gatewayCheckoutId);
  if (action === "cancel" && classifyEvidence(p, evidence) === "pending") {
    try { evidence = await adapter.expire(p.gatewayCheckoutId); }
    catch { throw new PaymentError(503, "Provider expiry not confirmed; reservation remains protected"); }
  }
  if (evidence.attemptId !== p._id.toHexString()) throw new PaymentError(409, "Payment identity mismatch");
  const result = await applyEvidence(evidence);
  if (!result.payment) throw new PaymentError(409, "Payment requires reconciliation");
  return { data: safe(result.payment), outcome: result.outcome };
};
const webhook = async (sessionId: string, event: EventRef) => {
  const adapter = gateway();
  const evidence = await retrieve(adapter, sessionId);
  return (await applyEvidence(evidence, event)).outcome;
};

const list = async (id: string, scope: "buyer" | "seller" | "admin", query: PaymentQuery) => {
  const actor = await requireActor(id, scope);
  await ensurePaymentIndexes();
  const filter: Filter<PaymentDocument> = scope === "buyer" ? { buyerId: actor } : scope === "seller" ? { sellerId: actor } : {};
  if (query.status) filter.status = query.status;
  if (query.q) {
    const regex = new RegExp(query.q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    filter.$or = [{ transactionId: regex }, { productTitle: regex }];
  }
  const [r] = await payments().aggregate<{ rows: PaymentDocument[]; counts: { total: number }[] }>([
    { $match: filter }, { $facet: {
      rows: [{ $sort: { createdAt: -1, _id: -1 } }, { $skip: (query.page - 1) * query.limit }, { $limit: query.limit }],
      counts: [{ $count: "total" }],
    } },
  ], { maxTimeMS: 10_000 }).toArray();
  const total = r?.counts[0]?.total ?? 0;
  return { data: (r?.rows ?? []).map(safe), meta: { page: query.page, limit: query.limit, total, totalPages: Math.ceil(total / query.limit) } };
};
export const PaymentService = { initiate, reconcile, webhook, list };
