import type { PaymentProviderName } from "../../integrations/payments/payment.interface.js";

// The original attempt must be committed before external IO. Stripe permits
// retry within its original creation window with an identical idempotency key.
// SSLCOMMERZ permits just the caller that committed the fresh claim.
export const canStartProviderCreation = (
  provider: PaymentProviderName, isNew: boolean, deadline: Date, now: Date,
): boolean => now < deadline && (provider === "stripe" || (provider === "sslcommerz" && isNew));

export const isSupportedSslAmount = (minor: number): boolean =>
  Number.isSafeInteger(minor) && minor >= 1000 && minor <= 50_000_000;
