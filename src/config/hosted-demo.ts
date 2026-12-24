// Public deployments are assignment DEMOS, never live commerce.
// Keep the existing local sandbox behavior; hosted payments are opt-in.
export function httpsOrigin(value: string | undefined): string | null {
  try {
    const url = new URL(value ?? "");
    return url.protocol === "https:" && !url.username && !url.password &&
      !url.search && !url.hash && url.pathname === "/" ? url.origin : null;
  } catch { return null; }
}

export function isHostedDemo(raw: NodeJS.ProcessEnv = process.env): boolean {
  return raw.NODE_ENV === "production" && raw.DB_NAME === "zoorca_demo" &&
    raw.ZOORCA_HOSTED_DEMO === "true" &&
    !!httpsOrigin(raw.BETTER_AUTH_URL) && !!httpsOrigin(raw.CLIENT_URL);
}

export function sandboxPaymentsAllowed(raw: NodeJS.ProcessEnv = process.env): boolean {
  return ((raw.NODE_ENV ?? "development") === "development" && raw.DB_NAME === "zoorca_dev" && raw.VERCEL !== "1") ||
    (isHostedDemo(raw) && raw.ZOORCA_HOSTED_SANDBOX_PAYMENTS === "true");
}

export function assertHostedDeployment(raw: NodeJS.ProcessEnv = process.env): void {
  if (raw.VERCEL === "1" && !isHostedDemo(raw)) {
    throw new Error("Vercel requires a separate HTTPS zoorca_demo environment");
  }
}

export function sslReturnAllowed(value: string, raw: NodeJS.ProcessEnv = process.env): boolean {
  try {
    const u = new URL(value);
    if (u.username || u.password || u.hash || value.length > 255) return false;
    if (u.protocol === "http:" && ["localhost", "127.0.0.1"].includes(u.hostname)) {
      return !isHostedDemo(raw);
    }
    return isHostedDemo(raw) && sandboxPaymentsAllowed(raw) &&
      u.origin === httpsOrigin(raw.BETTER_AUTH_URL) &&
      u.pathname === "/api/v1/payments/sslcommerz/result";
  } catch { return false; }
}
