import { isHostedDemo, httpsOrigin } from "./hosted-demo.js";
import { createHmac, timingSafeEqual } from "node:crypto";

const oid = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{24}$/.test(value);
const hexSecret = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
export const sslIpnPath = "/api/v1/payments/webhooks/sslcommerz";

export const makeSslIpnToken = (secret: string, attemptId: string): string => {
  if (!hexSecret(secret) || !oid(attemptId)) throw new Error("Invalid SSL IPN token input");
  return createHmac("sha256", Buffer.from(secret, "hex"))
    .update("zoorca-sslcommerz-sandbox-ipn:v1:" + attemptId).digest("hex");
};

// This is a merchant-generated, attempt-specific callback capability, NOT
// a signature attributed to SSLCOMMERZ. Provider evidence is still mandatory.
export const matchSslIpnToken = (secret: string, attemptId: unknown, token: unknown): boolean =>
  hexSecret(secret) && oid(attemptId) && hexSecret(token) &&
  timingSafeEqual(Buffer.from(makeSslIpnToken(secret, attemptId), "hex"), Buffer.from(token, "hex"));

export const sslIpnBase = (value: string): string => {
  const u = new URL(value);
  if (u.protocol !== "https:" || u.username || u.password || u.port || u.search || u.hash ||
      u.pathname !== sslIpnPath || value.length + 1 + 24 + 1 + 64 > 255 ||
      !u.hostname.includes(".") || u.hostname === "localhost" ||
      /^\d+(\.\d+){3}$/.test(u.hostname)) {
    throw new Error("Invalid public sandbox IPN endpoint");
  }
  return u.toString();
};

export const getSslIpnSettings = () => {
  // Do not require settings when the merchant has not enabled the IPN phase.
  const secret = process.env.SSLCOMMERZ_IPN_SECRET;
  const publicUrl = process.env.SSLCOMMERZ_IPN_PUBLIC_URL;
  if (!secret && !publicUrl) return null;
  if (!hexSecret(secret)) throw new Error("Invalid sandbox SSLCOMMERZ_IPN_SECRET");
  const base = publicUrl ? sslIpnBase(publicUrl) : null;
  if (isHostedDemo() && base && new URL(base).origin !== httpsOrigin(process.env.BETTER_AUTH_URL)) {
    throw new Error("Hosted IPN URL must use the configured API origin");
  }
  return { secret, base };
};

export const makeSslIpnUrl = (base: string, secret: string, attemptId: string) =>
  sslIpnBase(base) + "/" + attemptId + "/" + makeSslIpnToken(secret, attemptId);

export interface SslIpnNotification {
  tranId: string;
  validationId: string;
  bankId: string;
  amount: string;
  currency: "BDT";
  storeId: string;
  orderId: string;
}

// Only a bounded set of scalar fields is used. Ignore card_no, customer data,
// and every other field. Duplicate required form fields are arrays and fail.
export const parseSslIpn = (body: unknown, attemptId: unknown): SslIpnNotification | null => {
  if (!oid(attemptId) || !body || typeof body !== "object" || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  if (b.status !== "VALID" && b.status !== "VALIDATED") return null;
  if (b.tran_id !== attemptId || b.value_a !== attemptId || !oid(b.value_b) ||
      typeof b.val_id !== "string" || !/^[A-Za-z0-9_-]{1,50}$/.test(b.val_id) ||
      typeof b.bank_tran_id !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(b.bank_tran_id) ||
      typeof b.amount !== "string" || !/^(0|[1-9]\d{0,7})(\.\d{1,2})?$/.test(b.amount) ||
      b.currency !== "BDT" || typeof b.store_id !== "string" ||
      !/^[A-Za-z0-9_-]{1,30}$/.test(b.store_id)) return null;
  return { tranId: attemptId, validationId: b.val_id, bankId: b.bank_tran_id,
    amount: b.amount, currency: "BDT", storeId: b.store_id, orderId: b.value_b };
};
