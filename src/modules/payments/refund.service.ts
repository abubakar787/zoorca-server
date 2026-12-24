import { ObjectId } from "mongodb";
import { StripeRefundGateway, classifyStripeRefund } from "../../integrations/payments/stripe-refund.provider.js";
import { orderCollection } from "../orders/order.service.js";
import { database, payments, transact } from "./payment.repository.js";
import { PaymentError } from "./payment.types.js";
import type { PaymentDocument, RefundRecord } from "./payment.types.js";

const summary = (p: PaymentDocument) => ({
  orderId: p.orderId.toHexString(), transactionId: p.transactionId, provider: p.provider,
  amount: p.amountMinor / 100, currency: p.currency, paymentStatus: p.status,
  refundStatus: p.refund?.status, requestedAt: p.refund?.requestedAt, verifiedAt: p.refund?.verifiedAt,
});

export async function refundStripeOrder(adminId: string, orderId: string) {
  let adapter: StripeRefundGateway;
  try { adapter = new StripeRefundGateway(); }
  catch { throw new PaymentError(503, "Stripe sandbox refund unavailable"); }
  const orderObjectId = new ObjectId(orderId);
  const claim = await transact(async session => {
    const user = await database().collection<{ _id: ObjectId | string; role: string; isBanned?: boolean }>("user")
      .findOne({ _id: { $in: ObjectId.isValid(adminId) ? [adminId, new ObjectId(adminId)] : [adminId] },
        role: "admin", isBanned: { $ne: true } }, { session });
    if (!user) throw new PaymentError(403, "Access forbidden");
    const order = await orderCollection().findOne({ _id: orderObjectId }, { session });
    if (!order || !order.paymentId) throw new PaymentError(404, "Paid order not found");
    const p = await payments().findOne({ _id: order.paymentId, orderId: order._id }, { session });
    if (!p || p.provider !== "stripe") throw new PaymentError(409, "Only Stripe sandbox refunds are supported; SSL requires review");
    if (!p.paidEver || !p.gatewayPaymentId || p.amountMinor !== order.amountMinor ||
        p.buyerId !== order.buyerId || p.sellerId !== order.sellerId || order.currency !== "BDT" ||
        p.currency !== order.currency || !order.paymentAttemptId?.equals(p._id) || !order.paidAt || !p.paidAt) {
      throw new PaymentError(409, "Verified payment identity required");
    }
    if (p.refund?.status === "succeeded" && p.status === "refunded" && order.status === "refunded" &&
        order.paymentStatus === "refunded") return { payment: p, start: false, done: true };
    if (order.status !== "confirmed" || order.paymentStatus !== "paid" || p.status !== "paid") {
      throw new PaymentError(409, "Only verified paid, unshipped orders qualify");
    }
    if (p.refund) {
      if (!order.refundPending) throw new PaymentError(409, "Refund needs manual review");
      return { payment: p, start: false, done: false };
    }
    if (p.reviewReason || order.refundPending) throw new PaymentError(409, "Payment needs manual review");
    const now = new Date();
    const record: RefundRecord = { status: "requested", requestedAt: now, requestedBy: adminId, verifiedAt: null };
    const locked = await orderCollection().updateOne({ _id: order._id, status: "confirmed", paymentStatus: "paid",
      refundPending: { $ne: true }, paymentId: p._id }, { $set: { refundPending: true, updatedAt: now } }, { session });
    if (!locked.matchedCount) throw new PaymentError(409, "Order state changed");
    const payment = await payments().updateOne({ _id: p._id, status: "paid", refund: { $exists: false } },
      { $set: { refund: record, updatedAt: now } }, { session });
    if (!payment.matchedCount) throw new PaymentError(409, "Payment changed");
    await database().collection("auditEvents").insertOne({
      actor: { id: adminId, role: "admin" }, action: "payment.refund_requested",
      resource: { type: "payment", id: p._id.toHexString() }, timestamp: now,
      metadata: { orderId, provider: "stripe", amountMinor: p.amountMinor },
    }, { session });
    return { payment: { ...p, refund: record }, start: true, done: false };
  });
  const p = claim.payment;
  if (claim.done) return summary(p);
  const identity = { attemptId: p._id.toHexString(), orderId: p.orderId.toHexString(),
    paymentIntentId: p.gatewayPaymentId!, amountMinor: p.amountMinor };
  // The claim is durable BEFORE external IO. If a server crashes or a call
  // fails we keep fulfillment blocked and only read provider results later.
  let status: RefundRecord["status"] = "review_required";
  try {
    const evidence = await adapter.check(identity, claim.start);
    if (evidence) status = classifyStripeRefund(identity, evidence);
  } catch { /* never claim success after timeout or uncertain provider result */ }
  return transact(async session => {
    const latest = await payments().findOne({ _id: p._id }, { session });
    if (!latest?.refund) throw new PaymentError(409, "Refund claim missing");
    if (latest.status === "refunded" && latest.refund.status === "succeeded") return summary(latest);
    const now = new Date();
    const record: RefundRecord = { ...latest.refund, status, verifiedAt: status === "succeeded" ? now : null };
    // A concurrent reconciliation cannot regress a successfully verified refund.
    if (status === "succeeded") {
      const changed = await orderCollection().updateOne({ _id: p.orderId, status: "confirmed", paymentStatus: "paid",
        refundPending: true, paymentId: p._id }, {
        $set: { status: "refunded", paymentStatus: "refunded", refundPending: false, updatedAt: now },
        $push: { statusHistory: { status: "refunded", actorId: adminId, actorRole: "admin", at: now, reason: "Verified full Stripe sandbox refund" } },
      }, { session });
      if (!changed.matchedCount) throw new PaymentError(409, "Refund verified but order needs reconciliation");
      // Keep listing sold; relisting/restocking needs separate human review.
    }
    const saved = await payments().updateOne({ _id: p._id, status: "paid" }, {
      $set: { refund: record, ...(status === "succeeded" ? { status: "refunded" as const, reviewReason: null } : {}),
        updatedAt: now },
    }, { session });
    if (!saved.matchedCount) throw new PaymentError(409, "Payment state changed; reconcile again");
    if (status === "succeeded" || latest.refund.status !== status) await database().collection("auditEvents").insertOne({
      actor: { id: adminId, role: "admin" }, action: "payment.refund_" + status,
      resource: { type: "payment", id: p._id.toHexString() }, timestamp: now,
      metadata: { orderId, provider: "stripe", amountMinor: p.amountMinor },
    }, { session });
    return summary({ ...latest, refund: record, status: status === "succeeded" ? "refunded" : latest.status });
  });
}
