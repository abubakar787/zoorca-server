import "dotenv/config";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import { ObjectId } from "mongodb";
import { env } from "../config/env.js";
import { connectDB } from "../config/database.js";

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

async function main() {
  let stage = "environment and demo passwords";
  let count = 0;
  let admin: Session | undefined;
  let temporaryId: string | undefined;
  let fixtureId: ObjectId | undefined;
  let connected = false;
  const fixtureMarker = "category-integrity-test-" + randomUUID();
  const pass = (label: string) => { count++; console.log(`PASS: ${label}`); };
  const publicPath = "/api/v1/categories";
  const adminPath = "/api/v1/admin/categories";

  try {
    check(env.NODE_ENV === "development" && env.DB_NAME === "zoorca_dev",
      "Run only with local development database");
    const adminPassword = process.env.ZOORCA_DEMO_ADMIN_PASSWORD;
    const buyerPassword = process.env.ZOORCA_DEMO_USER_PASSWORD;
    check(adminPassword && buyerPassword, "Supply demo admin and buyer passwords");

    stage = "authenticate existing demo accounts";
    admin = new Session();
    await admin.login("admin@example.com", adminPassword!);
    assert.equal((await admin.request("GET", "/api/v1/admin/check")).status, 200);
    const buyer = new Session();
    await buyer.login("buyer1@example.com", buyerPassword!);
    assert.equal((await buyer.request("GET", "/api/v1/seller/check")).status, 403);

    const anon = new Session();
    pass("Existing admin and buyer authenticated");

    stage = "public categories";
    const publicList = await anon.request("GET", publicPath + "?limit=50");
    assert.equal(publicList.status, 200);
    assert.ok(Array.isArray(publicList.json.data));
    for (const slug of ["footwear", "three-piece", "saree", "t-shirt", "panjabi"]) {
      const category = await anon.request("GET", publicPath + "/" + slug);
      assert.equal(category.status, 200);
      assert.equal(data(category).slug, slug);
      assert.equal(data(category).isActive, true);
    }
    pass("All five seeded fashion categories are publicly available");

    stage = "unauthenticated and buyer permissions";
    assert.equal((await anon.request("GET", adminPath)).status, 401);
    assert.equal((await buyer.request("GET", adminPath)).status, 403);
    assert.equal((await buyer.request("POST", adminPath, { name: "Unauthorized category" })).status, 403);
    pass("Unauthenticated users and buyers cannot manage categories");

    stage = "invalid input";
    assert.equal((await admin.request("POST", adminPath, { name: "A" })).status, 400);
    assert.equal((await admin.request("POST", adminPath, { name: "Bad", slug: "spaces here" })).status, 400);
    pass("Invalid name and slug rejected");

    const unique = randomUUID().slice(0, 8);
    const name = "TEST Category " + unique;
    const slug = "test-category-" + unique;
    const path = publicPath + "/" + slug;

    stage = "admin creates temporary category";
    const created = await admin.request("POST", adminPath, { name, description: "Temporary category test only" });
    assert.equal(created.status, 201);
    const doc = data(created);
    assert.equal(doc.slug, slug);
    assert.ok(typeof doc.id === "string");
    temporaryId = doc.id as string;
    pass("Admin category creation and automatic slug");

    stage = "public detail";
    assert.equal((await anon.request("GET", path)).status, 200);
    pass("New active category is public");

    stage = "duplicate name";
    assert.equal((await admin.request("POST", adminPath, {
      name: name.toUpperCase().replace(/ /g, "  "), slug: slug + "-different",
    })).status, 409);
    pass("Case and whitespace normalized duplicate name rejected");

    stage = "duplicate slug";
    assert.equal((await admin.request("POST", adminPath, {
      name: name + " Other", slug,
    })).status, 409);
    pass("Duplicate slug rejected");

    stage = "update";
    const byId = adminPath + "/" + temporaryId;
    const updated = await admin.request("PATCH", byId, { name: name + " Updated", description: "Edited test category" });
    assert.equal(updated.status, 200);
    assert.equal(data(updated).name, name + " Updated");
    assert.equal(data(updated).slug, slug);
    assert.equal(updated.json.changed, true);
    assert.equal(data(await admin.request("GET", byId)).description, "Edited test category");
    pass("Admin update and stable slug");

    stage = "deactivate";
    const deactivated = await admin.request("PATCH", byId, { isActive: false });
    assert.equal(deactivated.status, 200);
    assert.equal(data(deactivated).isActive, false);
    assert.equal((await anon.request("GET", path)).status, 404);
    const publicFiltered = await anon.request("GET", publicPath + "?search=" + encodeURIComponent(slug));
    assert.ok(Array.isArray(publicFiltered.json.data) && publicFiltered.json.data.length === 0);
    pass("Inactive category hidden from public list and detail");

    stage = "admin filtering";
    const filtered = await admin.request("GET", adminPath + "?status=inactive&search=" + encodeURIComponent(slug));
    assert.equal(filtered.status, 200);
    assert.ok(Array.isArray(filtered.json.data) && filtered.json.data.some((a: Json) => a.id === temporaryId));
    pass("Admin can search and filter inactive categories");

    stage = "reactivate and idempotency";
    assert.equal((await admin.request("PATCH", byId, { isActive: true })).status, 200);
    assert.equal((await anon.request("GET", path)).status, 200);
    const repeat = await admin.request("PATCH", byId, { isActive: true });
    assert.equal(repeat.status, 200);
    assert.equal(repeat.json.changed, false);
    pass("Reactivation and unchanged update are safe");

    stage = "historical listing reference protection";
    // A temporary archived reference is created only in the confirmed dev database,
    // never against other categories or real products. Remove it in finally.
    await connectDB();
    connected = true;
    const db = mongoose.connection.getClient().db(env.DB_NAME);
    assert.equal(mongoose.connection.name, "zoorca_dev");
    const categoryId = new ObjectId(temporaryId);
    assert.ok(await db.collection("categories").findOne({ _id: categoryId, slug }));
    fixtureId = new ObjectId();
    await db.collection("listings").insertOne({
      _id: fixtureId,
      categoryId,
      title: "TEMPORARY CATEGORY INTEGRITY CHECK - NOT A PRODUCT",
      status: "archived", isArchived: true, archived: true,
      _testFixture: fixtureMarker,
      createdAt: new Date(),
    });
    assert.equal((await admin.request("DELETE", byId)).status, 409);
    await db.collection("listings").deleteOne({ _id: fixtureId, _testFixture: fixtureMarker });
    fixtureId = undefined;
    pass("Deletion refused even with historical/archived listing reference");

    stage = "delete unreferenced category";
    assert.equal((await admin.request("DELETE", byId)).status, 200);
    assert.equal((await anon.request("GET", path)).status, 404);
    assert.equal((await admin.request("GET", byId)).status, 404);
    pass("Unreferenced category deleted and no longer accessible");

    stage = "audit records";
    const actions = await db.collection("auditEvents").distinct("action", {
      "resource.type": "category", "resource.id": temporaryId,
    });
    for (const action of ["category.create", "category.update", "category.delete"]) {
      assert.ok(actions.includes(action));
    }
    pass("Category create, update and delete audit events persisted");

    temporaryId = undefined;
    console.log(`ALL ${count} CATEGORY CHECKS PASSED`);
  } catch (error) {
    console.error(`FAIL: ${stage} (${error instanceof Error ? error.name : "UnknownError"})`);
    if (error && typeof error === "object" && "actual" in error && "expected" in error) {
      const e = error as { actual: unknown; expected: unknown };
      if (typeof e.actual === "number" && typeof e.expected === "number") {
        console.error(`HTTP/value actual: ${e.actual}; expected: ${e.expected}`);
      }
    }
    process.exitCode = 1;
  } finally {
    if (fixtureId && connected) {
      try {
        await mongoose.connection.getClient().db(env.DB_NAME).collection("listings")
          .deleteOne({ _id: fixtureId, _testFixture: fixtureMarker });
      } catch {
        console.error("Cleanup needed for exact temporary listing:", fixtureId.toHexString());
        process.exitCode = 1;
      }
    }
    if (temporaryId && admin) {
      try {
        const result = await admin.request("DELETE", adminPath + "/" + temporaryId);
        if (![200, 404].includes(result.status)) {
          console.error("Cleanup needed for temporary category:", temporaryId);
          process.exitCode = 1;
        }
      } catch { console.error("Cleanup needed for temporary category:", temporaryId); process.exitCode = 1; }
    }
    for (const session of cookies) await session.logout();
    if (connected) await mongoose.disconnect();
  }
}

void main();
