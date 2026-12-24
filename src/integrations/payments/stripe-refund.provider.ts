import Stripe from "stripe";
import { getPaymentConfig } from "../../config/payment-env.js";

export type RefundIdentity = { attemptId: string; orderId: string; paymentIntentId: string; amountMinor: number };
type RefundEvidence = Pick<Stripe.Refund, "id" | "payment_intent" | "amount" | "currency" | "metadata" | "status">;

// Provider response must identify this order, attempt, PaymentIntent and the
// original full BDT amount. A pending/failed refund is not a reversal.
export function classifyStripeRefund(identity: RefundIdentity, evidence: RefundEvidence) {
  const pi = typeof evidence.payment_intent === "string" ? evidence.payment_intent : evidence.payment_intent?.id;
  if (!/^re_[A-Za-z0-9]+$/.test(evidence.id) || pi !== identity.paymentIntentId ||
    evidence.amount !== identity.amountMinor || evidence.currency !== "bdt" ||
    evidence.metadata?.zoorcaAttemptId !== identity.attemptId ||
    evidence.metadata?.zoorcaOrderId !== identity.orderId) return "review_required" as const;
  if (evidence.status === "succeeded") return "succeeded" as const;
  if (evidence.status === "pending" || evidence.status === "requires_action") return "processing" as const;
  return "review_required" as const;
}

export class StripeRefundGateway {
  private readonly stripe = new Stripe(getPaymentConfig().STRIPE_SECRET_KEY, {
    timeout: 15_000, maxNetworkRetries: 1,
  });
  // Only a test-key and independently retrieved, matching sandbox PaymentIntent.
  async check(identity: RefundIdentity, start: boolean) {
    if (!/^pi_[A-Za-z0-9]+$/.test(identity.paymentIntentId) ||
        !Number.isSafeInteger(identity.amountMinor) || identity.amountMinor <= 0) throw new Error("Invalid refund identity");
    const pi = await this.stripe.paymentIntents.retrieve(identity.paymentIntentId, { expand: ["latest_charge"] });
    const charge = pi.latest_charge && typeof pi.latest_charge !== "string" ? pi.latest_charge : null;
    if (pi.livemode !== false || pi.status !== "succeeded" ||
        pi.amount !== identity.amountMinor || pi.amount_received !== identity.amountMinor || pi.currency !== "bdt" ||
        pi.metadata.zoorcaAttemptId !== identity.attemptId || pi.metadata.zoorcaOrderId !== identity.orderId ||
        !charge || charge.livemode !== false || !charge.captured || !charge.paid || charge.disputed ||
        charge.currency !== "bdt" || charge.amount_captured !== identity.amountMinor) throw new Error("Refund capture mismatch");
    if (start) {
      if (charge.amount_refunded !== 0 || charge.refunded) throw new Error("Existing refund requires review");
      const result = await this.stripe.refunds.create({
        payment_intent: identity.paymentIntentId,
        amount: identity.amountMinor,
        metadata: { zoorcaAttemptId: identity.attemptId, zoorcaOrderId: identity.orderId },
      }, { idempotencyKey: "zoorca-full-refund-" + identity.attemptId });
      return this.stripe.refunds.retrieve(result.id);
    }
    // Never submit another create call after the original request was claimed.
    // Discover the existing refund by merchant metadata even after a timeout.
    const page = await this.stripe.refunds.list({ payment_intent: identity.paymentIntentId, limit: 100 });
    const matches = page.data.filter(r => r.metadata?.zoorcaAttemptId === identity.attemptId &&
      r.metadata?.zoorcaOrderId === identity.orderId);
    if (page.has_more || matches.length !== 1) return null;
    return this.stripe.refunds.retrieve(matches[0].id);
  }
}
