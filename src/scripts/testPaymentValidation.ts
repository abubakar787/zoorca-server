// Offline rules. All evidence below is synthetic; this script never contacts
// Stripe or MongoDB and is not a way to mark any actual order paid.
import assert from "node:assert/strict";
import { ObjectId } from "mongodb";
import { classifyEvidence } from "../modules/payments/payment.types.js";
import type { PaymentDocument } from "../modules/payments/payment.types.js";
import type { GatewayEvidence } from "../integrations/payments/payment.interface.js";
import { safeStripeCheckoutUrl } from "../integrations/payments/stripe.provider.js";
import { canStartProviderCreation, isSupportedSslAmount } from "../modules/payments/payment-provider.policy.js";
import { initiateSchema } from "../modules/payments/payment.validation.js";

const now = new Date();
const p: PaymentDocument = {
  _id: new ObjectId(), orderId: new ObjectId(), transactionId: "synthetic", buyerId: "synthetic-buyer",
  sellerId: "synthetic-seller", provider: "stripe", amountMinor: 125050, currency: "BDT",
  status: "pending", paidEver: false, gatewayCheckoutId: "cs_test_fixture", gatewayPaymentId: null,
  productTitle: "Synthetic fixture", successUrl: "http://localhost:5000/api/v1/payments/result",
  cancelUrl: "http://localhost:5000/api/v1/payments/result", expiresAt: now, createDeadline: now,
  verifiedAt: null, paidAt: null, reviewReason: null, createdAt: now, updatedAt: now,
};
const verified: GatewayEvidence = {
  provider: "stripe", sandbox: true, sessionId: "cs_test_fixture",
  attemptId: p._id.toHexString(), orderId: p.orderId.toHexString(), referenceId: p.orderId.toHexString(),
  amountMinor: p.amountMinor, currency: "BDT", state: "complete", paymentState: "paid",
  gatewayPaymentId: "pi_fixture", captured: true, safelyExpired: false, checkoutUrl: null,
};
let passed = 0;
const check = (label: string, work: () => void) => {
  work(); passed++; console.log("PASS: " + label);
};
check("Fully matched captured payment is eligible for settlement", () => assert.equal(classifyEvidence(p, verified), "paid"));
check("Amount mismatch rejected", () => assert.equal(classifyEvidence(p, { ...verified, amountMinor: 1 }), "mismatch"));
check("Currency mismatch rejected", () => assert.equal(classifyEvidence(p, { ...verified, currency: "USD" }), "mismatch"));
check("Order or external reference mismatch rejected", () => {
  assert.equal(classifyEvidence(p, { ...verified, orderId: "wrong" }), "mismatch");
  assert.equal(classifyEvidence(p, { ...verified, referenceId: "wrong" }), "mismatch");
});
check("Attempt or session mismatch rejected", () => {
  assert.equal(classifyEvidence(p, { ...verified, attemptId: "wrong" }), "mismatch");
  assert.equal(classifyEvidence(p, { ...verified, sessionId: "another" }), "mismatch");
});
check("Live or foreign provider evidence rejected", () => {
  assert.equal(classifyEvidence(p, { ...verified, sandbox: false }), "mismatch");
  assert.equal(classifyEvidence(p, { ...verified, provider: "sslcommerz" }), "mismatch");
});
check("Paid flag alone without verified capture rejected", () =>
  assert.equal(classifyEvidence(p, { ...verified, captured: false }), "uncertain"));
check("Missing payment identity cannot settle", () =>
  assert.equal(classifyEvidence(p, { ...verified, gatewayPaymentId: null }), "uncertain"));
check("Open unpaid checkout stays pending", () =>
  assert.equal(classifyEvidence(p, { ...verified, state: "open", paymentState: "unpaid", captured: false }), "pending"));
check("Only verified terminal unpaid expiry may release", () => {
  const expired = { ...verified, state: "expired" as const, paymentState: "unpaid" as const, captured: false };
  assert.equal(classifyEvidence(p, { ...expired, safelyExpired: false }), "uncertain");
  assert.equal(classifyEvidence(p, { ...expired, safelyExpired: true }), "expired");
});
check("Client payment amount, payment state and unsupported gateway rejected", () => {
  assert.equal(initiateSchema.safeParse({ method: "stripe", amount: 1 }).success, false);
  assert.equal(initiateSchema.safeParse({ method: "stripe", status: "paid" }).success, false);
  assert.equal(initiateSchema.safeParse({ method: "sslcommerz", amount: 1 }).success, false);
  assert.equal(initiateSchema.safeParse({ method: "sslcommerz" }).success, true);
  assert.equal(initiateSchema.safeParse({ method: "bkash" }).success, false);
  assert.equal(initiateSchema.safeParse({ method: "stripe" }).success, true);
});
check("Only trusted HTTPS Stripe checkout URL returned", () => {
  assert.ok(safeStripeCheckoutUrl("https://checkout.stripe.com/c/pay/cs_test_fixture"));
  assert.equal(safeStripeCheckoutUrl("https://checkout.stripe.com.evil.example/pay"), null);
  assert.equal(safeStripeCheckoutUrl("http://checkout.stripe.com/pay"), null);
});
check("Only newly committed SSL attempt can create a provider session", () => {
  const deadline = new Date(now.getTime() + 60000);
  assert.equal(canStartProviderCreation("sslcommerz", true, deadline, now), true);
  assert.equal(canStartProviderCreation("sslcommerz", false, deadline, now), false);
  assert.equal(canStartProviderCreation("stripe", false, deadline, now), true);
  assert.equal(canStartProviderCreation("sslcommerz", true, now, now), false);
});
check("SSL amount is exact minor unit and inside provider limits", () => {
  for (const a of [1000, 150025, 50_000_000]) assert.equal(isSupportedSslAmount(a), true);
  for (const a of [999, 50_000_001, 1000.5, NaN]) assert.equal(isSupportedSslAmount(a), false);
});
check("SSL capture obeys same identity and amount fence", () => {
  const ssl = { ...p, provider: "sslcommerz" as const, gatewayCheckoutId: "ssl_session" };
  const capture = { ...verified, provider: "sslcommerz" as const, sessionId: "ssl_session" };
  assert.equal(classifyEvidence(ssl, capture), "paid");
  assert.equal(classifyEvidence(ssl, { ...capture, amountMinor: 1 }), "mismatch");
  assert.equal(classifyEvidence(ssl, { ...capture, captured: false }), "uncertain");
  assert.equal(classifyEvidence(ssl, verified), "mismatch");
});
console.log("ALL " + passed + " OFFLINE PAYMENT VALIDATION CHECKS PASSED");
