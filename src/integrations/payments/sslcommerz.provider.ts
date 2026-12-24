import type { SslCommerzConfig } from "../../config/sslcommerz-env.js";
import type {
  GatewayEvidence, PaymentGateway, PaymentRequest,
} from "./payment.interface.js";

// Fixed sandbox host. A client or environment variable cannot select live URLs.
const ORIGIN = "https://sandbox.sslcommerz.com";
const INIT = "/gwprocess/v4/api.php";
const QUERY = "/validator/api/merchantTransIDvalidationAPI.php";
const VALIDATE = "/validator/api/validationserverAPI.php";
type Json = Record<string, unknown>;
type Transport = typeof fetch;
const record = (v: unknown): Json | null =>
  !!v && typeof v === "object" && !Array.isArray(v) ? v as Json : null;
const oid = (v: unknown): string | null =>
  typeof v === "string" && /^[a-f0-9]{24}$/.test(v) ? v : null;
const safeId = (v: unknown, max = 50): string | null =>
  typeof v === "string" && v.length <= max && /^[A-Za-z0-9_-]+$/.test(v) ? v : null;
const successful = (v: unknown) => v === "VALID" || v === "VALIDATED";
const safeRisk = (v: unknown) => v === "0" || v === 0;

// Parse decimal strings exactly into integer poisha; no floating point rounding.
export function sslAmountMinor(value: unknown): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const match = String(value).match(/^(0|[1-9]\d{0,7})(?:\.(\d{1,2}))?$/);
  if (!match) return null;
  const minor = Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  return Number.isSafeInteger(minor) ? minor : null;
}

export function safeSslCheckoutUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const u = new URL(value);
    return u.origin === ORIGIN && !u.username && !u.password && !u.port &&
      !u.hash ? value : null;
  } catch { return null; }
}

// Safe diagnostics contain fixed rule names only, never raw response values.
export function sslCaptureChecks(sessionId: string, query: Json, validation: Json) {
  const attemptId = oid(validation.tran_id);
  const orderId = oid(validation.value_b);
  const amountMinor = sslAmountMinor(validation.amount);
  const bankId = safeId(validation.bank_tran_id, 80);
  const valId = safeId(validation.val_id);
  return {
    authentication: query.APIConnect === "DONE" && validation.APIConnect === "DONE",
    status: successful(query.status) && successful(validation.status),
    session: !!safeId(sessionId) && query.sessionkey === sessionId,
    transaction: !!attemptId && query.tran_id === attemptId,
    metadata: !!attemptId && validation.value_a === attemptId && query.value_a === attemptId &&
      !!orderId && query.value_b === orderId,
    validationReference: !!valId && query.val_id === valId,
    bankReference: !!bankId && query.bank_tran_id === bankId,
    amount: amountMinor !== null && amountMinor >= 1000 && amountMinor <= 50_000_000 &&
      sslAmountMinor(query.amount) === amountMinor &&
      sslAmountMinor(query.currency_amount) === amountMinor &&
      sslAmountMinor(validation.currency_amount) === amountMinor,
    currency: query.currency_type === "BDT" && validation.currency_type === "BDT" &&
      (query.currency === undefined || query.currency === "BDT") && validation.currency === "BDT",
    risk: safeRisk(query.risk_level) && safeRisk(validation.risk_level),
  };
}

// Fail closed if required provider fields are missing or disagree. Query by
// session key first, then validate the provider-issued val_id server-to-server.
export function verifiedSslCapture(sessionId: string, query: Json, validation: Json): GatewayEvidence {
  const attemptId = oid(validation.tran_id);
  const orderId = oid(validation.value_b);
  const amountMinor = sslAmountMinor(validation.amount);
  const bankId = safeId(validation.bank_tran_id, 80);
  const captured = Object.values(sslCaptureChecks(sessionId, query, validation)).every(Boolean);

  return {
    provider: "sslcommerz", sandbox: true, sessionId, attemptId, orderId,
    referenceId: orderId, amountMinor,
    currency: validation.currency === "BDT" ? "BDT" : null,
    state: captured ? "complete" : "unknown",
    paymentState: captured ? "paid" : "unknown",
    gatewayPaymentId: captured ? bankId : null,
    captured, safelyExpired: false, checkoutUrl: null,
  };
}

// Only local test callbacks are allowed in this initial offline/sandbox phase.
// A separate public IPN endpoint will be designed and tested in the next patch.
function callbackUrl(value: string): string {
  const u = new URL(value);
  if (u.protocol !== "http:" || !["localhost", "127.0.0.1"].includes(u.hostname) ||
      u.username || u.password || u.hash || value.length > 255) {
    throw new Error("This probe accepts local HTTP return URLs only");
  }
  return value;
}

export class SslCommerzPaymentGateway implements PaymentGateway {
  readonly name = "sslcommerz" as const;
  private diagnostic = "not_checked";
  // Diagnostic only; never use this string to make payment or order decisions.
  get lastVerificationIssue(): string { return this.diagnostic; }
  private verifiedValidationId: string | null = null;
  // Only available after BOTH authenticated provider reads confirm capture.
  // Never return this value to browser clients or log it.
  get lastVerifiedValidationId(): string | null { return this.verifiedValidationId; }

  constructor(private readonly config: SslCommerzConfig,
    private readonly transport: Transport = fetch,
    private readonly ipnUrlForAttempt?: (attemptId: string) => string) {}

