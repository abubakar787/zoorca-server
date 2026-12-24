import assert from "node:assert/strict";
import { readGoogleAuthConfig } from "../config/google-auth-env.js";

const clientId = "synthetic-client.apps.googleusercontent.com";
const clientSecret = "synthetic-secret-ONLY";
let checks = 0;
function test(name: string, work: () => void) {
  work();
  checks++;
  console.log("PASS: " + name);
}
test("Google can be disabled without breaking the password configuration", () => {
  assert.equal(readGoogleAuthConfig({}), null);
  assert.equal(readGoogleAuthConfig({ GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "" }), null);
});
test("Only a complete client credential pair is enabled", () => {
  assert.deepEqual(readGoogleAuthConfig({ GOOGLE_CLIENT_ID: clientId, GOOGLE_CLIENT_SECRET: clientSecret }), { clientId, clientSecret });
});
test("Partial credentials fail closed", () => {
  assert.throws(() => readGoogleAuthConfig({ GOOGLE_CLIENT_ID: clientId }), /Invalid Google OAuth/);
  assert.throws(() => readGoogleAuthConfig({ GOOGLE_CLIENT_SECRET: clientSecret }), /Invalid Google OAuth/);
});
test("Malformed credentials are rejected without echoing input", () => {
  for (const values of [
    { GOOGLE_CLIENT_ID: "synthetic.invalid", GOOGLE_CLIENT_SECRET: clientSecret },
    { GOOGLE_CLIENT_ID: clientId, GOOGLE_CLIENT_SECRET: "invalid secret" },
  ]) assert.throws(() => readGoogleAuthConfig(values), /^Error: Invalid Google OAuth configuration$/);
});
console.log("ALL " + checks + " OFFLINE GOOGLE AUTH CONFIG CHECKS PASSED");
