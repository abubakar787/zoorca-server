// The domain service depends on this small contract, not on Stripe's SDK types.
// SSLCOMMERZ can implement the same adapter in the next phase.
export type PaymentProviderName = "stripe" | "sslcommerz";
export type GatewayState = "open" | "complete" | "expired" | "unknown";
export interface PaymentRequest {
  attemptId: string;
  orderId: string;
  title: string;
  amountMinor: number;
  currency: "BDT";
  expiresAt: Date;
  successUrl: string;
  cancelUrl: string;
}
export interface GatewayEvidence {
  provider: PaymentProviderName;
  sandbox: boolean;
  sessionId: string;
  attemptId: string | null;
  orderId: string | null;
  referenceId: string | null;
  amountMinor: number | null;
  currency: string | null;
  state: GatewayState;
  paymentState: "paid" | "unpaid" | "unknown";
  gatewayPaymentId: string | null;
  // True only when server-side provider retrieval confirms exact captured funds.
  // Never infer settlement from redirect, event payload, or client input.
  captured: boolean;
  safelyExpired: boolean;
  checkoutUrl: string | null;
}
export interface PaymentGateway {
  readonly name: PaymentProviderName;
  create(input: PaymentRequest): Promise<GatewayEvidence>;
  retrieve(sessionId: string): Promise<GatewayEvidence>;
  expire(sessionId: string): Promise<GatewayEvidence>;
}
