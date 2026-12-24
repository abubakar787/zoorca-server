import type { PasswordRecoveryConfig } from "../../config/password-recovery-env.js";
import { validRecoveryEmail } from "../../config/password-recovery-env.js";

export const RESET_PASSWORD_EXPIRY_SECONDS = 15 * 60;

export function maySendPasswordReset(
  config: PasswordRecoveryConfig,
  email: string,
  credentialAccount: boolean,
  banned: boolean,
): boolean {
  return credentialAccount && !banned && validRecoveryEmail(email) &&
    (!config.testRecipient || config.testRecipient === email.toLowerCase());
}

export function buildResetLink(config: PasswordRecoveryConfig, token: string): string {
  if (!/^[A-Za-z0-9_-]{8,512}$/.test(token)) {
    throw new Error("Invalid recovery token");
  }
  // Fragment is not sent to the frontend HTTP server or included in referrers.
  // The reset UI reads it, clears it from the URL, and submits it to Better Auth.
  const url = new URL(config.resetPage);
  url.hash = new URLSearchParams({ token }).toString();
  return url.toString();
}

export async function sendPasswordResetEmail(
  config: PasswordRecoveryConfig,
  email: string,
  token: string,
  request: typeof fetch = fetch,
): Promise<void> {
  if (!validRecoveryEmail(email) ||
      (config.testRecipient && config.testRecipient !== email.toLowerCase())) {
    throw new Error("Recipient not permitted");
  }
  const link = buildResetLink(config, token);
  const response = await request("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      "Content-Type": "application/json",
    },
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({
      from: `ZOORCA <${config.from}>`,
      to: [email],
      subject: "Reset your ZOORCA password",
      text: [
        "A password reset was requested for your ZOORCA account.",
        "",
        link,
        "",
        "This link expires in 15 minutes. If you did not request a reset, ignore this email.",
        "Never share this link, token, or password.",
      ].join("\n"),
    }),
  });
  // Never log provider responses: they can contain addresses or sensitive information.
  await response.body?.cancel().catch(() => {});
  if (!response.ok) throw new Error("Email provider did not accept the request");
}
