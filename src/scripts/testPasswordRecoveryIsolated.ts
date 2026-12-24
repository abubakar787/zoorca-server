import "dotenv/config";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import mongoose from "mongoose";
import { readPasswordRecoveryConfig } from "../config/password-recovery-env.js";

const FRONTEND = "http://localhost:3000";
// Assigned by this process via a dedicated IPv4 loopback listener.
let BACKEND = "";
const probeId = randomBytes(24).toString("hex");
type CookieJar = Map<string, string>;
type Result = { status: number; data: any };
const randomPassword = () => randomBytes(24).toString("base64url") + "!aA1";

async function call(path: string, jar: CookieJar, body?: object, jwt?: string): Promise<Result> {
  const headers: Record<string, string> = { Origin: FRONTEND, "X-Zoorca-Isolated-Probe": probeId };
  assert(BACKEND.startsWith("http://127.0.0.1:"));
  if (jar.size) headers.Cookie = [...jar].map(([key, val]) => key + "=" + val).join("; ");
  if (jwt) headers.Authorization = "Bearer " + jwt;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(BACKEND + path, {
    method: body === undefined ? "GET" : "POST",
    redirect: "error", headers, signal: AbortSignal.timeout(60_000),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  for (const cookie of res.headers.getSetCookie()) {
    const pair = cookie.split(";", 1)[0];
    const split = pair.indexOf("=");
    if (split < 0) continue;
    const key = pair.slice(0, split), val = pair.slice(split + 1);
    if (!val || /(?:^|;)\s*max-age=0(?:;|$)/i.test(cookie)) jar.delete(key);
    else jar.set(key, val);
  }
  const data = await res.json().catch(() => null);
  // Fixed route names, numeric status and known error categories only.
  // Never print response bodies, cookies, credential values or raw messages.
  const knownCodes = new Set([
    "INVALID_EMAIL", "INVALID_PASSWORD", "INVALID_EMAIL_OR_PASSWORD",
    "USER_ALREADY_EXISTS", "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL",
    "FAILED_TO_CREATE_USER", "FAILED_TO_CREATE_SESSION", "PASSWORD_TOO_SHORT",
    "PASSWORD_TOO_LONG", "INVALID_ORIGIN", "INVALID_CALLBACK_URL",
    "INVALID_TOKEN", "SESSION_NOT_FOUND", "UNAUTHORIZED",
    "FORBIDDEN", "BAD_REQUEST", "TOO_MANY_REQUESTS", "INTERNAL_SERVER_ERROR",
    "EMAIL_NOT_VERIFIED", "FAILED_TO_CREATE_VERIFICATION",
  ]);
  const safeCode = typeof data?.code === "string" && knownCodes.has(data.code) ? " [" + data.code + "]" : "";
  console.log("HTTP " + path + ": " + res.status + safeCode);
  return { status: res.status, data };
}
const api = (route: string, jar: CookieJar, body?: object) => call("/api/auth/" + route, jar, body);
const rejected = (status: number) => [400, 401, 403, 404, 422].includes(status);
const checkJWT = async (jar: CookieJar) => {
  const result = await api("token", jar);
  assert.equal(result.status, 200);
  assert.equal(typeof result.data?.token, "string");
  const token = result.data.token as string;
  assert.equal((await call("/api/v1/auth/me", new Map(), undefined, token)).status, 200);
  return token;
};

const page = '<!doctype html><html lang="en"><meta charset="utf-8"><title>ZOORCA reset test</title><h1>ZOORCA password recovery test</h1><p id="status">Open the reset link from your own test email on this computer. Never send the link or token to anyone.</p><script src="/collect.js" defer></script></html>';
const clientJS = `(async () => {
  const token = new URLSearchParams(location.hash.slice(1)).get("token");
  if (!token) return;
  history.replaceState(null, "", "/reset-password");
  const p = document.getElementById("status");
  try {
    const result = await fetch("/collect", {method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({token})});
    p.textContent = result.ok ? "Reset link received. Return to VS Code terminal." : "Link rejected. Check the terminal.";
  } catch {p.textContent="Local test is not available."}
})()`;
let receivedToken: ((token: string) => void) | undefined;
let tokenAccepted = false;
const server = createServer(async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.headers.host !== "localhost:3000") { res.writeHead(403).end(); return; }
  if (req.method === "GET" && (req.url === "/" || req.url === "/reset-password")) {
    res.writeHead(200, {"Content-Type":"text/html; charset=utf-8"}).end(page); return;
  }
  if (req.method === "GET" && req.url === "/collect.js") {
    res.writeHead(200, {"Content-Type":"text/javascript; charset=utf-8"}).end(clientJS); return;
  }
  if (req.method !== "POST" || req.url !== "/collect" || req.headers.origin !== FRONTEND ||
      !receivedToken || tokenAccepted || req.headers["content-type"] !== "application/json") {
    res.writeHead(403).end(); return;
  }
  try {
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const piece of req) {
      const chunk = Buffer.from(piece);
      length += chunk.length;
      if (length > 2048) { res.writeHead(413).end(); return; }
      chunks.push(chunk);
    }
    const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (typeof payload.token !== "string" || !/^[A-Za-z0-9_-]{8,512}$/.test(payload.token) || tokenAccepted) {
      res.writeHead(400).end(); return;
    }
    tokenAccepted = true;
    res.writeHead(200).end();
    receivedToken(payload.token);
  } catch { res.writeHead(400).end(); }
});

