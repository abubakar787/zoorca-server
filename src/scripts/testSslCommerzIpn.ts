import "dotenv/config";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import { ObjectId } from "mongodb";
import { env } from "../config/env.js";
import { connectDB } from "../config/database.js";
import { getStorageConfig } from "../config/storage-env.js";
import { getSslCommerzConfig } from "../config/sslcommerz-env.js";
import { getSslIpnSettings, makeSslIpnToken, sslIpnPath } from "../config/sslcommerz-ipn.js";
import { SslCommerzPaymentGateway } from "../integrations/payments/sslcommerz.provider.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";


const base = "http://localhost:5000";
const origin = "http://localhost:3000";
const cookies = new Set<Session>();
type Json = Record<string, unknown>;

class Session {
  private readonly jar = new Map<string, string>();
  token?: string;

  constructor() { cookies.add(this); }

  async request(method: string, path: string, body?: Json | FormData, bearer = true) {
    const headers = new Headers({ Origin: origin });
    const cookieValue = [...this.jar].map(([key, value]) => `${key}=${value}`).join("; ");
    if (cookieValue) headers.set("Cookie", cookieValue);
    if (bearer && this.token) headers.set("Authorization", `Bearer ${this.token}`);
    let payload: string | FormData | undefined;
    if (body instanceof FormData) {
      payload = body;
    } else if (body) {
      headers.set("Content-Type", "application/json");
      payload = JSON.stringify(body);
    }
    const response = await fetch(base + path, {
      method, headers, body: payload, redirect: "error",
      signal: AbortSignal.timeout(60_000),
    });

    for (const raw of response.headers.getSetCookie()) {
      const first = raw.split(";", 1)[0];
      const equals = first.indexOf("=");
      if (equals < 1) continue;
      const key = first.slice(0, equals);
      const value = first.slice(equals + 1);
      if (!value || /(?:^|;)\s*max-age=0(?:;|$)/i.test(raw)) this.jar.delete(key);
      else this.jar.set(key, value);
    }

    let json: Json = {};
    try { json = await response.json() as Json; } catch { /* do not print raw body */ }
    return { status: response.status, json };
  }

  async login(email: string, password: string) {
    this.jar.clear();
    this.token = undefined;
    const login = await this.request("POST", "/api/auth/sign-in/email", { email, password }, false);
    assert.equal(login.status, 200, "Sign-in failed");
    const jwt = await this.request("GET", "/api/auth/token", undefined, false);
    assert.equal(jwt.status, 200, "JWT request failed");
    assert.ok(typeof jwt.json.token === "string" && jwt.json.token.split(".").length === 3);
    this.token = jwt.json.token;
  }

  async logout() {
    try { await this.request("POST", "/api/auth/sign-out", undefined, false); }
    catch { /* cleanup best effort */ }
    this.jar.clear();
    this.token = undefined;
  }
}

const data = (response: { json: Json }): Json => {
  assert.ok(response.json.data && typeof response.json.data === "object");
  return response.json.data as Json;
};

const check = (condition: unknown, message: string) => {
  if (!condition) throw new Error(message);
};

const runFile = promisify(execFile);
const orderPath = "/api/v1/orders";
const paymentPath = "/api/v1/payments";
const adminPath = "/api/v1/admin/transactions";
const sellerPath = "/api/v1/seller/listings";
const listingPath = "/api/v1/listings";
const categoryPath = "/api/v1/admin/categories";
const status = (r: { status: number }, expected: number) => assert.equal(r.status, expected);
const getId = (o: Json) => {
  assert.equal(typeof o.id, "string");
  return o.id as string;
};
const rows = (r: { json: Json }): Json[] => {
  assert.ok(Array.isArray(r.json.data)); return r.json.data as Json[];
};

