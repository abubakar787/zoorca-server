import "dotenv/config";
import { sandboxPaymentsAllowed } from "./hosted-demo.js";

export interface SslCommerzConfig {
  storeId: string;
  storePassword: string;
}

export function getSslCommerzConfig(): SslCommerzConfig {
  if (!sandboxPaymentsAllowed()) {
    throw new Error(
      "SSLCOMMERZ sandbox not enabled"
    );
  }

  const storeId = process.env.SSLCOMMERZ_STORE_ID?.trim();
  const storePassword = process.env.SSLCOMMERZ_STORE_PASSWORD;

  if (
    !storeId ||
    !/^[A-Za-z0-9_-]{1,30}$/.test(storeId) ||
    !storePassword ||
    storePassword.length > 30 ||
    /[\r\n]/.test(storePassword)
  ) {
    throw new Error(
      "Set valid sandbox SSLCOMMERZ_STORE_ID and SSLCOMMERZ_STORE_PASSWORD"
    );
  }

  return { storeId, storePassword };
}