  // A successful response opens a session, NOT a paid order.
  // No automatic POST retry: SSLCOMMERZ idempotency has not been established.
  async create(input: PaymentRequest): Promise<GatewayEvidence> {
    if (!oid(input.attemptId) || !oid(input.orderId) ||
        input.currency !== "BDT" || !Number.isSafeInteger(input.amountMinor) ||
        input.amountMinor < 1000 || input.amountMinor > 50_000_000) {
      throw new Error("Invalid sandbox payment request");
    }
    const success = callbackUrl(input.successUrl);
    const cancel = callbackUrl(input.cancelUrl);
    const failure = new URL(cancel);
    failure.searchParams.set("outcome", "failed");
    const amount = Math.floor(input.amountMinor / 100) + "." +
      String(input.amountMinor % 100).padStart(2, "0");
    const fields = new URLSearchParams({
      store_id: this.config.storeId, store_passwd: this.config.storePassword,
      total_amount: amount, currency: "BDT", tran_id: input.attemptId,
      product_name: input.title.slice(0, 255), product_category: "Fashion",
      product_profile: "physical-goods", emi_option: "0",
      success_url: success, fail_url: callbackUrl(failure.toString()), cancel_url: cancel,
      // Synthetic data ONLY. Do not send actual buyer details to a sandbox.
      cus_name: "Sandbox Buyer", cus_email: "sandbox@example.com",
      cus_add1: "Synthetic test address", cus_city: "Dhaka", cus_postcode: "1000",
      cus_country: "Bangladesh", cus_phone: "01700000000",
      shipping_method: "NO", num_of_item: "1",
      value_a: input.attemptId, value_b: input.orderId,
    });

    if (this.ipnUrlForAttempt) {
      const ipnUrl = this.ipnUrlForAttempt(input.attemptId);
      const target = new URL(ipnUrl);
      if (target.protocol !== "https:" || target.username || target.password ||
          target.search || target.hash || ipnUrl.length > 255) {
        throw new Error("Invalid sandbox IPN destination");
      }
      fields.set("ipn_url", ipnUrl);
    }
    const body = await this.request(INIT, fields);
    const sessionId = safeId(body.sessionkey);
    const checkoutUrl = safeSslCheckoutUrl(body.GatewayPageURL);
    if (body.status !== "SUCCESS" || !sessionId || !checkoutUrl) {
      throw new Error("Sandbox initialization rejected or response incomplete; do not blindly retry");
    }
    return {
      provider: this.name, sandbox: true, sessionId, attemptId: input.attemptId,
      orderId: input.orderId, referenceId: input.orderId, amountMinor: input.amountMinor,
      currency: "BDT", state: "open", paymentState: "unpaid", gatewayPaymentId: null,
      captured: false, safelyExpired: false, checkoutUrl,
    };
  }

  async retrieve(sessionId: string): Promise<GatewayEvidence> {
    this.verifiedValidationId = null;
    if (!safeId(sessionId)) throw new Error("Invalid sandbox session identifier");
    this.diagnostic = "query_unavailable";
    const query = await this.request(QUERY, undefined, { sessionkey: sessionId });
    if (query.APIConnect !== "DONE" || query.sessionkey !== sessionId) {
      this.diagnostic = "query_authentication_or_session_not_confirmed";
      // Never guess the state when authentication or identity is uncertain.
      return this.unknown(sessionId);
    }
    if (successful(query.status)) {
      const valId = safeId(query.val_id);
      if (!valId) {
        this.diagnostic = "missing_validation_reference";
        return this.unknown(sessionId);
      }
      this.diagnostic = "validation_unavailable";
      const validation = await this.request(VALIDATE, undefined, { val_id: valId });
      const evidence = verifiedSslCapture(sessionId, query, validation);
      const failed = Object.entries(sslCaptureChecks(sessionId, query, validation))
        .filter(([, passed]) => !passed).map(([name]) => name);
      this.diagnostic = evidence.captured ? "capture_verified" : "validation_checks_failed: " + failed.join(", ");
      if (evidence.captured) this.verifiedValidationId = valId;
      return evidence;
    }
    this.diagnostic = "awaiting_verified_provider_capture";
    // FAILED/CANCELLED/EXPIRED do not prove that the whole hosted session
    // cannot accept another payment. Never release a reservation here.
    return this.unknown(sessionId);
  }

  async expire(sessionId: string): Promise<GatewayEvidence> {
    // No remote cancellation call: payment query only, fail closed.
    return this.retrieve(sessionId);
  }

  private unknown(sessionId: string): GatewayEvidence {
    return {
      provider: this.name, sandbox: true, sessionId, attemptId: null, orderId: null,
      referenceId: null, amountMinor: null, currency: null, state: "unknown",
      paymentState: "unknown", gatewayPaymentId: null, captured: false,
      safelyExpired: false, checkoutUrl: null,
    };
  }

  private async request(path: string, form?: URLSearchParams, query?: Record<string, string>): Promise<Json> {
    const url = new URL(path, ORIGIN);
    if (query) {
      for (const [name, value] of Object.entries({
        ...query, store_id: this.config.storeId,
        store_passwd: this.config.storePassword, format: "json", v: "1",
      })) url.searchParams.set(name, value);
    }
    let response: Response;
    try {
      response = await this.transport(url, {
        method: form ? "POST" : "GET",
        body: form,
        headers: form ? { "Content-Type": "application/x-www-form-urlencoded" } : undefined,
        redirect: "error", signal: AbortSignal.timeout(20_000),
      });
    } catch {
      // Never log URLs: validation requests contain store credentials.
      throw new Error("SSLCOMMERZ sandbox network request failed");
    }
    if (!response.ok) throw new Error("SSLCOMMERZ sandbox HTTP " + response.status);
    let body: unknown;
    try { body = await response.json(); }
    catch { throw new Error("SSLCOMMERZ response was not valid JSON"); }
    const result = record(body);
    if (!result) throw new Error("Unexpected SSLCOMMERZ response shape");
    return result;
  }
}