async function openSandbox(url: string) {
  const parsed = new URL(url);
  assert.equal(parsed.protocol, "https:");
  assert.equal(parsed.hostname, "sandbox.sslcommerz.com");
  assert.equal(parsed.port, "");
  assert.equal(parsed.username, "");
  assert.equal(parsed.password, "");
  // User runs this on Windows; browser opens automatically. Never print the
  // hosted session URL unless it is needed as a fallback for manual testing.
  if (process.platform === "win32") {
    try {
      await runFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Start-Process -FilePath $env:ZOORCA_TEST_CHECKOUT_URL"], {
        env: { ...process.env, ZOORCA_TEST_CHECKOUT_URL: url }, timeout: 15_000,
      });
      return;
    } catch { /* fallback */ }
  }
  console.log("Open this SANDBOX checkout URL privately (do not share or screenshot it): " + url);
}

async function main() {
  const channel = process.argv[2];
  if (!channel || !["card", "bkash", "nagad"].includes(channel)) {
    throw new Error("Choose a sandbox channel: card, bkash, or nagad");
  }
  let stage = "development environment";
  let count = 0, failed = false, connected = false;
  const pass = (label: string) => { count++; console.log("PASS: " + label); };
  const admin = new Session(), buyer = new Session(), seller = new Session(), outsider = new Session(), anon = new Session();
  const marker = "TEST SSL IPN " + channel + " " + randomUUID().slice(0, 8);
  let categoryId: string | undefined, listingId: string | undefined, orderId: string | undefined;
  const database = () => mongoose.connection.getClient().db(env.DB_NAME);
  try {
    const config = getSslCommerzConfig();
    const ipn = getSslIpnSettings();
    assert.ok(ipn && !ipn.base, "Set local IPN secret and leave public URL unset");
    check(env.NODE_ENV === "development" && env.DB_NAME === "zoorca_dev", "Use development database only");
    const storage = getStorageConfig();
    check(storage.R2_BUCKET_NAME === "zoorca-media-dev" && storage.R2_PRIVATE_BUCKET_NAME === "zoorca-private-dev", "Use development storage");
    const a = process.env.ZOORCA_DEMO_ADMIN_PASSWORD;
    const b = process.env.ZOORCA_DEMO_BUYER_PASSWORD;
    const s = process.env.ZOORCA_DEMO_SELLER1_PASSWORD;
    const t = process.env.ZOORCA_DEMO_SELLER2_PASSWORD;
    check(a && b && s && t, "Supply demo account passwords");
    stage = "authentication";
    await admin.login("admin@example.com", a!);
    await buyer.login("buyer1@example.com", b!);
    await seller.login("seller1@example.com", s!);
    await outsider.login("seller2@example.com", t!);
    status(await admin.request("GET", "/api/v1/admin/check"), 200);
    status(await seller.request("GET", "/api/v1/seller/check"), 200);
    pass("Demo accounts and development-only configuration validated");

    stage = "synthetic fixture";
    const c = await admin.request("POST", categoryPath, { name: marker });
    status(c, 201); categoryId = getId(data(c));
    const sharp = (await import("sharp")).default;
    const png = await sharp({ create: { width: 32, height: 32, channels: 3, background: "#336666" } }).png().toBuffer();
    const form = new FormData();
    form.append("image", new Blob([new Uint8Array(png)], { type: "image/png" }), "sandbox.png");
    const uploaded = await seller.request("POST", "/api/v1/uploads/product", form);
    status(uploaded, 201);
    const created = await seller.request("POST", sellerPath, {
      title: marker, description: "Synthetic SSLCOMMERZ sandbox fixture; no shipment.",
      categoryId, condition: "new", price: 1500.25, location: "Cumilla", mediaIds: [getId(data(uploaded))],
    });
    status(created, 201); listingId = getId(data(created));
    status(await admin.request("PATCH", "/api/v1/admin/listings/" + listingId + "/moderation", {
      decision: "approved", revision: data(created).revision,
    }), 200);
    const ordered = await buyer.request("POST", orderPath, {
      listingId, requestId: randomUUID(),
      shippingAddress: { name: "Synthetic Sandbox Buyer", phone: "01700000000", addressLine: "Synthetic test address; do not deliver", district: "Cumilla" },
    });
    status(ordered, 201); orderId = getId(data(ordered));
    pass("Isolated sandbox order and reserved listing created");

    const payPath = paymentPath + "/" + orderId;
    const initiate = () => buyer.request("POST", payPath + "/initiate", { method: "sslcommerz" });
    const reconcile = () => buyer.request("POST", payPath + "/reconcile", {});
    stage = "ownership and rejected client values";
    status(await anon.request("POST", payPath + "/initiate", { method: "sslcommerz" }), 401);
    status(await outsider.request("POST", payPath + "/initiate", { method: "sslcommerz" }), 404);
    status(await seller.request("POST", payPath + "/initiate", { method: "sslcommerz" }), 404);
    status(await admin.request("POST", payPath + "/initiate", { method: "sslcommerz" }), 403);
    status(await buyer.request("POST", payPath + "/initiate", { method: "sslcommerz", amount: 1 }), 400);
    status(await buyer.request("POST", payPath + "/initiate", { method: "sslcommerz", status: "paid" }), 400);
    pass("Only ordering buyer can initiate; forged values rejected");

    stage = "concurrent initiation";
    const concurrent = await Promise.all([initiate(), initiate()]);
    const opened = concurrent.filter(r => r.status === 200 && typeof r.json.checkoutUrl === "string");
    assert.equal(opened.length, 1, "Exactly one hosted checkout must be returned");
    const first = opened[0];
    const other = concurrent.find(r => r !== first)!;
    assert.ok(other.status === 409 || (other.status === 200 && other.json.checkoutUrl === null));
    const attempt = getId(data(first));
    assert.equal(data(first).provider, "sslcommerz");
    assert.equal(data(first).amount, 1500.25);
    assert.equal(data(first).status, "pending");
    const checkoutUrl = first.json.checkoutUrl as string;
    assert.equal(new URL(checkoutUrl).origin, "https://sandbox.sslcommerz.com");
    await connectDB(); connected = true;
    assert.equal(await database().collection("payments").countDocuments({ orderId: new ObjectId(orderId) }), 1);
    const initial = await database().collection("payments").findOne({ _id: new ObjectId(attempt) });
    const sessionId = initial?.gatewayCheckoutId;
    assert.ok(typeof sessionId === "string" && sessionId.length > 0);
    pass("Concurrent initiation returns one session and one stored attempt");

    stage = "duplicate and cross-provider fences";
    const replay = await initiate(); status(replay, 200);
    assert.equal(getId(data(replay)), attempt);
    assert.equal(replay.json.checkoutUrl, null);
    // Both sandbox providers should remain configured for this regression test.
    status(await buyer.request("POST", payPath + "/initiate", { method: "stripe" }), 409);
    assert.equal(await database().collection("payments").countDocuments({ orderId: new ObjectId(orderId) }), 1);
    pass("Same provider cannot create another SSL session; Stripe switch blocked");

    stage = "reservation and fake return";
    status(await buyer.request("PATCH", orderPath + "/" + orderId + "/cancel", {}), 409);
    status(await seller.request("DELETE", sellerPath + "/" + listingId), 409);
    status(await buyer.request("POST", payPath + "/cancel", {}), 409);
    status(await admin.request("POST", adminPath + "/" + orderId + "/expire", {}), 409);
    const browserReturn = await fetch(base + paymentPath + "/sslcommerz/result?outcome=success&orderId=" + orderId, {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ status: "VALID", amount: "1500.25", tran_id: attempt }),
      signal: AbortSignal.timeout(15000),
    });
    assert.equal(browserReturn.status, 200);
    assert.equal(data(await buyer.request("GET", orderPath + "/" + orderId)).paymentStatus, "pending");
    status(await anon.request("GET", listingPath + "/" + listingId), 404);
    pass("Unpaid cancellation/expiry blocked; forged return cannot mark paid");

    stage = "IPN callback guard";
    const token = makeSslIpnToken(ipn.secret, attempt);
    const sendIpn = (fields: Record<string, string>, tokenOverride = token) => fetch(
      base + sslIpnPath + "/" + attempt + "/" + tokenOverride,
      { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(fields), signal: AbortSignal.timeout(60000) }
    );
    const fake = { status: "VALID", tran_id: attempt, value_a: attempt, value_b: orderId,
      val_id: "FAKE_VALIDATION", bank_tran_id: "FAKE_BANK", amount: "1500.25",
      currency: "BDT", store_id: config.storeId };
    status(await sendIpn(fake, "0".repeat(64)), 401);
    status(await sendIpn({ ...fake, amount: "0.01" }), 400);
    status(await sendIpn(fake), 503); // actual provider is still unpaid
    status(await sendIpn({ ...fake, status: "CANCELLED" }), 200);
    assert.equal(data(await buyer.request("GET", orderPath + "/" + orderId)).paymentStatus, "pending");
    assert.equal(await database().collection("providerEvents").countDocuments({ paymentId: new ObjectId(attempt) }), 0);
    pass("Forged token, amount, unpaid callback and cancel notice cannot settle or release");

    stage = "actual sandbox capture and local IPN simulation";
    console.log("Complete only a TEST payment in the browser. Choose " + channel.toUpperCase() + " (confirm actual channel in dashboard).");
    console.log("Waiting for genuine provider capture; then the test will POST a local simulated IPN. No direct provider delivery is claimed.");
    await openSandbox(checkoutUrl);
    const deadline = Date.now() + 7 * 60_000;
    const gateway = new SslCommerzPaymentGateway(config);
    let valId: string | null = null, bankId: string | null = null;
    while (Date.now() < deadline) {
      try {
        const evidence = await gateway.retrieve(sessionId);
        if (evidence.captured && gateway.lastVerifiedValidationId && evidence.gatewayPaymentId) {
          assert.equal(evidence.attemptId, attempt);
          assert.equal(evidence.orderId, orderId);
          assert.equal(evidence.amountMinor, 150025);
          valId = gateway.lastVerifiedValidationId; bankId = evidence.gatewayPaymentId;
          break;
        }
      } catch (error) {
        if (error instanceof assert.AssertionError) throw error;
      }
      await new Promise(resolve => setTimeout(resolve, 5000));
    }
    assert.ok(valId && bankId, "Provider capture not confirmed");
    const genuine = { ...fake, val_id: valId, bank_tran_id: bankId };
    // Capture exists at provider, but browser redirect and the test's read-only
    // probe must still not have settled the local order.
    assert.equal(data(await buyer.request("GET", orderPath + "/" + orderId)).paymentStatus, "pending");
    status(await sendIpn({ ...genuine, val_id: valId === "FAKE_VALIDATION" ? "OTHER_FAKE" : "FAKE_VALIDATION" }), 400);
    status(await sendIpn({ ...genuine, amount: "1500.24" }), 400);
    assert.equal(data(await buyer.request("GET", orderPath + "/" + orderId)).paymentStatus, "pending");
    pass("Provider-paid transaction remains pending after forged notification");
    status(await sendIpn(genuine), 200);
    status(await sendIpn(genuine), 200);
    assert.equal(
  await database()
    .collection<{
      _id: string;
      paymentId: ObjectId;
      eventType: string;
    }>("providerEvents")
    .countDocuments({
      _id: "sslcommerz:" + valId,
      paymentId: new ObjectId(attempt),
      eventType: "sslcommerz.capture",
    }),
  1
);
    const confirmed = data(await buyer.request("GET", orderPath + "/" + orderId));
    assert.equal(confirmed.status, "confirmed");
    assert.equal(confirmed.paymentStatus, "paid"); assert.equal(confirmed.amount, 1500.25);
    pass("Local IPN handler independently verifies genuine capture and confirms order paid");

    stage = "atomic settlement and replay";
    const payment = await database().collection("payments").findOne({ _id: new ObjectId(attempt) });
    assert.equal(payment?.provider, "sslcommerz"); assert.equal(payment?.paidEver, true);
    assert.equal(payment?.status, "paid"); assert.equal(payment?.amountMinor, 150025);
    assert.ok(payment?.gatewayPaymentId);
    const listing = await database().collection("listings").findOne({ _id: new ObjectId(listingId) });
    assert.equal(listing?.status, "sold"); assert.equal(listing?.reservedOrderId, null);
    const repeats = await Promise.all([reconcile(), reconcile()]);
    for (const r of repeats) { status(r, 200); assert.equal(data(r).status, "paid"); }
    assert.equal(await database().collection("payments").countDocuments({ orderId: new ObjectId(orderId), paidEver: true }), 1);
    assert.equal(await database().collection("auditEvents").countDocuments({ action: "payment.settled", "resource.id": attempt }), 1);
    assert.equal(await database().collection("notifications").countDocuments({ resourceType: "order", resourceId: orderId, type: { $in: ["payment_success", "paid_order_received"] } }), 2);
    pass("Atomic sold/paid state, single settlement audit and notifications verified");

    stage = "receipt and fulfillment";
    status(await outsider.request("PATCH", "/api/v1/seller/sales/" + orderId + "/ship", {}), 404);
    status(await buyer.request("GET", orderPath + "/" + orderId + "/receipt"), 200);
    status(await buyer.request("PATCH", orderPath + "/" + orderId + "/deliver", {}), 409);
    const shipped = await seller.request("PATCH", "/api/v1/seller/sales/" + orderId + "/ship", {});
    status(shipped, 200); assert.equal(data(shipped).status, "shipped");
    const delivered = await buyer.request("PATCH", orderPath + "/" + orderId + "/deliver", {});
    status(delivered, 200); assert.equal(data(delivered).status, "delivered");
    pass("Paid receipt and authorized synthetic fulfillment verified");

    stage = "scoped histories";
    const filter = "?q=" + encodeURIComponent(marker) + "&status=paid";
    assert.equal(rows(await buyer.request("GET", paymentPath + "/me" + filter)).length, 1);
    assert.equal(rows(await outsider.request("GET", paymentPath + "/me" + filter)).length, 0);
    assert.equal(rows(await seller.request("GET", paymentPath + "/sales" + filter)).length, 1);
    assert.equal(rows(await admin.request("GET", adminPath + filter)).length, 1);
    status(await buyer.request("GET", adminPath), 403);
    pass("Buyer, seller and admin transaction histories scoped correctly");
  } catch (error) {
    failed = true;
    console.error("FAIL: " + stage + " (" + (error instanceof Error ? error.name : "UnknownError") + ")");
    if (error && typeof error === "object" && "actual" in error && "expected" in error) {
      const e = error as { actual: unknown; expected: unknown };
      if (typeof e.actual === "number" && typeof e.expected === "number") console.error("HTTP/value actual: " + e.actual + "; expected: " + e.expected);
    }
  } finally {
    // Preserve all records for investigation. Never force-release SSL reservations.
    if (failed && orderId) console.log("Sandbox order retained for reconciliation: " + orderId);
    if (failed && listingId) console.log("Sandbox listing retained: " + listingId);
    for (const session of cookies) await session.logout();
    if (connected) await mongoose.disconnect();
  }
  console.log("Sandbox fixture: " + marker + ". Synthetic records retained; no real money; local simulated IPN only; no direct provider delivery claimed.");
  if (failed || count !== 12) process.exitCode = 1;
  else console.log("ALL 12 SSLCOMMERZ LOCAL IPN INTEGRATION CHECKS PASSED");
}
main().catch(() => { console.error("SSLCOMMERZ IPN test did not start; check the channel argument"); process.exitCode = 1; });
