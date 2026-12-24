import "dotenv/config";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import mongoose from "mongoose";
import { env } from "../config/env.js";
import { connectDB } from "../config/database.js";
import { readPasswordRecoveryConfig } from "../config/password-recovery-env.js";

const FRONTEND = "http://localhost:3000";
const BACKEND = "http://localhost:5000";
type CookieJar = Map<string, string>;
type Result = { status: number; data: any };
const randomPassword = () => randomBytes(24).toString("base64url") + "!aA1";

async function call(path: string, jar: CookieJar, body?: object, jwt?: string): Promise<Result> {
  const headers: Record<string, string> = { Origin: FRONTEND };
  if (jar.size) headers.Cookie = [...jar].map(([key, val]) => key + "=" + val).join("; ");
  if (jwt) headers.Authorization = "Bearer " + jwt;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(BACKEND + path, {
    method: body === undefined ? "GET" : "POST",
    redirect: "error", headers, signal: AbortSignal.timeout(20_000),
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
  return { status: res.status, data: await res.json().catch(() => null) };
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

let stage = "safe development configuration";
let counter = 0;
const pass = (label: string) => { counter++; console.log("PASS: " + label); };
async function main() {
  if (env.NODE_ENV !== "development" || env.DB_NAME !== "zoorca_dev" ||
      env.CLIENT_URL !== FRONTEND || env.BETTER_AUTH_URL !== BACKEND) throw Error("Development only");
  const cfg = readPasswordRecoveryConfig(process.env, env.CLIENT_URL, env.NODE_ENV);
  assert(cfg?.testRecipient);
  const email = cfg.testRecipient;
  assert.equal((await call("/api/health", new Map())).status, 200);
  await connectDB();
  assert.equal(mongoose.connection.name, "zoorca_dev");
  const existing = await mongoose.connection.getClient().db(env.DB_NAME).collection("user").findOne({email});
  await mongoose.disconnect();
  if (existing) {
    console.error("The allowed inbox is already registered. Choose a different owned, unused test inbox; no password was changed.");
    throw Error("Existing account");
  }
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(3000, "127.0.0.1", resolve);
  });
  const original = randomPassword(), reset = randomPassword(), changed = randomPassword();
  const first: CookieJar = new Map(), second: CookieJar = new Map(), guest: CookieJar = new Map();
  stage = "create disposable credential account";
  assert.equal((await api("sign-up/email", first, {name:"TEST Password Recovery", email, password:original})).status, 200);
  const oldJWT1 = await checkJWT(first);
  assert.equal((await api("sign-in/email", second, {email, password:original})).status, 200);
  const oldJWT2 = await checkJWT(second);
  pass("New isolated password account and two independent active JWT sessions");

  stage = "request guard and neutral response";
  const invalidRedirect = await api("request-password-reset", guest, { email, redirectTo:"https://example.invalid/reset-password" });
  assert.equal(invalidRedirect.status, 400);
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
  console.log("Synthetic credential account retained. No existing accounts were modified.");
}
main().catch(() => {
  console.error("FAIL: " + stage + ". No secrets logged. A synthetic account may be retained.");
  process.exitCode = 1;
}).finally(async () => {
  if (server.listening) server.close();
  if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
});
