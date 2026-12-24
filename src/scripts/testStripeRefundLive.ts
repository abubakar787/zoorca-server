import "dotenv/config";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import { ObjectId } from "mongodb";
import { env } from "../config/env.js";
import { connectDB } from "../config/database.js";
import { getStorageConfig } from "../config/storage-env.js";
import { getPaymentConfig } from "../config/payment-env.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHmac } from "node:crypto";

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
  assert.equal(parsed.hostname, "checkout.stripe.com");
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
  let stage = "development environment";
  let count = 0;
  let failed = false;
  let connected = false;
  const pass = (label: string) => { count++; console.log("PASS: " + label); };
  const admin = new Session();
  const buyer = new Session();
  const seller = new Session();
  const outsider = new Session();
  const anon = new Session();
  const marker = "TEST Stripe Refund " + randomUUID().slice(0, 8);
  let categoryId: string | undefined;
  const fixtureListings: string[] = [];
  const fixtureOrders = new Set<string>();
  const database = () => mongoose.connection.getClient().db(env.DB_NAME);
  try {
    const config = getPaymentConfig();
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
    await new Promise(resolve => setTimeout(resolve, 12_000));

await outsider.login("seller2@example.com", t!);
    await outsider.login("seller2@example.com", t!);
    status(await admin.request("GET", "/api/v1/admin/check"), 200);
    status(await seller.request("GET", "/api/v1/seller/check"), 200);
    pass("Demo accounts authenticated and sandbox environment validated");

    stage = "raw webhook signature";
    const payload = JSON.stringify({
      id: "evt_zoorca_test_" + randomUUID(), object: "event", livemode: false,
      type: "zoorca.raw_body_test", data: { object: {} },
    });
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = "t=" + timestamp + ",v1=" + createHmac("sha256", config.STRIPE_WEBHOOK_SECRET)
      .update(timestamp + "." + payload).digest("hex");
    const send = (body: string, sig?: string) => fetch(base + paymentPath + "/webhooks/stripe", {
      method: "POST", headers: { "Content-Type": "application/json", ...(sig ? { "stripe-signature": sig } : {}) },
      body, signal: AbortSignal.timeout(20_000),
    });
    assert.equal((await send(payload)).status, 400);
    assert.equal((await send(payload + " ", signature)).status, 400);
    // Synthetic signed but unsupported event tests raw middleware only; it is
    // ignored and cannot touch a payment or order.
    assert.equal((await send(payload, signature)).status, 200);
    pass("Unsigned/tampered webhook denied; valid signed irrelevant event ignored");

    stage = "test product and order fixtures";
    const c = await admin.request("POST", categoryPath, { name: marker });
    status(c, 201);
    categoryId = getId(data(c));
    const sharp = (await import("sharp")).default;
    const png = await sharp({ create: { width: 32, height: 32, channels: 3, background: "#555a91" } }).png().toBuffer();
    const form = new FormData();
    form.append("image", new Blob([new Uint8Array(png)], { type: "image/png" }), "sandbox.png");
    const uploaded = await seller.request("POST", "/api/v1/uploads/product", form);
    status(uploaded, 201);
    const mediaId = getId(data(uploaded));
    const makeProduct = async (suffix: string) => {
      const created = await seller.request("POST", sellerPath, {
        title: marker + " " + suffix, description: "Synthetic Stripe sandbox fixture; no shipment.",
        categoryId, condition: "new", price: 1500.25, location: "Cumilla", mediaIds: [mediaId],
      });
      status(created, 201);
      const id = getId(data(created)); fixtureListings.push(id);
      status(await admin.request("PATCH", "/api/v1/admin/listings/" + id + "/moderation", {
        decision: "approved", revision: data(created).revision,
      }), 200);
      return id;
    };
    const makeOrder = async (listingId: string) => {
      const r = await buyer.request("POST", orderPath, {
        listingId, requestId: randomUUID(),
        shippingAddress: { name: "Synthetic Sandbox Buyer", phone: "01700000000", addressLine: "Synthetic test address; do not deliver", district: "Cumilla" },
      });
      status(r, 201);
      const id = getId(data(r)); fixtureOrders.add(id);
      return id;
    };
    const itemA = await makeProduct("expiry");
    const itemB = await makeProduct("capture");
    const orderA = await makeOrder(itemA);
    pass("Isolated sandbox products and checkout reservation created");

    const initiate = (id: string) => buyer.request("POST", paymentPath + "/" + id + "/initiate", { method: "stripe" });
    stage = "payment ownership and input";
    status(await anon.request("POST", paymentPath + "/" + orderA + "/initiate", { method: "stripe" }), 401);
    status(await outsider.request("POST", paymentPath + "/" + orderA + "/initiate", { method: "stripe" }), 404);
    status(await seller.request("POST", paymentPath + "/" + orderA + "/initiate", { method: "stripe" }), 404);
    status(await admin.request("POST", paymentPath + "/" + orderA + "/initiate", { method: "stripe" }), 403);
    status(await buyer.request("POST", paymentPath + "/" + orderA + "/initiate", { method: "stripe", amount: 1 }), 400);
    status(await buyer.request("POST", paymentPath + "/" + orderA + "/initiate", { method: "stripe", status: "paid" }), 400);
    pass("Only ordering buyer may initiate; forged amount and status refused");

    stage = "real Stripe sandbox checkout";
    const first = await initiate(orderA);
    status(first, 200);
    const attemptA = getId(data(first));
    assert.equal(data(first).amount, 1500.25);
    assert.equal(data(first).status, "pending");
    assert.ok(typeof first.json.checkoutUrl === "string" && new URL(first.json.checkoutUrl).hostname === "checkout.stripe.com");
    const replay = await initiate(orderA);
    status(replay, 200);
    assert.equal(getId(data(replay)), attemptA);
    assert.equal(replay.json.checkoutUrl, first.json.checkoutUrl);
    pass("Real Stripe sandbox session opened using exact stored amount; replay reuses attempt");

    stage = "payment reservation fence";
    status(await buyer.request("PATCH", orderPath + "/" + orderA + "/cancel", {}), 409);
    status(await seller.request("DELETE", sellerPath + "/" + itemA), 409);
    status(await anon.request("GET", listingPath + "/" + itemA), 404);
    status(await anon.request("GET", paymentPath + "/result?outcome=success&orderId=" + orderA), 200);
    assert.equal(data(await buyer.request("GET", orderPath + "/" + orderA)).paymentStatus, "pending");
    pass("Active payment blocks normal cancellation/archive; success redirect cannot mark paid");

    stage = "provider-verified expiry";
    const expired = await buyer.request("POST", paymentPath + "/" + orderA + "/cancel", {});
    status(expired, 200);
    assert.equal(data(expired).status, "expired");
    const afterExpiry = data(await buyer.request("GET", orderPath + "/" + orderA));
    assert.equal(afterExpiry.status, "cancelled");
    assert.equal(afterExpiry.paymentStatus, "failed");
    status(await anon.request("GET", listingPath + "/" + itemA), 200);
    status(await buyer.request("POST", paymentPath + "/" + orderA + "/cancel", {}), 200);
    pass("Stripe verifies unpaid expiry before releasing item; repeat expiry is safe");

    stage = "second sandbox checkout";
    const orderB = await makeOrder(itemB);
    const second = await initiate(orderB);
    status(second, 200);
    const attemptB = getId(data(second));
    assert.equal(data(second).status, "pending");
    assert.equal(typeof second.json.checkoutUrl, "string");
    pass("Second isolated sandbox session prepared for real test capture");

    stage = "real sandbox user payment and forwarded webhook";
    console.log("Complete only the TEST payment in the browser: 4242 4242 4242 4242, future date, any 3-digit CVC. NEVER use a real card.");
    console.log("Waiting up to 7 minutes for Stripe CLI webhook...");
    await openSandbox(second.json.checkoutUrl as string);
    const deadline = Date.now() + 7 * 60_000;
    let paidOrder: Json | undefined;
    while (Date.now() < deadline) {
      const r = await buyer.request("GET", orderPath + "/" + orderB);
      status(r, 200);
      if (data(r).paymentStatus === "paid") { paidOrder = data(r); break; }
      await new Promise(resolve => setTimeout(resolve, 3000));
    }
    assert.ok(paidOrder, "Payment webhook not confirmed; check Stripe CLI forwarding and secret");
    assert.equal(paidOrder.status, "confirmed");
    assert.equal(paidOrder.amount, 1500.25);
    pass("Actual sandbox capture verified via webhook; order confirmed");

    stage = "provider event, payment and sold listing consistency";
    await connectDB();
    connected = true;
    const p = await database().collection("payments").findOne({ _id: new ObjectId(attemptB) });
    assert.equal(p?.status, "paid");
    assert.equal(p?.paidEver, true);
    assert.equal(p?.amountMinor, 150025);
    assert.ok(await database().collection("providerEvents").findOne({ paymentId: new ObjectId(attemptB), eventType: "checkout.session.completed" }));
    const listing = await database().collection("listings").findOne({ _id: new ObjectId(itemB) });
    assert.equal(listing?.status, "sold");
    assert.equal(listing?.reservedOrderId, null);
    status(await anon.request("GET", listingPath + "/" + itemB), 404);
    // GET result never changes payment; evidence re-read is idempotent.
    const r = await buyer.request("POST", paymentPath + "/" + orderB + "/reconcile", {});
    status(r, 200);
    assert.equal(data(r).status, "paid");
    assert.equal(await database().collection("payments").countDocuments({ orderId: new ObjectId(orderB), paidEver: true }), 1);
    assert.equal(await database().collection("auditEvents").countDocuments({ action: "payment.settled", "resource.id": attemptB }), 1);
    assert.equal(await database().collection("notifications").countDocuments({
      resourceType: "order", resourceId: orderB, type: { $in: ["payment_success", "paid_order_received"] },
    }), 2);
    pass("Atomic sold/paid state, actual provider event and duplicate settlement protection verified");

    stage = "admin-only full Stripe sandbox refund";
    const refundPath = adminPath + "/" + orderB + "/refund";
    status(await buyer.request("GET", orderPath + "/" + orderB + "/receipt"), 200);
    status(await anon.request("POST", refundPath, {}), 401);
    status(await buyer.request("POST", refundPath, {}), 403);
    status(await seller.request("POST", refundPath, {}), 403);
    status(await admin.request("POST", refundPath, { amount: 1 }), 400);
    console.log("Refunding only the newly created, verified Stripe TEST payment.");
    let refunded = await admin.request("POST", refundPath, {});
    assert.ok([200, 202].includes(refunded.status), "Sandbox refund response unexpected");
    // After the first request, all repeated requests are reconciliation-only.
    // If Stripe is still processing, give it a bounded time to finish.
    for (let i = 0; i < 5 && refunded.status === 202; i++) {
      await new Promise(resolve => setTimeout(resolve, 5000));
      refunded = await admin.request("POST", refundPath, {});
    }
    if (refunded.status === 202) {
      console.error("Refund not yet verified. Synthetic order ID for admin reconciliation: " + orderB);
    }
    status(refunded, 200);
    assert.equal(data(refunded).refundStatus, "succeeded");
    assert.equal(data(refunded).amount, 1500.25);
    const afterRefund = data(await buyer.request("GET", orderPath + "/" + orderB));
    assert.equal(afterRefund.status, "refunded");
    assert.equal(afterRefund.paymentStatus, "refunded");
    assert.equal(afterRefund.refundPending, false);
    status(await seller.request("PATCH", "/api/v1/seller/sales/" + orderB + "/ship", {}), 409);
    status(await buyer.request("GET", orderPath + "/" + orderB + "/receipt"), 409);
    const repeated = await admin.request("POST", refundPath, {});
    status(repeated, 200);
    assert.equal(data(repeated).refundStatus, "succeeded");
    const persisted = await database().collection("payments").findOne({ _id: new ObjectId(attemptB) });
    assert.equal(persisted?.status, "refunded");
    assert.equal(persisted?.paidEver, true);
    assert.equal(persisted?.refund?.status, "succeeded");
    assert.equal(await database().collection("auditEvents").countDocuments({
      action: "payment.refund_requested", "resource.id": attemptB,
    }), 1);
    assert.equal(await database().collection("auditEvents").countDocuments({
      action: "payment.refund_succeeded", "resource.id": attemptB,
    }), 1);
    // Independent Stripe test-key read; no second refund creation.
    const Stripe = (await import("stripe")).default;
    const stripe = new Stripe(config.STRIPE_SECRET_KEY, { timeout: 15000, maxNetworkRetries: 1 });
    assert.ok(typeof persisted?.gatewayPaymentId === "string");
    const actual = await stripe.refunds.list({ payment_intent: persisted.gatewayPaymentId, limit: 100 });
    const matching = actual.data.filter(r => r.metadata?.zoorcaAttemptId === attemptB &&
      r.metadata?.zoorcaOrderId === orderB);
    assert.equal(actual.has_more, false);
    assert.equal(matching.length, 1);
    assert.equal(matching[0].status, "succeeded");
    assert.equal(matching[0].amount, 150025);
    assert.equal(matching[0].currency, "bdt");
    pass("Admin-only full verified Stripe sandbox refund, shipping fence and exactly one provider refund");

    stage = "payment histories";
    const filter = "?q=" + encodeURIComponent(marker) + "&status=refunded&refundStatus=succeeded";
    assert.equal(rows(await buyer.request("GET", paymentPath + "/me" + filter)).length, 1);
    assert.equal(rows(await outsider.request("GET", paymentPath + "/me" + filter)).length, 0);
    assert.equal(rows(await seller.request("GET", paymentPath + "/sales" + filter)).length, 1);
    assert.equal(rows(await admin.request("GET", adminPath + filter)).length, 1);
    status(await buyer.request("GET", adminPath), 403);
    pass("Buyer, seller and admin payment histories scoped correctly");
  } catch (error) {
    failed = true;
    console.error("FAIL: " + stage + " (" + (error instanceof Error ? error.name : "UnknownError") + ")");
    if (error && typeof error === "object" && "actual" in error && "expected" in error) {
      const e = error as { actual: unknown; expected: unknown };
      if (typeof e.actual === "number" && typeof e.expected === "number") console.error("HTTP/value actual: " + e.actual + "; expected: " + e.expected);
    }
  } finally {
    // Do NOT force release a claim or fake a failed payment. Try the provider
    // cancellation endpoint only for exact synthetic orders still pending.
    for (const id of fixtureOrders) {
      try {
        const r = await buyer.request("GET", orderPath + "/" + id);
        if (r.status === 200 && data(r).status === "pending") {
          const normal = await buyer.request("PATCH", orderPath + "/" + id + "/cancel", {});
          if (normal.status !== 200) {
            const result = await buyer.request("POST", paymentPath + "/" + id + "/cancel", {});
            if (result.status !== 200 || data(result).status !== "expired") {
              failed = true; console.error("Sandbox order needs provider reconciliation: " + id);
            }
          }
        }
      } catch { failed = true; console.error("Sandbox order cleanup needs review: " + id); }
    }
    for (const id of fixtureListings) {
      try {
        const result = await seller.request("DELETE", sellerPath + "/" + id);
        if (result.status !== 200) { failed = true; console.error("Sandbox listing archive needs review: " + id); }
      } catch { failed = true; console.error("Sandbox listing archive needs review: " + id); }
    }
    if (categoryId) {
      try {
        const result = await admin.request("PATCH", categoryPath + "/" + categoryId, { isActive: false });
        if (result.status !== 200) { failed = true; console.error("Sandbox category cleanup needs review: " + categoryId); }
      } catch { failed = true; console.error("Sandbox category cleanup needs review: " + categoryId); }
    }
    for (const session of cookies) await session.logout();
    if (connected) await mongoose.disconnect();
  }
  console.log("Sandbox fixture: " + marker + ". Synthetic records and test payment history retained; no real money.");
  if (failed || count !== 12) process.exitCode = 1;
  else console.log("ALL 12 STRIPE SANDBOX REFUND CHECKS PASSED");
}
void main();
