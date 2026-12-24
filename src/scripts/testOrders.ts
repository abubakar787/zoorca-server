import "dotenv/config";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import { ObjectId } from "mongodb";
import { env } from "../config/env.js";
import { connectDB } from "../config/database.js";
import { getStorageConfig } from "../config/storage-env.js";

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

const orderPath = "/api/v1/orders";
const salePath = "/api/v1/seller/sales";
const adminOrderPath = "/api/v1/admin/orders";
const publicPath = "/api/v1/listings";
const sellerListingPath = "/api/v1/seller/listings";
const adminListingPath = "/api/v1/admin/listings";
const adminCategoryPath = "/api/v1/admin/categories";
const arr = (response: { json: Json }): Json[] => {
  assert.ok(Array.isArray(response.json.data));
  return response.json.data as Json[];
};
const status = (response: { status: number }, expected: number) => assert.equal(response.status, expected);
const getId = (obj: Json): string => {
  assert.equal(typeof obj.id, "string");
  return obj.id as string;
};

async function main() {
  let stage = "environment";
  let count = 0;
  let failed = false;
  let connected = false;
  const pass = (label: string) => { count++; console.log("PASS: " + label); };
  const anon = new Session();
  const admin = new Session();
  const buyer = new Session();
  const owner = new Session();
  const other = new Session();
  const marker = "TEST Order " + randomUUID().slice(0, 8);
  let categoryId: string | undefined;
  let listingId: string | undefined;
  const pendingTests = new Map<string, Session>();
  let tempClaim: { orderId: ObjectId; id: ObjectId } | undefined;
  const database = () => mongoose.connection.getClient().db(env.DB_NAME);

  const shortenExpiry = async (order: Json) => {
    // Development fixture only. No changes to real orders, never set payment paid.
    assert.ok(connected && listingId);
    const _id = new ObjectId(getId(order));
    const listingObjectId = new ObjectId(listingId);
    const expiry = new Date(Date.now() - 60_000);
    await mongoose.connection.getClient().withSession(session => session.withTransaction(async () => {
      const updatedOrder = await database().collection("orders").updateOne(
        { _id, listingId: listingObjectId, status: "pending", "listingSnapshot.title": marker,
          paymentStatus: "pending", paymentId: null, paidAt: null },
        { $set: { reservationExpiry: expiry } }, { session });
      assert.equal(updatedOrder.matchedCount, 1);
      const updatedListing = await database().collection("listings").updateOne(
        { _id: listingObjectId, title: marker, reservedOrderId: _id },
        { $set: { reservationExpiry: expiry } }, { session });
      assert.equal(updatedListing.matchedCount, 1);
    }));
  };
  try {
    check(env.NODE_ENV === "development" && env.DB_NAME === "zoorca_dev", "Use only local development DB");
    const storage = getStorageConfig();
    check(storage.R2_BUCKET_NAME === "zoorca-media-dev" && storage.R2_PRIVATE_BUCKET_NAME === "zoorca-private-dev",
      "Use development R2 buckets");
    const a = process.env.ZOORCA_DEMO_ADMIN_PASSWORD;
    const b = process.env.ZOORCA_DEMO_BUYER_PASSWORD;
    const s = process.env.ZOORCA_DEMO_SELLER1_PASSWORD;
    const t = process.env.ZOORCA_DEMO_SELLER2_PASSWORD;
    check(a && b && s && t, "Supply demo account passwords");

    stage = "login";
    await admin.login("admin@example.com", a!);
    await buyer.login("buyer1@example.com", b!);
    await owner.login("seller1@example.com", s!);
    await other.login("seller2@example.com", t!);
    status(await admin.request("GET", "/api/v1/admin/check"), 200);
    status(await owner.request("GET", "/api/v1/seller/check"), 200);
    status(await other.request("GET", "/api/v1/seller/check"), 200);
    status(await buyer.request("GET", "/api/v1/seller/check"), 403);
    pass("Admin, buyer and two approved sellers authenticated");

    stage = "isolated product fixture";
    const category = await admin.request("POST", adminCategoryPath, { name: marker });
    status(category, 201);
    categoryId = getId(data(category));
    const sharp = (await import("sharp")).default;
    const png = await sharp({ create: { width: 32, height: 32, channels: 3, background: "#557c69" } }).png().toBuffer();
    const form = new FormData();
    form.append("image", new Blob([new Uint8Array(png)], { type: "image/png" }), "test.png");
    const uploaded = await owner.request("POST", "/api/v1/uploads/product", form);
    status(uploaded, 201);
    const created = await owner.request("POST", sellerListingPath, {
      title: marker, description: "Synthetic order test item, no real product or personal data.",
      categoryId, condition: "new", price: 1234.56, location: "Cumilla", mediaIds: [getId(data(uploaded))],
    });
    status(created, 201);
    listingId = getId(data(created));
    const approved = await admin.request("PATCH", adminListingPath + "/" + listingId + "/moderation", {
      decision: "approved", revision: data(created).revision,
    });
    status(approved, 200);
    status(await anon.request("GET", publicPath + "/" + listingId), 200);
    pass("Isolated approved listing and synthetic R2 image created");

    const shipping = {
      name: "Synthetic Test Buyer", phone: "01700000000",
      addressLine: "Synthetic test address, no delivery", district: "Cumilla",
    };
    const input = { listingId, shippingAddress: shipping, requestId: randomUUID() };
    const input2 = { ...input, requestId: randomUUID() };

    stage = "authorization and input";
    status(await anon.request("POST", orderPath, input), 401);
    status(await admin.request("POST", orderPath, input), 403);
    status(await owner.request("POST", orderPath, input), 403);
    status(await buyer.request("POST", orderPath, { ...input, amount: 1 }), 400);
    status(await buyer.request("POST", orderPath, { ...input, paymentStatus: "paid" }), 400);
    status(await buyer.request("POST", orderPath, { ...input, shippingAddress: { ...shipping, phone: "123" } }), 400);
    pass("Guest/admin checkout, self-purchase, price/status injection and invalid address rejected");

    stage = "inactive category checkout gate";
    status(await admin.request("PATCH", adminCategoryPath + "/" + categoryId, { isActive: false }), 200);
    status(await buyer.request("POST", orderPath, input), 409);
    status(await admin.request("PATCH", adminCategoryPath + "/" + categoryId, { isActive: true }), 200);
    pass("Inactive category prevents checkout even for a previously approved listing");

    stage = "atomic concurrent checkout";
    const [r1, r2] = await Promise.all([
      buyer.request("POST", orderPath, input),
      other.request("POST", orderPath, input2),
    ]);
    // Preserve all fixture IDs for cleanup even if the concurrency assertion fails.
    if (r1.status === 201) pendingTests.set(getId(data(r1)), buyer);
    if (r2.status === 201) pendingTests.set(getId(data(r2)), other);
    assert.deepEqual([r1.status, r2.status].sort(), [201, 409]);
    const won = r1.status === 201 ? buyer : other;
    const lost = r1.status === 201 ? other : buyer;
    const winningInput = r1.status === 201 ? input : input2;
    const order = data(r1.status === 201 ? r1 : r2);
    const firstId = getId(order);
    assert.equal(order.status, "pending");
    assert.equal(order.paymentStatus, "pending");
    assert.equal(order.amount, 1234.56);
    assert.equal(order.currency, "BDT");
    assert.equal((order.listingSnapshot as Json).price, 1234.56);
    pass("Concurrent checkout produces exactly one reservation at authoritative BDT price");

    stage = "public visibility and product lock";
    status(await anon.request("GET", publicPath + "/" + listingId), 404);
    assert.equal(arr(await anon.request("GET", publicPath + "?q=" + encodeURIComponent(marker))).length, 0);
    status(await owner.request("PATCH", sellerListingPath + "/" + listingId, { price: 1 }), 409);
    status(await owner.request("DELETE", sellerListingPath + "/" + listingId), 409);
    pass("Reserved item hidden publicly; seller edit/archive refused");

    stage = "checkout replay";
    const retry = await won.request("POST", orderPath, winningInput);
    status(retry, 200);
    assert.equal(getId(data(retry)), firstId);
    assert.equal(retry.json.created, false);
    status(await won.request("POST", orderPath, {
      ...winningInput, shippingAddress: { ...shipping, addressLine: "Different synthetic address" },
    }), 409);
    pass("Same checkout request replays safely; changed request payload refused");

    stage = "order access";
    status(await anon.request("GET", orderPath + "/" + firstId), 401);
    status(await lost.request("GET", orderPath + "/" + firstId), 404);
    const own = await won.request("GET", orderPath + "/" + firstId);
    status(own, 200);
    assert.equal((data(own).shippingAddress as Json).name, shipping.name);
    const sellerDetail = await owner.request("GET", orderPath + "/" + firstId);
    status(sellerDetail, 200);
    assert.equal("shippingAddress" in data(sellerDetail), false);
    assert.equal("buyerId" in data(sellerDetail), false);
    status(await admin.request("GET", adminOrderPath + "/" + firstId), 200);
    pass("Buyer and admin access allowed; outsider denied; seller sees no unpaid shipping PII");

    stage = "order list scopes and pagination";
    const filter = "?q=" + encodeURIComponent(marker) + "&status=pending&limit=1";
    assert.equal(arr(await won.request("GET", orderPath + "/me" + filter)).length, 1);
    assert.equal(arr(await lost.request("GET", orderPath + "/me" + filter)).length, 0);
    const sales = await owner.request("GET", salePath + filter);
    status(sales, 200);
    assert.equal(arr(sales).length, 1);
    assert.equal("shippingAddress" in arr(sales)[0], false);
    status(await buyer.request("GET", salePath), 403);
    assert.equal(arr(await admin.request("GET", adminOrderPath + filter)).length, 1);
    assert.equal(arr(await admin.request("GET", adminOrderPath + filter + "&page=2")).length, 0);
    status(await buyer.request("GET", adminOrderPath), 403);
    pass("Buyer purchases, seller sales and admin order filters respect role and paging");

    stage = "unpaid transition guards";
    status(await won.request("PATCH", orderPath + "/" + firstId + "/deliver", {}), 409);
    status(await owner.request("PATCH", salePath + "/" + firstId + "/ship", {}), 409);
    status(await buyer.request("PATCH", salePath + "/" + firstId + "/ship", {}), 403);
    status(await won.request("GET", orderPath + "/" + firstId + "/receipt"), 409);
    status(await admin.request("PATCH", adminOrderPath + "/" + firstId + "/expire", {}), 409);
    status(await lost.request("PATCH", orderPath + "/" + firstId + "/cancel", {}), 404);
    status(await owner.request("PATCH", orderPath + "/" + firstId + "/cancel", {}), 404);
    pass("Unpaid orders cannot ship, deliver, issue receipt or expire early; cancellation is buyer-only");

    stage = "safe cancel and replay";
    const cancelled = await won.request("PATCH", orderPath + "/" + firstId + "/cancel", {});
    status(cancelled, 200);
    assert.equal(data(cancelled).status, "cancelled");
    status(await won.request("PATCH", orderPath + "/" + firstId + "/cancel", {}), 200);
    pendingTests.delete(firstId);
    status(await anon.request("GET", publicPath + "/" + listingId), 200);
    pass("Buyer cancellation releases reservation and repeat cancellation is safe");

    stage = "immutable snapshot and new price";
    const edited = await owner.request("PATCH", sellerListingPath + "/" + listingId, { price: 1500.25 });
    status(edited, 200);
    status(await admin.request("PATCH", adminListingPath + "/" + listingId + "/moderation", {
      decision: "approved", revision: data(edited).revision,
    }), 200);
    const historical = data(await won.request("GET", orderPath + "/" + firstId));
    assert.equal(historical.amount, 1234.56);
    assert.equal((historical.listingSnapshot as Json).price, 1234.56);
    pass("Historical order snapshot and amount survive listing price change");

    stage = "seller may buy and new price applies";
    const nextInput = { ...input2, requestId: randomUUID() };
    const second = await other.request("POST", orderPath, nextInput);
    status(second, 201);
    const secondOrder = data(second);
    const secondId = getId(secondOrder);
    pendingTests.set(secondId, other);
    assert.equal(secondOrder.amount, 1500.25);
    pass("Approved seller can act as buyer; checkout uses updated server price");

    stage = "test expiry using isolated fixture";
    await connectDB();
    connected = true;
    await shortenExpiry(secondOrder);
    const third = await buyer.request("POST", orderPath, { ...input, requestId: randomUUID() });
    status(third, 201);
    const thirdOrder = data(third);
    const thirdId = getId(thirdOrder);
    pendingTests.set(thirdId, buyer);
    const expired = data(await other.request("GET", orderPath + "/" + secondId));
    assert.equal(expired.status, "cancelled");
    assert.equal(expired.cancelReason, "Reservation expired");
    pendingTests.delete(secondId);
    pass("Expired unpaid reservation is atomically replaced by a new checkout");

    stage = "in-flight payment fence";
    const claimId = new ObjectId();
    const thirdObjectId = new ObjectId(thirdId);
    // Synthetic claim only: no payment, no gateway call, no paid status.
    const claimed = await database().collection("orders").updateOne({
      _id: thirdObjectId, listingId: new ObjectId(listingId), "listingSnapshot.title": marker,
      status: "pending", paymentAttemptId: null, paymentId: null, paidAt: null,
    }, { $set: { paymentAttemptId: claimId } });
    assert.equal(claimed.matchedCount, 1);
    tempClaim = { orderId: thirdObjectId, id: claimId };
    await shortenExpiry(thirdOrder);
    status(await buyer.request("PATCH", orderPath + "/" + thirdId + "/cancel", {}), 409);
    status(await admin.request("PATCH", adminOrderPath + "/" + thirdId + "/expire", {}), 409);
    status(await other.request("POST", orderPath, { ...nextInput, requestId: randomUUID() }), 409);
    status(await anon.request("GET", publicPath + "/" + listingId), 404);
    pass("Unknown/in-flight payment claim blocks cancel, expiry and competing checkout");

    stage = "admin expiry after removing synthetic claim";
    const unclaimed = await database().collection("orders").updateOne({
      _id: thirdObjectId, "listingSnapshot.title": marker, paymentAttemptId: claimId, paymentId: null, paidAt: null,
    }, { $set: { paymentAttemptId: null } });
    assert.equal(unclaimed.matchedCount, 1);
    tempClaim = undefined;
    status(await buyer.request("PATCH", adminOrderPath + "/" + thirdId + "/expire", {}), 403);
    const finalExpiry = await admin.request("PATCH", adminOrderPath + "/" + thirdId + "/expire", {});
    status(finalExpiry, 200);
    assert.equal(data(finalExpiry).status, "cancelled");
    pendingTests.delete(thirdId);
    status(await anon.request("GET", publicPath + "/" + listingId), 200);
    pass("Admin expiry safely releases only a reconciled unpaid synthetic reservation");

    stage = "database consistency and audit";
    const orders = database().collection("orders");
    const firstRecord = await orders.findOne({ _id: new ObjectId(firstId), "listingSnapshot.title": marker });
    assert.equal(firstRecord?.amountMinor, 123456);
    assert.equal(firstRecord?.status, "cancelled");
    const thirdRecord = await orders.findOne({ _id: thirdObjectId, "listingSnapshot.title": marker });
    assert.equal(thirdRecord?.paymentAttemptId, null);
    assert.equal(thirdRecord?.paymentId, null);
    assert.equal(thirdRecord?.paidAt, null);
    assert.equal(await orders.countDocuments({ listingId: new ObjectId(listingId), status: "pending" }), 0);
    for (const event of ["checkout", "cancel"]) {
      assert.ok(await database().collection("auditEvents").findOne({ action: "order." + event, "resource.id": firstId }));
    }
    assert.ok(await database().collection("auditEvents").findOne({ action: "order.expire", "resource.id": thirdId }));
    pass("Exact integer amounts, reservation integrity and audit trail verified in MongoDB");

    stage = "archive test listing and protect category";
    status(await owner.request("DELETE", sellerListingPath + "/" + listingId), 200);
    status(await admin.request("DELETE", adminCategoryPath + "/" + categoryId), 409);
    status(await admin.request("PATCH", adminCategoryPath + "/" + categoryId, { isActive: false }), 200);
    pass("Archived product retains historical orders and category reference");
  } catch (error) {
    failed = true;
    console.error("FAIL: " + stage + " (" + (error instanceof Error ? error.name : "UnknownError") + ")");
    if (error && typeof error === "object" && "actual" in error && "expected" in error) {
      const e = error as { actual: unknown; expected: unknown };
      if (typeof e.actual === "number" && typeof e.expected === "number") {
        console.error("HTTP/value actual: " + e.actual + "; expected: " + e.expected);
      }
    }
  } finally {
    if (tempClaim && connected) {
      try {
        // Remove only the exact test claim, never an actual provider attempt.
        const cleared = await database().collection("orders").updateOne({
          _id: tempClaim.orderId, "listingSnapshot.title": marker,
          paymentAttemptId: tempClaim.id, paymentId: null, paidAt: null,
        }, { $set: { paymentAttemptId: null } });
        if (!cleared.matchedCount) throw new Error("Test claim changed");
      } catch { failed = true; console.error("Synthetic claim cleanup requires manual review."); }
    }
    for (const [oid, session] of pendingTests) {
      try {
        const r = await session.request("PATCH", orderPath + "/" + oid + "/cancel", {});
        if (r.status !== 200) { failed = true; console.error("Synthetic order cancellation needs review: " + oid); }
      } catch { failed = true; console.error("Synthetic order cancellation needs review: " + oid); }
    }
    if (listingId) {
      try {
        const r = await owner.request("DELETE", sellerListingPath + "/" + listingId);
        if (r.status !== 200) { failed = true; console.error("Synthetic listing archive needs review: " + listingId); }
      } catch { failed = true; console.error("Synthetic listing archive needs review: " + listingId); }
    }
    if (categoryId) {
      try {
        const r = await admin.request("PATCH", adminCategoryPath + "/" + categoryId, { isActive: false });
        if (r.status !== 200) { failed = true; console.error("Synthetic category deactivation needs review: " + categoryId); }
      } catch { failed = true; console.error("Synthetic category deactivation needs review: " + categoryId); }
    }
    for (const session of cookies) await session.logout();
    if (connected) await mongoose.disconnect();
  }
  console.log("Synthetic fixture: " + marker + ". Cancelled orders, archived listing, inactive category and R2 test image retained in development.");
  if (failed || count !== 18) process.exitCode = 1;
  else console.log("ALL 18 ORDER CHECKS PASSED");
}
void main();
