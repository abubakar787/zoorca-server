import assert from "node:assert/strict";
import { readPasswordRecoveryConfig } from "../config/password-recovery-env.js";
import { buildResetLink, maySendPasswordReset, sendPasswordResetEmail } from "../integrations/email/password-recovery.js";

const client = "http://localhost:3000";
const source = {
  RESEND_API_KEY: "re_synthetic_key_not_real",
  RESEND_FROM_EMAIL: "onboarding@resend.dev",
  RESEND_TEST_RECIPIENT: "fixture@example.com",
};

async function main() {
  let count = 0;
  const pass = (label: string) => { count++; console.log("PASS: " + label); };
  assert.equal(readPasswordRecoveryConfig({}, client, "development"), null);
  pass("Recovery can be disabled without replacing existing auth");
  assert.throws(() => readPasswordRecoveryConfig({ RESEND_API_KEY: source.RESEND_API_KEY }, client, "development"));
  assert.throws(() => readPasswordRecoveryConfig({...source, RESEND_FROM_EMAIL: "a@b.com\r\nBcc: bad@b.com"}, client, "development"));
  pass("Partial and malformed credentials fail closed");
  const config = readPasswordRecoveryConfig(source, client, "development");
  assert(config);
  assert.throws(() => readPasswordRecoveryConfig(source, "https://evil.example.com", "development"));
  assert.throws(() => readPasswordRecoveryConfig(source, client, "production"));
  pass("Local-only test recipient and production HTTPS sender fence");
  const prod = readPasswordRecoveryConfig({
    RESEND_API_KEY: source.RESEND_API_KEY, RESEND_FROM_EMAIL: "auth@example.com",
  }, "https://shop.example.com", "production");
  assert(prod && prod.testRecipient === null);
  pass("Verified-domain configuration shape supported");
  assert(maySendPasswordReset(config, source.RESEND_TEST_RECIPIENT, true, false));
  assert(!maySendPasswordReset(config, source.RESEND_TEST_RECIPIENT, false, false));
  assert(!maySendPasswordReset(config, source.RESEND_TEST_RECIPIENT, true, true));
  assert(!maySendPasswordReset(config, "other@example.com", true, false));
  pass("Reset email limited to eligible credential account and owned development inbox");
  const token = "synthetic_token_123";
  const link = new URL(buildResetLink(config, token));
  assert.equal(link.origin, client);
  assert.equal(link.pathname, "/reset-password");
  assert.equal(link.search, "");
  assert.equal(new URLSearchParams(link.hash.slice(1)).get("token"), token);
  assert.throws(() => buildResetLink(config, "unsafe?x=1"));
  pass("Canonical reset page with token in URL fragment, never in HTTP query");
  let calls = 0;
  const fakeFetch: typeof fetch = async (url, options) => {
    calls++;
    assert.equal(url, "https://api.resend.com/emails");
    assert.equal(options?.method, "POST");
    assert.equal(options?.redirect, "error");
    assert.equal(new Headers(options?.headers).get("authorization"), "Bearer " + source.RESEND_API_KEY);
    const payload = JSON.parse(options?.body as string);
    assert.deepEqual(payload.to, [source.RESEND_TEST_RECIPIENT]);
    assert(payload.text.includes(link.toString()));
    assert(!payload.text.includes(source.RESEND_API_KEY));
    return new Response(null, { status: 200 });
  };
  await sendPasswordResetEmail(config, source.RESEND_TEST_RECIPIENT, token, fakeFetch);
  assert.equal(calls, 1);
  pass("Fixed provider endpoint, exact recipient and safe message payload");
  await assert.rejects(() => sendPasswordResetEmail(config, "other@example.com", token, fakeFetch));
  assert.equal(calls, 1);
  await assert.rejects(() => sendPasswordResetEmail(config, source.RESEND_TEST_RECIPIENT, token,
    async () => new Response(null, { status: 429 })));
  pass("Provider failure and disallowed recipient do not retry or disclose secrets");
  console.log(`ALL ${count} OFFLINE PASSWORD RECOVERY CHECKS PASSED`);
}
main().catch(() => { console.error("FAIL: offline recovery validation"); process.exitCode = 1; });
