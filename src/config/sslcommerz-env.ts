import "dotenv/config";

export interface SslCommerzConfig {
  storeId: string;
  storePassword: string;
}

export function getSslCommerzConfig(): SslCommerzConfig {
  if (
    (process.env.NODE_ENV ?? "development") !== "development" ||
    process.env.DB_NAME !== "zoorca_dev"
  ) {
    throw new Error(
      "SSLCOMMERZ test requires development and zoorca_dev"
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