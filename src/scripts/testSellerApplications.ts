import "dotenv/config";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import sharp from "sharp";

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

  async signup(email: string, name: string, password: string) {
    const result = await this.request("POST", "/api/auth/sign-up/email", { email, name, password }, false);
    assert.ok([200, 201].includes(result.status), "Synthetic buyer registration failed");
    await this.logout();
    await this.login(email, password);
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
  let stage = "development environment";
  let count = 0;
  let email = "";
  const pass = (label: string) => {
    count++;
    console.log(`PASS: ${label}`);
  };

  try {
    check(process.env.NODE_ENV === "development" && process.env.DB_NAME === "zoorca_dev" &&
      process.env.R2_PRIVATE_BUCKET_NAME === "zoorca-private-dev",
      "Only run against the local development server and database");
    const password = process.env.ZOORCA_DEMO_ADMIN_PASSWORD;
    check(password, "Supply demo admin password");
    // Confirm demo admin before creating anything.
    const admin = new Session();
    stage = "demo admin login";
    await admin.login("admin@example.com", password!);
    assert.equal((await admin.request("GET", "/api/v1/admin/check")).status, 200);
    pass("Demo admin authenticated");

    const applicant = new Session();
    const outsider = new Session();
    const id = randomUUID().slice(0, 12);
    email = `seller-app-${id}@example.com`;
    const testPassword = "Z!" + randomBytes(24).toString("hex") + "a1";
    stage = "synthetic buyer registration";
    await applicant.signup(email, "Demo Seller Applicant", testPassword);
    await outsider.signup(`seller-outsider-${id}@example.com`, "Demo Outsider Buyer", testPassword);
    assert.equal((await applicant.request("GET", "/api/v1/seller/check")).status, 403);
    pass("Two isolated synthetic buyers; no seller privilege");

    // Generated test image only; no real identities, ID photos or personal records.
    const image = await sharp({
      create: { width: 400, height: 260, channels: 3, background: "#551a8b" },
    }).png().toBuffer();
    const upload = async (session: Session): Promise<string> => {
      const form = new FormData();
      form.append("image", new Blob([new Uint8Array(image)], { type: "image/png" }), "synthetic-test.png");
      const response = await session.request("POST", "/api/v1/uploads/verification", form);
      assert.equal(response.status, 201, "Verification upload failed");
      const file = data(response);
      assert.equal(file.purpose, "verification");
      assert.equal(file.url, null);
      assert.equal(file.contentType, "image/webp");
      assert.ok(typeof file.id === "string");
      return file.id as string;
    };
    stage = "private image upload";
    const mediaId = await upload(applicant);
    pass("Verification image uploaded with no public URL");

    const application = (verificationMediaId: string): Json => ({
      businessName: "Demo Shoe Store",
      description: "Synthetic application for local assignment testing only.",
      verificationMediaId,
    });

    stage = "foreign document protection";
    assert.equal((await outsider.request("POST", "/api/v1/seller-applications", application(mediaId))).status, 400);
    pass("Another buyer cannot submit someone else's document");

    stage = "application submission";
    const applied = await applicant.request("POST", "/api/v1/seller-applications", application(mediaId));
    assert.equal(applied.status, 201);
    const appId = data(applied).id as string;
    assert.equal(data(applied).status, "pending");
    assert.equal((await applicant.request("GET", "/api/v1/seller/check")).status, 403);
    pass("Pending application still has no seller privilege");

    stage = "duplicate application";
    assert.equal((await applicant.request("POST", "/api/v1/seller-applications", application(mediaId))).status, 409);
    pass("Duplicate pending application rejected");

    stage = "owner status";
    const mine = await applicant.request("GET", "/api/v1/seller-applications/me");
    assert.equal(mine.status, 200);
    assert.equal(data(mine).id, appId);
    assert.equal(data(mine).status, "pending");
    pass("Applicant can retrieve own status");

    stage = "private document access controls";
    assert.equal((await outsider.request("GET", `/api/v1/seller-applications/${appId}/document`)).status, 404);
    assert.equal((await applicant.request("GET", "/api/v1/admin/seller-applications")).status, 403);
    assert.equal((await applicant.request("PATCH", `/api/v1/admin/seller-applications/${appId}/review`, {
      decision: "approved", reason: "Not an admin",
    })).status, 403);
    pass("Outsider document access and non-admin review denied");

    stage = "admin list/detail";
    const listed = await admin.request("GET", "/api/v1/admin/seller-applications?status=pending&search=" + encodeURIComponent(email));
    assert.equal(listed.status, 200);
    assert.ok(Array.isArray(listed.json.data) && listed.json.data.some((a: Json) => a.id === appId));
    const detail = await admin.request("GET", `/api/v1/admin/seller-applications/${appId}`);
    assert.equal(detail.status, 200);
    assert.equal(data(detail).id, appId);
    assert.equal(data(detail).verificationDocumentKey, undefined);
    pass("Admin list and detail redact private object keys");

    stage = "signed downloads";
    const signedOwner = await applicant.request("GET", `/api/v1/seller-applications/${appId}/document`);
    const signedAdmin = await admin.request("GET", `/api/v1/admin/seller-applications/${appId}/document`);
    for (const result of [signedOwner, signedAdmin]) {
      assert.equal(result.status, 200);
      const signed = data(result);
      assert.equal(signed.expiresInSeconds, 120);
      assert.ok(typeof signed.url === "string");
      const response = await fetch(signed.url as string, { signal: AbortSignal.timeout(20_000), redirect: "error" });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), "image/webp");
      assert.equal((await sharp(Buffer.from(await response.arrayBuffer())).metadata()).format, "webp");
    }
    pass("Owner and authorized admin can download private image with short-lived URL");

    stage = "reject and revoke";
    const reject = await admin.request("PATCH", `/api/v1/admin/seller-applications/${appId}/review`,
      { decision: "rejected", reason: "Synthetic review rejection for automated test" });
    assert.equal(reject.status, 200);
    assert.equal(data(reject).status, "rejected");
    assert.equal(reject.json.changed, true);
    assert.equal((await applicant.request("GET", "/api/v1/auth/me")).status, 401);
    await applicant.login(email, testPassword);
    assert.equal((await applicant.request("GET", "/api/v1/seller/check")).status, 403);
    pass("Rejection retains buyer access, revokes old session and blocks selling");

    stage = "new document required";
    assert.equal((await applicant.request("POST", "/api/v1/seller-applications", application(mediaId))).status, 409);
    pass("Reapplication cannot reuse previously submitted document");

    stage = "reapply";
    const second = await applicant.request("POST", "/api/v1/seller-applications", application(await upload(applicant)));
    assert.equal(second.status, 201);
    const secondId = data(second).id as string;
    assert.equal(data(second).status, "pending");
    pass("Rejected buyer can reapply using a new private document");

    stage = "approve";
    const approval = { decision: "approved", reason: "Synthetic review approval for automated test" };
    const path = `/api/v1/admin/seller-applications/${secondId}/review`;
    const approved = await admin.request("PATCH", path, approval);
    assert.equal(approved.status, 200);
    assert.equal(data(approved).status, "approved");
    assert.equal(approved.json.changed, true);
    assert.equal((await applicant.request("GET", "/api/v1/auth/me")).status, 401);
    await applicant.login(email, testPassword);
    assert.equal((await applicant.request("GET", "/api/v1/seller/check")).status, 200);
    const me = await applicant.request("GET", "/api/v1/auth/me");
    assert.equal((me.json.user as Json).role, "seller");
    pass("Approved applicant becomes seller after fresh login");

    stage = "idempotent approval and conflict";
    const replay = await admin.request("PATCH", path, approval);
    assert.equal(replay.status, 200);
    assert.equal(replay.json.changed, false);
    assert.equal((await admin.request("PATCH", path, {
      decision: "rejected", reason: "Attempt to overwrite decision",
    })).status, 409);
    pass("Review replay idempotent and contradictory decision rejected");

    stage = "approved seller reapplication denied";
    assert.equal((await applicant.request("POST", "/api/v1/seller-applications", application(mediaId))).status, 403);
    pass("Approved seller cannot reapply to bypass seller state");

    console.log(`ALL ${count} SELLER APPLICATION CHECKS PASSED`);
  } catch (error) {
    console.error(`FAIL: ${stage} (${error instanceof Error ? error.name : "UnknownError"})`);
    // For status assertions only, show numeric actual/expected, not response data.
    if (error && typeof error === "object" && "actual" in error && "expected" in error) {
      const e = error as { actual: unknown; expected: unknown };
      if (typeof e.actual === "number" && typeof e.expected === "number") {
        console.error(`HTTP/value actual: ${e.actual}; expected: ${e.expected}`);
      }
    }
    process.exitCode = 1;
  } finally {
    for (const session of cookies) await session.logout();
    if (email) console.log(`Synthetic applicant: ${email}. Test fixtures are retained in zoorca_dev.`);
  }
}

void main();
