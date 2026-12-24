import assert from "node:assert/strict";
import {
  SslCommerzPaymentGateway, safeSslCheckoutUrl, sslAmountMinor, verifiedSslCapture,
} from "../integrations/payments/sslcommerz.provider.js";
import type { PaymentRequest } from "../integrations/payments/payment.interface.js";

const attemptId = "a".repeat(24);
const orderId = "b".repeat(24);
const sessionId = "TEST_SESSION_01";
const valId = "TEST_VALIDATION_01";
const bankId = "TEST_BANK_01";
const good = {
  APIConnect: "DONE", status: "VALID", sessionkey: sessionId,
  tran_id: attemptId, val_id: valId, bank_tran_id: bankId,
  amount: "1500.25", currency_amount: "1500.25", currency: "BDT",
  currency_type: "BDT", value_a: attemptId, value_b: orderId, risk_level: "0",
};
const validated = { ...good, status: "VALIDATED" };
const checkoutUrl = "https://sandbox.sslcommerz.com/gwprocess/v4/gw.php?Q=PAY&SESSIONKEY=TEST_SESSION_01";
const input: PaymentRequest = {
  attemptId, orderId, title: "Synthetic test item", amountMinor: 150025, currency: "BDT",
  expiresAt: new Date(Date.now() + 45 * 60_000),
  successUrl: "http://127.0.0.1:5051/result?outcome=success",
  cancelUrl: "http://127.0.0.1:5051/result?outcome=cancel",
};
let count = 0;
const test = async (name: string, run: () => void | Promise<void>) => {
  await run(); count++; console.log("PASS: " + name);
};
const gateway = (transport: typeof fetch) => new SslCommerzPaymentGateway(
  { storeId: "synthetic_store", storePassword: "synthetic_password" }, transport,
);
const mockResponse = (body: unknown) => new Response(JSON.stringify(body), {
  status: 200, headers: { "Content-Type": "application/json" },
});

