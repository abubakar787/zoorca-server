// Optional until a complete Google OAuth configuration is supplied.
// No OAuth secret is returned by public APIs or included in a frontend bundle.
export interface GoogleAuthConfig {
  clientId: string;
  clientSecret: string;
}
export function readGoogleAuthConfig(
  source: Record<string, string | undefined>,
): GoogleAuthConfig | null {
  const clientId = source.GOOGLE_CLIENT_ID?.trim();
  const clientSecret = source.GOOGLE_CLIENT_SECRET?.trim();
  if (!clientId && !clientSecret) return null;
  if (!clientId || !/^[a-zA-Z0-9_-]+\.apps\.googleusercontent\.com$/.test(clientId) ||
      !clientSecret || /\s/.test(clientSecret) || clientSecret.length > 512) {
    throw new Error("Invalid Google OAuth configuration");
  }
  return { clientId, clientSecret };
}
