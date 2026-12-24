import assert from "node:assert/strict";
import { makeSslIpnToken, matchSslIpnToken, sslIpnBase, makeSslIpnUrl, sslIpnPath, parseSslIpn } from "../config/sslcommerz-ipn.js";
import { SslCommerzPaymentGateway } from "../integrations/payments/sslcommerz.provider.js";
import type { PaymentRequest } from "../integrations/payments/payment.interface.js";

const secret = "1".repeat(64), attempt = "a".repeat(24), order = "b".repeat(24);
const token = makeSslIpnToken(secret, attempt);
const base = "https://staging.example.com" + sslIpnPath;
const form = { status: "VALID", tran_id: attempt, value_a: attempt, value_b: order,
  val_id: "TEST_VAL", bank_tran_id: "TEST_BANK", amount: "1500.25",
  currency: "BDT", store_id: "test_store" };
let count = 0;
const test = async (label: string, task: () => void | Promise<void>) => {
  await task(); count++; console.log("PASS: " + label);
};
await test("Attempt-specific token uses constant-time comparison", () => {
  assert.equal(matchSslIpnToken(secret, attempt, token), true);
  assert.equal(matchSslIpnToken(secret, order, token), false);
  assert.equal(matchSslIpnToken("2".repeat(64), attempt, token), false);
  assert.equal(matchSslIpnToken(secret, attempt, "0".repeat(64)), false);
  assert.equal(matchSslIpnToken(secret, attempt, [token]), false);
});
await test("Exact public HTTPS callback URL and bounded capability path", () => {
  assert.equal(makeSslIpnUrl(base, secret, attempt), base + "/" + attempt + "/" + token);
  for (const u of ["http://staging.example.com" + sslIpnPath, base + "?x=1", base + "#x",
    "https://user@staging.example.com" + sslIpnPath, "https://127.0.0.1" + sslIpnPath,
    "https://staging.example.com/wrong"]) assert.throws(() => sslIpnBase(u));
});
await test("Scalar identity and required provider references are parsed", () => {
  const parsed = parseSslIpn({ ...form, card_no: "SYNTHETIC_DO_NOT_RETAIN" }, attempt);
  assert.ok(parsed);
  assert.equal(parsed.tranId, attempt); assert.equal(parsed.validationId, form.val_id);
  assert.equal("card_no" in parsed, false);
});
await test("Noncapture, malformed, duplicate and mismatched notifications rejected", () => {
  for (const patch of [{ status: "FAILED" }, { tran_id: order }, { value_a: order },
    { value_b: [order] }, { val_id: "" }, { bank_tran_id: "../../bad" },
    { currency: "USD" }, { amount: "1e3" }, { amount: [form.amount] }, { store_id: null }]) {
    assert.equal(parseSslIpn({ ...form, ...patch }, attempt), null);
  }
});
const good = { APIConnect: "DONE", status: "VALID", sessionkey: "TEST_SESSION", tran_id: attempt,
  val_id: form.val_id, bank_tran_id: form.bank_tran_id, amount: form.amount,
  currency_amount: form.amount, currency_type: "BDT", currency: "BDT",
  value_a: attempt, value_b: order, risk_level: "0" };
const response = (x: unknown) => new Response(JSON.stringify(x), { status: 200 });
await test("Per-attempt IPN URL added only when configured", async () => {
  const input: PaymentRequest = { attemptId: attempt, orderId: order, title: "Synthetic test", amountMinor: 150025,
    currency: "BDT", expiresAt: new Date(), successUrl: "http://localhost:5000/result", cancelUrl: "http://localhost:5000/result" };
  for (const configured of [false, true]) {
    const adapter = new SslCommerzPaymentGateway({ storeId: "test_store", storePassword: "fake" },
      async (_url, options) => {
        const fields = options?.body;
        assert.ok(fields instanceof URLSearchParams);
        assert.equal(fields.get("ipn_url"), configured ? makeSslIpnUrl(base, secret, attempt) : null);
        return response({ status: "SUCCESS", sessionkey: "TEST_SESSION", GatewayPageURL: "https://sandbox.sslcommerz.com/test" });
      }, configured ? id => makeSslIpnUrl(base, secret, id) : undefined);
    assert.equal((await adapter.create(input)).captured, false);
  }
});
await test("Validation ID exposed internally only after exact authenticated capture", async () => {
  let mode = "valid", calls = 0;
  const adapter = new SslCommerzPaymentGateway({ storeId: "test_store", storePassword: "fake" }, async () => {
    calls++;
    if (mode === "pending") return response({ ...good, status: "PENDING" });
    if (calls % 2 === 1) return response(good);
    return response({ ...good, risk_level: mode === "risk" ? "1" : "0", status: "VALIDATED" });
  });
  assert.equal((await adapter.retrieve("TEST_SESSION")).captured, true);
  assert.equal(adapter.lastVerifiedValidationId, form.val_id);
  mode = "risk";
  assert.equal((await adapter.retrieve("TEST_SESSION")).captured, false);
  assert.equal(adapter.lastVerifiedValidationId, null);
  mode = "pending";
  assert.equal((await adapter.retrieve("TEST_SESSION")).captured, false);
  assert.equal(adapter.lastVerifiedValidationId, null);
});
console.log("ALL " + count + " OFFLINE SSLCOMMERZ IPN CHECKS PASSED");