await test("Exact integer poisha conversion", () => {
  assert.equal(sslAmountMinor("1500.25"), 150025);
  assert.equal(sslAmountMinor("10"), 1000);
  assert.equal(sslAmountMinor("0.01"), 1);
  for (const v of ["1.001", "1e3", "-1", "1,000.00", "", null, NaN]) assert.equal(sslAmountMinor(v), null);
});
await test("Only HTTPS sandbox hosted URLs accepted", () => {
  assert.equal(safeSslCheckoutUrl(checkoutUrl), checkoutUrl);
  for (const u of ["https://securepay.sslcommerz.com/", "http://sandbox.sslcommerz.com/",
    "https://sandbox.sslcommerz.com.evil.example/", "https://user@sandbox.sslcommerz.com/",
    "https://sandbox.sslcommerz.com:8443/"]) assert.equal(safeSslCheckoutUrl(u), null);
});
await test("Authenticated matching query and validation permit capture", () => {
  const got = verifiedSslCapture(sessionId, good, validated);
  assert.equal(got.captured, true); assert.equal(got.gatewayPaymentId, bankId);
  assert.equal(got.amountMinor, input.amountMinor); assert.equal(got.orderId, orderId);
});
await test("Wrong session key rejected", () => {
  assert.equal(verifiedSslCapture("OTHER", good, validated).captured, false);
});
await test("Wrong transaction or metadata rejected", () => {
  for (const patch of [{ tran_id: orderId }, { value_a: orderId }, { value_b: attemptId }]) {
    assert.equal(verifiedSslCapture(sessionId, good, { ...validated, ...patch }).captured, false);
  }
});
await test("Amount and converted currency mismatch rejected", () => {
  for (const patch of [{ amount: "1500.24" }, { currency_amount: "1500.24" },
    { currency: "USD" }, { currency_type: "USD" }]) {
    assert.equal(verifiedSslCapture(sessionId, good, { ...validated, ...patch }).captured, false);
  }
});
await test("High risk or missing risk never settles", () => {
  for (const v of ["1", 1, undefined]) {
    assert.equal(verifiedSslCapture(sessionId, good, { ...validated, risk_level: v }).captured, false);
    assert.equal(verifiedSslCapture(sessionId, { ...good, risk_level: v }, validated).captured, false);
  }
});
await test("Invalid, pending or unauthenticated validation rejected", () => {
  for (const patch of [{ status: "PENDING" }, { status: "INVALID_TRANSACTION" },
    { APIConnect: "FAILED" }, { APIConnect: undefined }]) {
    assert.equal(verifiedSslCapture(sessionId, good, { ...validated, ...patch }).captured, false);
  }
});
await test("Missing or mismatched bank/validation reference rejected", () => {
  for (const patch of [{ bank_tran_id: "" }, { bank_tran_id: "OTHER" }, { val_id: "OTHER" }]) {
    assert.equal(verifiedSslCapture(sessionId, good, { ...validated, ...patch }).captured, false);
  }
});
await test("Create is POST once; trusted amount and metadata sent, not paid", async () => {
  let calls = 0;
  const g = gateway(async (url, options) => {
    calls++;
    assert.equal(String(url), "https://sandbox.sslcommerz.com/gwprocess/v4/api.php");
    assert.equal(options?.method, "POST");
    assert.equal(options?.redirect, "error");
    const form = options?.body;
    assert.ok(form instanceof URLSearchParams);
    assert.equal(form.get("total_amount"), "1500.25");
    assert.equal(form.get("currency"), "BDT");
    assert.equal(form.get("tran_id"), attemptId);
    assert.equal(form.get("value_a"), attemptId);
    assert.equal(form.get("value_b"), orderId);
    return mockResponse({ status: "SUCCESS", sessionkey: sessionId, GatewayPageURL: checkoutUrl });
  });
  const e = await g.create(input);
  assert.equal(calls, 1); assert.equal(e.captured, false);
  assert.equal(e.state, "open"); assert.equal(e.checkoutUrl, checkoutUrl);
});
await test("Invalid input rejected before network", async () => {
  const g = gateway(async () => { throw new Error("Unexpected network"); });
  await assert.rejects(g.create({ ...input, amountMinor: 999 }), /Invalid sandbox payment request/);
  await assert.rejects(g.create({ ...input, successUrl: "https://untrusted.example/" }), /local HTTP/);
});
await test("Ambiguous POST failure never transparently retries", async () => {
  let calls = 0;
  const g = gateway(async () => { calls++; throw new Error("Synthetic timeout"); });
  await assert.rejects(g.create(input), /network request failed/); assert.equal(calls, 1);
});
await test("Retrieve queries session then provider-issued validation ID", async () => {
  let calls = 0;
  const g = gateway(async (url, options) => {
    const parsed = new URL(String(url));
    assert.equal(parsed.origin, "https://sandbox.sslcommerz.com");
    assert.equal(options?.method, "GET"); calls++;
    if (calls === 1) {
      assert.equal(parsed.pathname, "/validator/api/merchantTransIDvalidationAPI.php");
      assert.equal(parsed.searchParams.get("sessionkey"), sessionId);
      return mockResponse(good);
    }
    assert.equal(parsed.pathname, "/validator/api/validationserverAPI.php");
    assert.equal(parsed.searchParams.get("val_id"), valId);
    return mockResponse(validated);
  });
  assert.equal((await g.retrieve(sessionId)).captured, true);
  assert.equal(calls, 2);
  assert.equal(g.lastVerificationIssue, "capture_verified");
});
await test("Unpaid or unknown status never releases a reservation", async () => {
  for (const state of ["PENDING", "FAILED", "CANCELLED", "EXPIRED", "UNATTEMPTED"]) {
    const g = gateway(async () => mockResponse({ ...good, status: state }));
    const e = await g.expire(sessionId);
    assert.equal(e.captured, false); assert.equal(e.safelyExpired, false);
  }
});
await test("Foreign session response cannot trigger validation", async () => {
  let calls = 0;
  const g = gateway(async () => { calls++; return mockResponse({ ...good, sessionkey: "OTHER" }); });
  assert.equal((await g.retrieve(sessionId)).captured, false); assert.equal(calls, 1);
  assert.equal(g.lastVerificationIssue, "query_authentication_or_session_not_confirmed");
});
console.log("ALL " + count + " OFFLINE SSLCOMMERZ VALIDATION CHECKS PASSED");
