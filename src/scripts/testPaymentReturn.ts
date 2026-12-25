import assert from "node:assert/strict";
import { test } from "node:test";
import { paymentReturnTarget, wantsPaymentReturnHtml } from "../modules/payments/payment-return.js";
const id = "ab".repeat(12);
test("browser return points only to the configured client and canonical order ID", () => {
  assert.equal(paymentReturnTarget("http://localhost:3000", id.toUpperCase()), "http://localhost:3000/payment/" + id + "/result");
  assert.equal(paymentReturnTarget("https://shop.example.test/", id), "https://shop.example.test/payment/" + id + "/result");
});
test("malformed/missing or duplicated order IDs are only navigation hints", () => {
  for (const x of [undefined, ["abc", id], "//evil.test", "abc?outcome=paid", "https://evil.test", null])
    assert.equal(paymentReturnTarget("https://shop.example.test", x), "https://shop.example.test/orders");
});
test("reject unsafe configured origins", () => {
  for (const x of ["javascript:alert(1)", "http://remote.test", "https://user:pass@shop.test", "https://shop.test/redirect", "https://shop.test/?q=1", "https://shop.test/#hash"])
    assert.equal(paymentReturnTarget(x, id), null);
});
test("legacy machine clients retain JSON; HTML clients get return redirect", () => {
  assert.equal(wantsPaymentReturnHtml("text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"), true);
  assert.equal(wantsPaymentReturnHtml("*/*"), false);
  assert.equal(wantsPaymentReturnHtml("application/json"), false);
  assert.equal(wantsPaymentReturnHtml("text/html;q=0,application/json"), false);
});
