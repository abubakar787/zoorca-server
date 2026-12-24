import assert from "node:assert/strict";
import { assertHostedDeployment, isHostedDemo, sandboxPaymentsAllowed, sslReturnAllowed } from "../config/hosted-demo.js";
import { classifyStripeRefund } from "../integrations/payments/stripe-refund.provider.js";
const demo = {
  NODE_ENV: "production", DB_NAME: "zoorca_demo", ZOORCA_HOSTED_DEMO: "true", VERCEL: "1",
  BETTER_AUTH_URL: "https://server.example.com", CLIENT_URL: "https://client.example.com",
};
const hosted = { ...demo, ZOORCA_HOSTED_SANDBOX_PAYMENTS: "true" };
assert.equal(isHostedDemo(demo), true);
assert.doesNotThrow(() => assertHostedDeployment(demo));
for (const invalid of [
  { ...demo, DB_NAME: "zoorca_dev" }, { ...demo, ZOORCA_HOSTED_DEMO: undefined },
  { ...demo, BETTER_AUTH_URL: "http://localhost:5000" }, { ...demo, CLIENT_URL: undefined },
]) {
  assert.equal(isHostedDemo(invalid), false);
  assert.throws(() => assertHostedDeployment(invalid));
}
assert.equal(sandboxPaymentsAllowed(demo), false);
assert.equal(sandboxPaymentsAllowed(hosted), true);
assert.equal(sandboxPaymentsAllowed({ NODE_ENV: "development", DB_NAME: "zoorca_dev" }), true);
assert.equal(sandboxPaymentsAllowed({ NODE_ENV: "development", DB_NAME: "zoorca_dev", VERCEL: "1" }), false);
assert.equal(sandboxPaymentsAllowed({ ...hosted, DB_NAME: "zoorca_prod" }), false);
assert.equal(sslReturnAllowed("https://server.example.com/api/v1/payments/sslcommerz/result?outcome=success", hosted), true);
assert.equal(sslReturnAllowed("https://evil.example.com/api/v1/payments/sslcommerz/result", hosted), false);
assert.equal(sslReturnAllowed("https://server.example.com/api/v1/payments/sslcommerz/result", demo), false);
assert.equal(sslReturnAllowed("http://localhost:5000/api/v1/payments/sslcommerz/result", demo), false);
console.log("PASS: hosted demo, sandbox opt-in and callback boundaries");

const identity = { attemptId: "attempt", orderId: "order", paymentIntentId: "pi_test", amountMinor: 125000 };
const evidence = {
  id: "re_fixture", payment_intent: identity.paymentIntentId, amount: identity.amountMinor,
  currency: "bdt", metadata: { zoorcaAttemptId: identity.attemptId, zoorcaOrderId: identity.orderId },
  status: "succeeded",
};
assert.equal(classifyStripeRefund(identity, evidence), "succeeded");
for (const patch of [
  { amount: 1 }, { currency: "usd" }, { payment_intent: "pi_other" }, { id: "invalid" },
  { metadata: null }, { metadata: { zoorcaAttemptId: "other", zoorcaOrderId: "order" } },
  { status: "failed" }, { status: "canceled" },
]) assert.equal(classifyStripeRefund(identity, { ...evidence, ...patch }), "review_required");
assert.equal(classifyStripeRefund(identity, { ...evidence, status: "pending" }), "processing");
console.log("PASS: exact Stripe refund evidence, missing and non-terminal evidence");
console.log("ALL HOSTED DEMO / REFUND POLICY CHECKS PASSED (NO DATABASE OR PROVIDER CALL)");
