import "dotenv/config";
import { createServer } from "node:http";
import { readGoogleAuthConfig } from "../config/google-auth-env.js";

// Temporary browser harness for the development project. No Google credentials
// or session tokens are rendered, persisted in browser storage, or logged.
const frontend = "http://localhost:3000";
const backend = "http://localhost:5000";
if (process.env.NODE_ENV !== undefined && process.env.NODE_ENV !== "development") throw new Error("Development only");
if (process.env.DB_NAME !== "zoorca_dev" || process.env.CLIENT_URL !== frontend ||
    process.env.BETTER_AUTH_URL !== backend) {
  throw new Error("Use zoorca_dev, CLIENT_URL=http://localhost:3000 and BETTER_AUTH_URL=http://localhost:5000");
}
if (!readGoogleAuthConfig(process.env)) throw new Error("Google OAuth credentials are not configured");

const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Zoorca Google Login Test</title><link rel="stylesheet" href="/test.css"></head>
<body><main><header>ZOORCA <span>Development</span></header>
<h1>Google sign-in test</h1>
<p>Use a Google test account that has not already registered by email/password.
Sign out of any current Zoorca session first. Never enter a Google password anywhere except Google's own page.</p>
<div class="actions">
<button id="start">Sign in with Google</button>
<button id="verify">Verify session and API</button>
<button id="logout">Sign out and verify revocation</button>
</div>
<section><h2>Verification result</h2><p id="summary" role="status">Ready</p><ol id="results"></ol></section>
<p>Voluntarily refresh this page after sign-in, then verify again before signing out. The log contains no personal data, JWTs or credentials.</p></main>
<script src="/test.js" defer></script></body></html>`;

const css = `*{box-sizing:border-box}body{background:#f5f7fa;color:#182336;font:16px/1.55 system-ui,sans-serif;margin:0}main{max-width:780px;margin:60px auto;padding:36px;background:white;border:1px solid #e0e5ed;border-radius:16px}header{font-weight:800;letter-spacing:.06em}header span{font-weight:500;color:#526174;font-size:14px;margin-left:8px}h1{font-size:32px;margin:20px 0 8px}h2{font-size:18px}.actions{display:flex;flex-wrap:wrap;gap:10px;margin:24px 0}button{padding:10px 15px;border:1px solid #d6dfe6;border-radius:8px;background:white;color:#15263a;font:inherit;font-weight:600;cursor:pointer}#start{background:#12382f;color:white;border-color:#12382f}button:disabled{opacity:.55;cursor:wait}section{padding:20px;background:#f5f8f7;border-radius:12px}li{margin:8px 0;color:#197350}.failed{color:#b42318}@media(max-width:800px){main{margin:16px;padding:22px}}`;

const js = String.raw`
const api = "http://localhost:5000";
const $ = id => document.getElementById(id);
let token = null, passes = 0, busy = false;
const clear = () => { $("results").replaceChildren(); passes = 0; $("summary").textContent = "Checking..."; };
const setBusy = value => { busy = value; for (const button of document.querySelectorAll("button")) button.disabled = value; };
const pass = text => {
  passes++;
  const li = document.createElement("li"); li.textContent = "PASS: " + text; $("results").append(li);
  $("summary").textContent = passes + " checks passed";
};
const fail = label => {
  const li = document.createElement("li"); li.className = "failed";
  li.textContent = "FAIL: " + label; $("results").append(li);
  $("summary").textContent = "Verification incomplete";
};
const request = (path, options = {}) => fetch(api + path, {
  credentials: "include", cache: "no-store", redirect: "error", ...options
});
const json = async (path, options) => {
  const res = await request(path, options);
  let body;
  try { body = await res.json(); } catch { body = null; }
  return { status: res.status, body };
};
const expect = (ok, label) => { if (!ok) throw new Error(label); pass(label); };
const post = body => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
async function signIn() {
  // Do not use a previously authenticated credential session as proof of Google login.
  const current = await json("/api/auth/get-session");
  if (current.status !== 200 || current.body?.session) throw new Error("Sign out of the existing Zoorca session before Google sign-in");
  const result = await json("/api/auth/sign-in/social", post({
    provider: "google", callbackURL: location.origin + "/?oauth=return",
    errorCallbackURL: location.origin + "/?oauth=error", disableRedirect: true
  }));
  if (result.status !== 200 || typeof result.body?.url !== "string") {
    throw new Error("Google initiation failed (HTTP " + result.status + "); check backend and Google config");
  }
  const target = new URL(result.body.url);
  if (target.origin !== "https://accounts.google.com") throw new Error("Unexpected OAuth destination");
  location.assign(target.href);
}
async function verify() {
  token = null; clear();
  const session = await json("/api/auth/get-session");
  expect(session.status === 200 && !!session.body?.session && !!session.body?.user, "Better Auth active session");
  const user = session.body.user;
  expect(user.emailVerified === true, "Google email verified");
  const accounts = await json("/api/auth/list-accounts");
  const records = Array.isArray(accounts.body) ? accounts.body : accounts.body?.accounts;
  expect(accounts.status === 200 && Array.isArray(records) && records.some(a => a.providerId === "google") &&
    !records.some(a => a.providerId === "credential"), "Google provider linked to a separate OAuth user");
  const jwt = await json("/api/auth/token");
  expect(jwt.status === 200 && typeof jwt.body?.token === "string" && jwt.body.token.split(".").length === 3, "JWT issued from authenticated session");
  token = jwt.body.token;
  const headers = { Authorization: "Bearer " + token };
  const me = await json("/api/v1/auth/me", { headers });
  expect(me.status === 200 && me.body?.user?.id === user.id && me.body.user.role === "buyer", "Protected API resolves same user with default buyer role");
  const admin = await request("/api/v1/admin/check", { headers });
  expect(admin.status === 403, "Google buyer cannot access admin");
  const seller = await request("/api/v1/seller/check", { headers });
  expect(seller.status === 403, "Google buyer cannot access approved seller operations");
  $("summary").textContent = "ALL 7 GOOGLE LOGIN CHECKS PASSED — refresh to verify again, then test logout.";
}
async function logout() {
  // A token is held only in JavaScript memory. Existing sessions can also be
  // signed out before starting the Google test, without labeling that a pass.
  if (!token) {
    const res = await request("/api/auth/sign-out", post({}));
    if (!res.ok) throw new Error("Sign-out failed (HTTP " + res.status + ")");
    clear(); $("summary").textContent = "Signed out. Start Google login now."; return;
  }
  const old = token;
  const res = await request("/api/auth/sign-out", post({}));
  if (!res.ok) throw new Error("Sign-out failed (HTTP " + res.status + ")");
  token = null;
  const session = await json("/api/auth/get-session");
  expect(session.status === 200 && !session.body?.session, "Logout clears the session");
  const denied = await request("/api/v1/auth/me", { headers: { Authorization: "Bearer " + old } });
  expect(denied.status === 401, "Previously issued JWT rejected after logout");
  $("summary").textContent = passes === 9 ? "ALL 9 GOOGLE LOGIN AND LOGOUT CHECKS PASSED" : "Logout verified, but repeat the full login verification to complete all 9 checks.";
}
async function run(action) {
  if (busy) return;
  setBusy(true);
  try { await action(); } catch (err) {
    // Error labels above intentionally contain no returned data or OAuth URL.
    fail(err instanceof Error ? err.message : "Unexpected error");
  } finally { setBusy(false); }
}
$("start").addEventListener("click", () => run(signIn));
$("verify").addEventListener("click", () => run(verify));
$("logout").addEventListener("click", () => run(logout));
const flag = new URL(location.href).searchParams.get("oauth");
if (flag) {
  history.replaceState({}, "", "/");
  if (flag === "return") run(verify);
  else { fail("OAuth flow was not completed; check Google consent settings, test user and existing email collision"); }
}
`;

const server = createServer((req, res) => {
  if (req.method !== "GET" || req.headers.host !== "localhost:3000") { res.writeHead(404).end(); return; }
  const pathname = new URL(req.url ?? "/", frontend).pathname;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src " + backend + "; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  if (pathname === "/") { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); res.end(html); }
  else if (pathname === "/test.js") { res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" }); res.end(js); }
  else if (pathname === "/test.css") { res.writeHead(200, { "Content-Type": "text/css; charset=utf-8" }); res.end(css); }
  else { res.writeHead(404).end(); }
});
server.once("error", () => {
  console.error("Google browser test could not bind localhost:3000. Stop the existing frontend and try again.");
  process.exitCode = 1;
});
server.listen(3000, "127.0.0.1", () => {
  console.log("Open http://localhost:3000 in a private browser window.");
  console.log("Google browser test is loopback-only. Ctrl+C stops it.");
});
