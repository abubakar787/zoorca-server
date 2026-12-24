export type PasswordRecoveryConfig = Readonly<{
  apiKey: string;
  from: string;
  resetPage: string;
  testRecipient: string | null;
}>;

const emailPattern = /^[^\s@<>,";:]+@[^\s@<>,";:]+\.[^\s@<>,";:]+$/;

export function validRecoveryEmail(value: string): boolean {
  return value.length <= 254 && emailPattern.test(value);
}

// Optional feature; partial configuration is an error, never a silent fallback.
export function readPasswordRecoveryConfig(
  source: Record<string, string | undefined>,
  clientUrl: string,
  nodeEnv: string,
): PasswordRecoveryConfig | null {
  const key = source.RESEND_API_KEY;
  const from = source.RESEND_FROM_EMAIL;
  const testRecipient = source.RESEND_TEST_RECIPIENT;
  if (!key && !from && !testRecipient) return null;
  if (!key || !/^re_[A-Za-z0-9_-]{8,250}$/.test(key) || !from || !validRecoveryEmail(from)) {
    throw new Error("Invalid password recovery configuration");
  }

  const client = new URL(clientUrl);
  if (client.username || client.password || client.search || client.hash || client.pathname !== "/") {
    throw new Error("Password recovery requires an exact client origin");
  }
  if (nodeEnv === "production") {
    if (client.protocol !== "https:" || from.toLowerCase().endsWith("@resend.dev") || testRecipient) {
      throw new Error("Production password recovery requires HTTPS and a verified sending domain");
    }
  } else {
    // In development/testing only an explicitly allowed, owned inbox can receive emails.
    if (client.origin !== "http://localhost:3000" ||
        !testRecipient || !validRecoveryEmail(testRecipient)) {
      throw new Error("Development password recovery requires localhost and one test recipient");
    }
  }
  return {
    apiKey: key,
    from,
    resetPage: new URL("/reset-password", client.origin).toString(),
    testRecipient: testRecipient?.toLowerCase() ?? null,
  };
}
