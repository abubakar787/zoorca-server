import "dotenv/config";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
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

const publicPath = "/api/v1/listings";
const sellerPath = "/api/v1/seller/listings";
const adminPath = "/api/v1/admin/listings";
const categoriesPath = "/api/v1/admin/categories";
const arr = (response: { json: Json }): Json[] => {
  assert.ok(Array.isArray(response.json.data));
  return response.json.data as Json[];
};
const status = (r: { status: number }, expected: number) => assert.equal(r.status, expected);
const getId = (obj: Json): string => {
  assert.equal(typeof obj.id, "string");
  return obj.id as string;
};

async function main() {
  let stage = "environment";
  let count = 0;
  const pass = (label: string) => { count++; console.log("PASS: " + label); };
  const anon = new Session();
  const admin = new Session();
  const seller = new Session();
  const other = new Session();
  const buyer = new Session();
  let categoryId: string | undefined;
  let listing: string | undefined;
  let marker = "TEST Listing " + randomUUID().slice(0, 8);
  let connected = false;
  let failed = false;

  try {
    check(env.NODE_ENV === "development" && env.DB_NAME === "zoorca_dev",
      "Run only with the local development database");
    const storage = getStorageConfig();
    check(storage.R2_BUCKET_NAME === "zoorca-media-dev" && storage.R2_PRIVATE_BUCKET_NAME === "zoorca-private-dev",
      "Synthetic image uploads must use development buckets");
    const a = process.env.ZOORCA_DEMO_ADMIN_PASSWORD;
    const b = process.env.ZOORCA_DEMO_BUYER_PASSWORD;
    const s = process.env.ZOORCA_DEMO_SELLER1_PASSWORD;
    const t = process.env.ZOORCA_DEMO_SELLER2_PASSWORD;
    check(a && b && s && t, "Supply demo account passwords");
    stage = "login";
    await admin.login("admin@example.com", a!);
    await buyer.login("buyer1@example.com", b!);
    await seller.login("seller1@example.com", s!);
    await new Promise(resolve => setTimeout(resolve, 11000));
    await other.login("seller2@example.com", t!);
    status(await admin.request("GET", "/api/v1/admin/check"), 200);
    status(await seller.request("GET", "/api/v1/seller/check"), 200);
    status(await other.request("GET", "/api/v1/seller/check"), 200);
    status(await buyer.request("GET", "/api/v1/seller/check"), 403);
    pass("Admin, two approved sellers and buyer authenticated");

    stage = "create isolated category";
    const category = await admin.request("POST", categoriesPath, { name: marker, description: "Synthetic listing test" });
    status(category, 201);
    categoryId = getId(data(category));
    const slug = data(category).slug as string;
    const filter = "?q=" + encodeURIComponent(marker) + "&category=" + encodeURIComponent(slug);

    stage = "upload synthetic product images";
    const upload = async (session: Session) => {
      // Sharp creates a valid 32x32 synthetic image, no personal or real product data.
      const sharp = (await import("sharp")).default;
      const png = await sharp({ create: { width: 32, height: 32, channels: 3, background: "#355d86" } }).png().toBuffer();
      const form = new FormData();
      form.append("image", new Blob([new Uint8Array(png)], { type: "image/png" }), "test.png");
      const r = await session.request("POST", "/api/v1/uploads/product", form);
      status(r, 201);
      return getId(data(r));
    };
    const ownImage = await upload(seller);
    const otherImage = await upload(other);
    pass("Synthetic seller product images uploaded");
    const input = {
      title: marker, description: "Synthetic blue footwear for development testing.",
      categoryId, condition: "new", price: 1250.5, location: "Cumilla", mediaIds: [ownImage],
      sizes: ["42"], colors: ["Blue"],
    };
    stage = "route permissions";
    status(await anon.request("POST", sellerPath, input), 401);
    status(await buyer.request("POST", sellerPath, input), 403);
    status(await buyer.request("GET", adminPath), 403);
    pass("Guest/buyer creation and buyer moderation denied");

    stage = "validate inputs and media ownership";
    status(await seller.request("POST", sellerPath, { ...input, price: 10.123 }), 400);
    status(await seller.request("POST", sellerPath, { ...input, mediaIds: [otherImage] }), 400);
    status(await seller.request("POST", sellerPath, { ...input, status: "active" }), 400);
    status(await seller.request("POST", sellerPath, { ...input, mediaIds: [ownImage, ownImage] }), 400);
    pass("Invalid price, foreign images, duplicate images and injected status rejected");

    stage = "seller creates pending listing";
    const c = await seller.request("POST", sellerPath, input);
    status(c, 201);
    let current = data(c);
    listing = getId(current);
    assert.equal(current.status, "pending");
    assert.equal(current.price, 1250.5);
    assert.equal(current.currency, "BDT");
    assert.ok(Array.isArray(current.images) && current.images.length === 1);
    pass("Listing created pending with exact BDT price and R2 media");

    stage = "pending does not appear publicly";
    status(await anon.request("GET", publicPath + "/" + listing), 404);
    assert.equal(arr(await anon.request("GET", publicPath + filter)).length, 0);
    pass("Pending listing hidden from public detail and search");

    stage = "owner isolation";
    status(await seller.request("GET", sellerPath + "/" + listing), 200);
    assert.equal(arr(await seller.request("GET", sellerPath + filter)).length, 1);
    status(await other.request("GET", sellerPath + "/" + listing), 404);
    status(await other.request("PATCH", sellerPath + "/" + listing, { price: 100 }), 404);
    status(await other.request("DELETE", sellerPath + "/" + listing), 404);
    pass("Seller ownership enforced for detail, update and archive");

    const moderate = async (decision: string, reason?: string) => {
      const r = await admin.request("PATCH", adminPath + "/" + listing + "/moderation",
        { decision, revision: current.revision, ...(reason ? { reason } : {}) });
      status(r, 200);
      current = data(r);
    };
    const feature = async (isFeatured: boolean) => {
      const r = await admin.request("PATCH", adminPath + "/" + listing + "/featured", { isFeatured, revision: current.revision });
      status(r, 200);
      current = data(r);
    };
    stage = "reject then resubmit";
    status(await admin.request("PATCH", adminPath + "/" + listing + "/moderation",
      { decision: "rejected", revision: current.revision }), 400);
    await moderate("rejected", "Synthetic moderation rejection");
    assert.equal(current.status, "rejected");
    status(await anon.request("GET", publicPath + "/" + listing), 404);
    pass("Admin rejection requires reason; rejected listing stays private");

    stage = "edit and approve";
    const reedit = await seller.request("PATCH", sellerPath + "/" + listing, { description: "Revised synthetic footwear for testing." });
    status(reedit, 200);
    current = data(reedit);
    assert.equal(current.status, "pending");
    pass("Material edit resubmits rejected listing");

    stage = "stale moderation";
    status(await admin.request("PATCH", adminPath + "/" + listing + "/moderation", {
      decision: "approved", revision: (current.revision as number) - 1,
    }), 409);
    await moderate("approved");
    assert.equal(current.status, "active");
    const d = await anon.request("GET", publicPath + "/" + listing);
    status(d, 200);
    assert.equal(data(d).title, marker);
    assert.equal("mediaIds" in data(d), false);
    assert.equal("moderationReason" in data(d), false);
    assert.equal("revision" in data(d), false);
    pass("Stale moderation refused; approved listing published with safe fields");

    stage = "public search filters";
    const results = await anon.request("GET", publicPath + filter + "&minPrice=1250.50&maxPrice=1250.50&condition=new&location=Cumilla&sort=price_asc&page=1&limit=1");
    status(results, 200);
    assert.equal(arr(results).length, 1);
    assert.equal(getId(arr(results)[0]), listing);
    assert.equal((results.json.meta as Json).total, 1);
    assert.equal(arr(await anon.request("GET", publicPath + filter + "&maxPrice=1000")).length, 0);
    assert.equal(arr(await anon.request("GET", publicPath + filter + "&condition=used")).length, 0);
    assert.equal(arr(await anon.request("GET", publicPath + filter + "&page=2&limit=1")).length, 0);
    status(await anon.request("GET", publicPath + "?minPrice=5000&maxPrice=1000"), 400);
    pass("Public search, category, price, condition, location, sort and pagination validated");

    stage = "view counter";
    const view1 = await anon.request("POST", publicPath + "/" + listing + "/view");
    status(view1, 200);
    assert.equal(data(view1).counted, true);
    const view2 = await anon.request("POST", publicPath + "/" + listing + "/view");
    status(view2, 200);
    assert.equal(data(view2).counted, false);
    assert.equal(data(await anon.request("GET", publicPath + "/" + listing)).views, 1);
    pass("View counter increments once per client address and time window");

    stage = "admin listing and seller store";
    assert.equal(arr(await admin.request("GET", adminPath + filter + "&status=active")).length, 1);
    const store = await anon.request("GET", "/api/v1/sellers/" + current.sellerId + "/store" + filter);
    status(store, 200);
    assert.equal(arr(store).length, 1);
    pass("Admin list and public seller store return correct listing");

    stage = "feature and update";
    await feature(true);
    assert.equal(arr(await anon.request("GET", publicPath + "/featured" + filter)).length, 1);
    pass("Featured approved listing appears publicly");
    const change = await seller.request("PATCH", sellerPath + "/" + listing, { price: 1300 });
    status(change, 200);
    current = data(change);
    assert.equal(current.status, "pending");
    assert.equal(current.isFeatured, false);
    status(await anon.request("GET", publicPath + "/" + listing), 404);
    assert.equal(arr(await anon.request("GET", publicPath + "/featured" + filter)).length, 0);
    pass("Published content edits remove listing from public and featured until reviewed");

    stage = "category state gates public visibility and review";
    status(await admin.request("PATCH", categoriesPath + "/" + categoryId, { isActive: false }), 200);
    status(await seller.request("POST", sellerPath, input), 400);
    status(await admin.request("PATCH", adminPath + "/" + listing + "/moderation",
      { decision: "approved", revision: current.revision }), 400);
    status(await admin.request("PATCH", categoriesPath + "/" + categoryId, { isActive: true }), 200);
    await moderate("approved");
    status(await admin.request("PATCH", categoriesPath + "/" + categoryId, { isActive: false }), 200);
    status(await anon.request("GET", publicPath + "/" + listing), 404);
    assert.equal(arr(await anon.request("GET", publicPath + filter)).length, 0);
    pass("Inactive category prevents create, approval and public display");
    status(await admin.request("PATCH", categoriesPath + "/" + categoryId, { isActive: true }), 200);
    status(await anon.request("GET", publicPath + "/" + listing), 200);

    stage = "archive and historical reference";
    const archived = await seller.request("DELETE", sellerPath + "/" + listing);
    status(archived, 200);
    current = data(archived);
    assert.equal(current.isArchived, true);
    status(await anon.request("GET", publicPath + "/" + listing), 404);
    status(await seller.request("PATCH", sellerPath + "/" + listing, { price: 1200 }), 409);
    status(await admin.request("DELETE", categoriesPath + "/" + categoryId), 409);
    pass("Archive preserves historical listing and blocks category deletion");

    stage = "audit and notifications";
    await connectDB();
    connected = true;
    const database = mongoose.connection.getClient().db(env.DB_NAME);
    for (const action of ["create", "rejected", "update", "approved", "feature", "archive"]) {
      assert.ok(await database.collection("auditEvents").findOne({ action: "listing." + action, "resource.id": listing }));
    }
    const notifications = await database.collection("notifications").find({ resourceType: "listing", resourceId: listing }).toArray();
    assert.equal(notifications.length, 3);
    assert.ok(notifications.every(n => n.userId === current.sellerId && n.readAt === null));
    pass("Listing audit trail and decision notifications persisted");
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
    // Retain synthetic records and image objects; hide the test listing/category.
    if (listing) {
      try {
        const r = await seller.request("DELETE", sellerPath + "/" + listing);
        if (r.status !== 200) { failed = true; console.error("Could not archive test listing; archive it manually."); }
      } catch { failed = true; console.error("Could not archive test listing; archive it manually."); }
    }
    if (categoryId) {
      try {
        const r = await admin.request("PATCH", categoriesPath + "/" + categoryId, { isActive: false });
        if (r.status !== 200) { failed = true; console.error("Could not deactivate test category."); }
      } catch { failed = true; console.error("Could not deactivate test category."); }
    }
    for (const session of cookies) await session.logout();
    if (connected) await mongoose.disconnect();
  }
  console.log("Synthetic fixture: " + marker + ". Archived/inactive test records and R2 test images are retained in development.");
  if (failed || count !== 18) process.exitCode = 1;
  else console.log("ALL 18 LISTING CHECKS PASSED");
}
void main();
