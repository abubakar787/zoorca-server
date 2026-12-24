import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import { getSslCommerzConfig } from "../config/sslcommerz-env.js";
import { SslCommerzPaymentGateway, safeSslCheckoutUrl } from "../integrations/payments/sslcommerz.provider.js";
import type { PaymentRequest } from "../integrations/payments/payment.interface.js";

// Isolated sandbox provider probe. No MongoDB, no order settlement, no
// Stripe changes, and no public network listener. Browser redirects are ignored
// as proof: poll the actual sandbox provider to verify capture.
async function openBrowser(url: string) {
  assert.equal(safeSslCheckoutUrl(url), url);
  if (process.platform === "win32") {
    try {
      await promisify(execFile)("powershell.exe", [
        "-NoProfile", "-NonInteractive", "-Command",
        "Start-Process -FilePath $env:ZOORCA_SSL_CHECKOUT_URL",
      ], { env: { ...process.env, ZOORCA_SSL_CHECKOUT_URL: url }, timeout: 15000 });
      return;
    } catch { /* private manual fallback */ }
  }
  console.log("Open the sandbox checkout privately (do not screenshot the URL): " + url);
}

async function main() {
  if (!process.argv.includes("--run-sandbox-probe")) {
    throw new Error("Pass --run-sandbox-probe to explicitly start a synthetic test transaction");
  }
  const gateway = new SslCommerzPaymentGateway(getSslCommerzConfig());
  // Bind loopback on an ephemeral port so the backend port is unaffected.
  const callback = createServer((req, res) => {
    // This is only a local browser return page; no actual IPN delivery is claimed.
    req.resume();
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
    res.end("Sandbox return received. Check the terminal for verified provider status. This is not proof of payment.");
  });
  callback.requestTimeout = 10000;
  try {
    await new Promise<void>((resolve, reject) => {
      callback.once("error", reject);
      callback.listen(0, "127.0.0.1", () => resolve());
    });
    const address = callback.address();
    assert.ok(address && typeof address !== "string");
    const base = "http://127.0.0.1:" + address.port + "/sslcommerz/result";
    const input: PaymentRequest = {
      attemptId: randomBytes(12).toString("hex"), orderId: randomBytes(12).toString("hex"),
      title: "ZOORCA synthetic SSL sandbox test", amountMinor: 150025, currency: "BDT",
      expiresAt: new Date(Date.now() + 45 * 60_000),
      successUrl: base + "?outcome=success", cancelUrl: base + "?outcome=cancel",
    };
    console.log("Sandbox only. Synthetic transaction ID: " + input.attemptId);
    const opened = await gateway.create(input);
    assert.equal(opened.captured, false);
    assert.ok(opened.checkoutUrl);
    assert.equal(opened.amountMinor, input.amountMinor);
    console.log("PASS: Actual SSLCOMMERZ sandbox hosted session created");
    console.log("Use only the official sandbox test card shown in the README; never a real card.");
    console.log("Waiting up to 7 minutes for verified sandbox capture...");
    await openBrowser(opened.checkoutUrl);
    const deadline = Date.now() + 7 * 60_000;
    let matched = false;
    let lastDiagnostic = "";
    while (Date.now() < deadline) {
      let evidence;
      try {
        evidence = await gateway.retrieve(opened.sessionId);
      } catch {
        // Only report transient failure category; no URLs, responses or secrets.
        // Retrying a read-only query is safe; never retry session creation.
      }
      if (lastDiagnostic !== gateway.lastVerificationIssue) {
        lastDiagnostic = gateway.lastVerificationIssue;
        console.log("Verification: " + lastDiagnostic);
      }
      if (evidence?.captured) {
        assert.equal(evidence.provider, "sslcommerz");
        assert.equal(evidence.sessionId, opened.sessionId);
        assert.equal(evidence.attemptId, input.attemptId);
        assert.equal(evidence.orderId, input.orderId);
        assert.equal(evidence.referenceId, input.orderId);
        assert.equal(evidence.amountMinor, input.amountMinor);
        assert.equal(evidence.currency, "BDT");
        assert.ok(evidence.gatewayPaymentId);
        console.log("PASS: Actual provider query + validation confirm exact BDT capture");
        matched = true;
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 5000));
    }
    if (!matched) throw new Error("Capture not confirmed by strict provider validation; inspect sandbox transaction without sending raw details");
    console.log("ALL 2 SSLCOMMERZ SANDBOX PROVIDER CHECKS PASSED");
    console.log("No database updates, no real money, and no IPN delivery claim.");
  } finally {
    callback.close();
    callback.closeAllConnections();
  }
}
main().catch(error => {
  // All errors from provider adapter are sanitized. Assertion errors may carry
  // identities, so never emit the full object or assertion stack.
  console.error("FAIL: SSLCOMMERZ sandbox probe (" + (error instanceof Error ? error.name : "Unknown") + ")");
  if (error instanceof Error && error.name !== "AssertionError") console.error(error.message);
  process.exitCode = 1;
});