let backend: ReturnType<typeof createServer> | undefined;
let stage = "safe isolated development configuration";
let counter = 0;
const pass = (label: string) => { counter++; console.log("PASS: " + label); };
async function main() {
  // dotenv loaded above, but the backend env module has not yet been loaded.
  // Override only this process, never the .env file or the regular database.
  if ((process.env.NODE_ENV ?? "development") !== "development" ||
      process.env.DB_NAME !== "zoorca_dev") {
    throw Error("Expected normal zoorca_dev development configuration");
  }
  // Reserve an OS-assigned local port BEFORE any app or env import. Never use
  // localhost:5000: an existing IPv6/IPv4 listener could answer those requests.
  if (process.env.BETTER_AUTH_URL !== "http://localhost:5000" ||
      process.env.CLIENT_URL !== FRONTEND) throw Error("Expected original development URLs");
  backend = createServer();
  const isolatedBackend = backend;
  await new Promise<void>((resolve, reject) => {
    isolatedBackend.once("error", reject);
    isolatedBackend.listen(0, "127.0.0.1", resolve);
  });
  const address = isolatedBackend.address();
  assert(address && typeof address !== "string" && address.address === "127.0.0.1");
  BACKEND = "http://127.0.0.1:" + address.port;
  console.log("Dedicated backend endpoint: " + BACKEND);
  // All overrides apply to this script process only.
  const testDb = "zoorca_recovery_test_" + randomBytes(8).toString("hex");
  process.env.DB_NAME = testDb;
  process.env.BETTER_AUTH_URL = BACKEND;
  process.env.PORT = String(address.port);

  // Import backend modules ONLY after the isolated database is selected.
  const { env } = await import("../config/env.js");
  const { connectDB } = await import("../config/database.js");
  const { createAuth } = await import("../lib/auth.js");
  const { createApp } = await import("../app.js");
  if (env.NODE_ENV !== "development" || env.DB_NAME !== testDb ||
      env.CLIENT_URL !== FRONTEND || env.BETTER_AUTH_URL !== BACKEND) throw Error("Development only");
  const cfg = readPasswordRecoveryConfig(process.env, env.CLIENT_URL, env.NODE_ENV);
  assert(cfg?.testRecipient);
  const email = cfg.testRecipient;
  await connectDB();
  assert.equal(mongoose.connection.name, testDb);
  const db = mongoose.connection.getClient().db(testDb);
  const users = db.collection("user");
  assert.equal(await users.countDocuments({}), 0);
  assert.equal(await users.findOne({email}), null);
  console.log("Isolated database: " + testDb + " (ordinary zoorca_dev unchanged)");

  // Use the real application and authentication configuration in this process.
  // If the usual server is still occupying port 5000, fail rather than request it.
  stage = "Better Auth initialization and index readiness";
  const auth = createAuth();
  await auth.$context;
  // Mongo adapter creates indexes asynchronously. Do not close the connection
  // while the index builder is still initializing a brand-new test database.
  const required = [
    { collection: "user", key: "email", unique: true },
    { collection: "session", key: "token", unique: true },
    { collection: "session", key: "userId", unique: false },
    { collection: "verification", key: "identifier", unique: false },
  ];
  let ready = false;
  console.log("Waiting for isolated Better Auth database indexes...");
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const states = await Promise.all(required.map(async ({collection, key, unique}) => {
      try {
        const indexes = await db.collection(collection).indexes();
        return indexes.some(index => Object.keys(index.key).length === 1 &&
          Object.prototype.hasOwnProperty.call(index.key, key) &&
          (!unique || index.unique === true));
      } catch (error) {
        // MongoDB NamespaceNotFound only: collection is still being initialized.
        if ((error as {code?: number})?.code === 26) return false;
        throw error;
      }
    }));
    if (states.every(Boolean)) { ready = true; break; }
    await delay(750);
  }
  if (!ready) throw Error("Indexes not ready");
  console.log("Isolated authentication indexes ready.");
  stage = "isolated HTTP server startup";
  const app = createApp(auth);
  // Only this test process may call the private ephemeral backend.
  // The actual Express application, auth routes and JWT middleware are unchanged.
  isolatedBackend.on("request", (req, res) => {
    if (req.headers["x-zoorca-isolated-probe"] !== probeId) {
      res.writeHead(403).end();
      return;
    }
    app(req, res);
  });
  assert.equal((await call("/api/health", new Map())).status, 200);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(3000, "127.0.0.1", resolve);
  });
  stage = "local email callback page readiness";
  const localPage = await fetch(FRONTEND + "/reset-password", {redirect:"error", signal: AbortSignal.timeout(5000)});
  assert.equal(localPage.status, 200);
  assert.equal(await localPage.text(), page);
  console.log("Verified dedicated local reset-link page on port 3000.");
  const original = randomPassword(), reset = randomPassword(), changed = randomPassword();
  const first: CookieJar = new Map(), second: CookieJar = new Map(), guest: CookieJar = new Map();
  stage = "HTTP sign-up of disposable credential account";
  const registered = await api("sign-up/email", first, {name:"TEST Password Recovery", email, password:original});
  if (![200, 201].includes(registered.status)) {
    // Report only a count from the explicitly isolated database.
    console.error("Isolated database user count after registration response: " + await users.countDocuments({}));
    throw Error("HTTP registration failed");
  }
  stage = "verify new account in isolated MongoDB";
  const created = await users.findOne({email});
  assert(created);
  assert.equal(typeof registered.data?.user?.id, "string");
  assert.equal(String(created._id), registered.data.user.id);
  assert.equal(created.name, "TEST Password Recovery");
  assert.equal(created.role, "buyer");
  console.log("Isolated buyer identity verified.");
  // Explicit email/password sign-in ensures no dependency on automatic sign-in
  // cookies from registration. The original sign-up session is also revoked on reset.
  first.clear();
  stage = "first credential login";
  assert.equal((await api("sign-in/email", first, {email, password:original})).status, 200);
  stage = "first JWT and protected API";
  const oldJWT1 = await checkJWT(first);
  stage = "second credential login";
  assert.equal((await api("sign-in/email", second, {email, password:original})).status, 200);
  stage = "second JWT and protected API";
  const oldJWT2 = await checkJWT(second);
  pass("New isolated password account and two independent active JWT sessions");

  stage = "request guard and neutral response";
  const invalidRedirect = await api("request-password-reset", guest, { email, redirectTo:"https://example.invalid/reset-password" });
 assert([400, 403].includes(invalidRedirect.status));
  const unknown = await api("request-password-reset", guest, { email:"unknown-" + randomBytes(12).toString("hex") + "@example.com", redirectTo:cfg.resetPage });
  assert.equal(unknown.status, 200);
  const tokenPromise = new Promise<string>(resolve => { receivedToken = resolve; });
  const known = await api("request-password-reset", guest, { email, redirectTo:cfg.resetPage });
  assert.equal(known.status, 200);
  assert.deepEqual(known.data, unknown.data);
  pass("Untrusted redirect rejected and known/unknown reset responses match");

  stage = "real reset email";
  console.log("Open the actual reset email in your owned inbox on this Windows computer. Click its link within 7 minutes.");
  console.log("Do not copy the email, token or screenshot the link. The local page will confirm receipt.");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let token: string;
  try {
    token = await Promise.race([tokenPromise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Error("Timeout")), 7 * 60_000);
    })]);
  } finally { clearTimeout(timer); receivedToken = undefined; }
  pass("Actual emailed reset link received in local browser");

  stage = "password reset and token replay guard";
  const invalid = await api("reset-password", guest, { newPassword:reset, token:randomBytes(24).toString("hex") });
  assert(rejected(invalid.status));
  assert.equal((await api("reset-password", guest, { newPassword:reset, token })).status, 200);
  const replay = await api("reset-password", guest, { newPassword:randomPassword(), token });
  assert(rejected(replay.status));
  pass("Invalid token and reused token rejected; real reset accepted");

  stage = "revocation";
  assert.equal((await call("/api/v1/auth/me", guest, undefined, oldJWT1)).status, 401);
  assert.equal((await call("/api/v1/auth/me", guest, undefined, oldJWT2)).status, 401);
  pass("Both old JWT sessions revoked by reset");

  stage = "new password login";
  await delay(11_000);
  const loginA: CookieJar = new Map(), loginB: CookieJar = new Map();
  const denied = await api("sign-in/email", new Map(), {email, password:original});
  assert(rejected(denied.status));
  assert.equal((await api("sign-in/email", loginA, {email, password:reset})).status, 200);
  assert.equal((await api("sign-in/email", loginB, {email, password:reset})).status, 200);
  await checkJWT(loginA);
  const jwtB = await checkJWT(loginB);
  pass("Old password rejected and reset password authenticates");

  stage = "authenticated password change guards";
  assert.equal((await api("change-password", loginA, {currentPassword:reset, newPassword:changed, revokeOtherSessions:false})).status, 400);
  const wrong = await api("change-password", loginA, {currentPassword:randomPassword(), newPassword:changed, revokeOtherSessions:true});
  assert(rejected(wrong.status));
  const anonymous = await api("change-password", new Map(), {currentPassword:reset, newPassword:changed, revokeOtherSessions:true});
  assert(rejected(anonymous.status));
  pass("Change password rejects missing session, wrong password and unsafe revocation option");
  assert.equal((await api("change-password", loginA, {currentPassword:reset, newPassword:changed, revokeOtherSessions:true})).status, 200);
  assert.equal((await call("/api/v1/auth/me", guest, undefined, jwtB)).status, 401);
  await checkJWT(loginA);
  pass("Change password preserves current session and revokes the other session");
  await delay(11_000);
  const last: CookieJar = new Map();
  const previous = await api("sign-in/email", guest, {email, password:reset});
  assert(rejected(previous.status));
  assert.equal((await api("sign-in/email", last, {email, password:changed})).status, 200);
  await checkJWT(last);
  pass("Only the changed password authenticates");
  await api("sign-out", loginA, {}); await api("sign-out", last, {});
  console.log(`ALL ${counter} PASSWORD RECOVERY INTEGRATION CHECKS PASSED`);
  console.log("Synthetic account and isolated database retained. No existing zoorca_dev accounts were modified.");
}
main().catch((error: unknown) => {
  const safeNames = new Set(["AssertionError", "MongoServerError", "MongoNetworkError", "TypeError", "TimeoutError", "AbortError", "Error"]);
  const name = error instanceof Error && safeNames.has(error.name) ? error.name : "UnknownError";
  const rawCode = (error as {code?: unknown})?.code;
  const code = typeof rawCode === "number" && Number.isSafeInteger(rawCode) ? " (numeric code " + rawCode + ")" : "";
  console.error("FAIL: " + stage + " [" + name + "]" + code + ". No secrets logged. The isolated database may be retained.");

  process.exitCode = 1;
}).finally(async () => {
  if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  if (backend?.listening) {
    const closing = backend;
    await new Promise<void>(resolve => closing.close(() => resolve()));
  }
  if (mongoose.connection.readyState !== 0) {
    if (process.exitCode) await delay(2000);
    await mongoose.disconnect();
  }
});
