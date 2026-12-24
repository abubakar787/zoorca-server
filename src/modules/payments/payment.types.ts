import type { ObjectId } from "mongodb";
import type { PaymentProviderName, GatewayEvidence } from "../../integrations/payments/payment.interface.js";

export type AttemptStatus = "creating" | "pending" | "paid" | "expired" | "review_required" | "refunded";
export type RefundRecord = { status: "requested" | "processing" | "review_required" | "succeeded"; requestedAt: Date; requestedBy: string; verifiedAt: Date | null };
export interface PaymentDocument {
  _id: ObjectId;
  transactionId: string;
  orderId: ObjectId;
  buyerId: string;
  sellerId: string;
  provider: PaymentProviderName;
  amountMinor: number;
  currency: "BDT";
  status: AttemptStatus;
  paidEver: boolean;
  refund?: RefundRecord;
  gatewayCheckoutId: string | null;
  gatewayPaymentId: string | null;
  productTitle: string;
  successUrl: string;
  cancelUrl: string;
  expiresAt: Date;
  createDeadline: Date;
  verifiedAt: Date | null;
  paidAt: Date | null;
  reviewReason: string | null;
  createdAt: Date;
  updatedAt: Date;
}
export class PaymentError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = "PaymentError";
  }
}

// Pure, reusable validation for all adapters. This function is also unit-tested
// without a gateway connection. "paid" requires a provider-verified capture.
export const classifyEvidence = (p: PaymentDocument, e: GatewayEvidence):
  "paid" | "expired" | "pending" | "mismatch" | "uncertain" => {
  if (p.provider !== e.provider || !e.sandbox ||
    p._id.toHexString() !== e.attemptId || p.orderId.toHexString() !== e.orderId ||
    p.orderId.toHexString() !== e.referenceId || p.amountMinor !== e.amountMinor ||
    p.currency !== e.currency || !e.sessionId ||
    (p.gatewayCheckoutId && p.gatewayCheckoutId !== e.sessionId) ||
    (p.gatewayPaymentId && e.gatewayPaymentId && p.gatewayPaymentId !== e.gatewayPaymentId)) return "mismatch";

  if (e.paymentState === "paid") {
    return e.state === "complete" && e.captured && !!e.gatewayPaymentId ? "paid" : "uncertain";
  }
  if (e.state === "expired") return e.paymentState === "unpaid" && e.safelyExpired ? "expired" : "uncertain";
  if (e.state === "open" && e.paymentState === "unpaid") return "pending";
  return "uncertain";
};
