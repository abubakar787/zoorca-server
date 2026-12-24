
import Stripe from "stripe";
import { getPaymentConfig } from "../../config/payment-env.js";
import { createHash } from "node:crypto";

import type {
  GatewayEvidence,
  PaymentGateway,
  PaymentRequest,
} from "./payment.interface.js";

// ==================================================
// Stripe Checkout URL Validation
// ==================================================

// Only trusted Stripe-hosted HTTPS checkout URLs
// are allowed to be returned to the client.

export const safeStripeCheckoutUrl = (
  value: string | null
): string | null => {
  if (!value) return null;

  try {
    const url = new URL(value);

    const isValid =
      url.protocol === "https:" &&
      url.hostname === "checkout.stripe.com" &&
      !url.username &&
      !url.password &&
      !url.port;

    return isValid ? value : null;
  } catch {
    return null;
  }
};

// ==================================================
// Stripe Payment Gateway
// ==================================================

// Implements the shared PaymentGateway interface.
// Other providers, such as SSLCOMMERZ, can implement
// the same interface independently.

export class StripePaymentGateway implements PaymentGateway {
  readonly name = "stripe" as const;

  private readonly stripe: Stripe;
  private readonly signingSecret: string;

  // ================================================
  // 1. Initialize Stripe SDK
  // ================================================

  constructor() {
    const config = getPaymentConfig();

    this.stripe = new Stripe(config.STRIPE_SECRET_KEY, {
      timeout: 15_000,
      maxNetworkRetries: 2,
    });

    this.signingSecret = config.STRIPE_WEBHOOK_SECRET;
  }

  // ================================================
  // 2. Create Checkout Session
  // ================================================

  // The attempt ID is persisted before calling Stripe.
  // Reusing the same idempotency key prevents duplicate
  // checkout sessions for identical payment requests.

  async create(
    input: PaymentRequest
  ): Promise<GatewayEvidence> {
    const metadata = {
      zoorcaAttemptId: input.attemptId,
      zoorcaOrderId: input.orderId,
    };

    const session = await this.stripe.checkout.sessions.create(
      {
        // One-time payment
        mode: "payment",

        // IMPORTANT:
        // Disable Managed Payments for this session.
        // Managed Payments conflicts with
        // allowed_payment_method_types.
        managed_payments: {
          enabled: false,
        },

        // Allow eligible card payment methods only.
        allowed_payment_method_types: ["card"],

        // Preserve the exact BDT amount.
        adaptive_pricing: {
          enabled: false,
        },

        // Product and pricing information
        line_items: [
          {
            quantity: 1,
            price_data: {
              currency: "bdt",
              unit_amount: input.amountMinor,
              product_data: {
                name: input.title,
              },
            },
          },
        ],

        // Link Stripe checkout to the internal order
        client_reference_id: input.orderId,

        metadata,

        // Capture payment automatically
        payment_intent_data: {
          metadata,
          capture_method: "automatic",
        },

        // Redirect URLs
        success_url: input.successUrl,
        cancel_url: input.cancelUrl,

        // Convert JavaScript milliseconds to Unix seconds
        expires_at: Math.floor(
          input.expiresAt.getTime() / 1000
        ),

        // Prevent unexpected changes to the order amount
        allow_promotion_codes: false,

        automatic_tax: {
          enabled: false,
        },
      },
      {
        // Prevent duplicate checkout session creation
        idempotencyKey:
          "zoorca-checkout-" + input.attemptId,
      }
    );

    // Retrieve authoritative payment information
    return this.retrieve(session.id);
  }

  // ================================================
  // 3. Retrieve and Verify Payment
  // ================================================

  // Never trust a browser redirect or webhook payload
  // alone as proof that a payment has succeeded.
  //
  // Retrieve current payment information directly
  // from Stripe before updating the database.

  async retrieve(
    sessionId: string
  ): Promise<GatewayEvidence> {
    // This implementation accepts sandbox sessions only.
    if (!/^cs_test_[A-Za-z0-9]+$/.test(sessionId)) {
      throw new Error("Invalid Stripe sandbox session ID");
    }

    const s = await this.stripe.checkout.sessions.retrieve(
      sessionId,
      {
        expand: ["payment_intent.latest_charge"],
      }
    );

    // Extract the expanded PaymentIntent
    const pi =
      s.payment_intent &&
      typeof s.payment_intent !== "string"
        ? s.payment_intent
        : null;

    // Extract the expanded Charge
    const charge =
      pi?.latest_charge &&
      typeof pi.latest_charge !== "string"
        ? pi.latest_charge
        : null;

    const total = s.amount_total;

    // ==============================================
    // Verify Successful Payment Capture
    // ==============================================

    // Validate the checkout session, PaymentIntent,
    // Charge, exact amount, currency and order identity.

    const captured =
      s.mode === "payment" &&
      s.status === "complete" &&
      s.payment_status === "paid" &&
      s.livemode === false &&
      !!pi &&
      pi.livemode === false &&
      pi.status === "succeeded" &&
      pi.amount === total &&
      pi.amount_received === total &&
      pi.currency === s.currency &&
      pi.metadata.zoorcaAttemptId ===
        s.metadata?.zoorcaAttemptId &&
      pi.metadata.zoorcaOrderId ===
        s.metadata?.zoorcaOrderId &&
      !!charge &&
      charge.livemode === false &&
      charge.paid &&
      charge.captured &&
      !charge.refunded &&
      !charge.disputed &&
      charge.amount_refunded === 0 &&
      charge.amount_captured === total &&
      charge.currency === s.currency;

    // ==============================================
    // Verify Safe Payment Expiration
    // ==============================================

    // Release order reservations only when Stripe
    // confirms that the session expired without payment.

    const safelyExpired =
      s.mode === "payment" &&
      s.livemode === false &&
      s.status === "expired" &&
      s.payment_status === "unpaid" &&
      (
        s.payment_intent === null ||
        (
          !!pi &&
          pi.status === "canceled" &&
          pi.amount_received === 0
        )
      );

    // ==============================================
    // Normalize Provider Response
    // ==============================================

    // Convert Stripe-specific fields into our shared
    // GatewayEvidence format.

    return {
      provider: this.name,

      sandbox:
        s.livemode === false &&
        s.id.startsWith("cs_test_"),

      sessionId: s.id,

      attemptId:
        s.metadata?.zoorcaAttemptId ?? null,

      orderId:
        s.metadata?.zoorcaOrderId ?? null,

      referenceId: s.client_reference_id,

      amountMinor: total,

      currency:
        s.currency?.toUpperCase() ?? null,

      // Normalize Stripe status to our gateway status.
      // Unrecognized provider statuses remain unknown.
      state:
        s.status === "open"
          ? "open"
          : s.status === "complete"
            ? "complete"
            : s.status === "expired"
              ? "expired"
              : "unknown",

      paymentState:
        s.payment_status === "paid"
          ? "paid"
          : s.payment_status === "unpaid"
            ? "unpaid"
            : "unknown",

      gatewayPaymentId:
        pi?.id ??
        (
          typeof s.payment_intent === "string"
            ? s.payment_intent
            : null
        ),

      captured,

      safelyExpired,

      checkoutUrl: safeStripeCheckoutUrl(s.url),
    };
  }

  // ================================================
  // 4. Expire Checkout Session
  // ================================================

  async expire(
    sessionId: string
  ): Promise<GatewayEvidence> {
    const before = await this.retrieve(sessionId);

    // Only open sessions can be expired.
    if (before.state === "open") {
      try {
        await this.stripe.checkout.sessions.expire(
          sessionId,
          {},
          {
            idempotencyKey:
              "zoorca-expire-" + sessionId,
          }
        );
      } catch {
        // Payment and expiry requests may race.
        // Retrieve the current provider state instead
        // of assuming expiration succeeded or failed.
      }
    }

    // Always confirm the final state from Stripe.
    return this.retrieve(sessionId);
  }

  // ================================================
  // 5. Verify Stripe Webhook Signature
  // ================================================

  verifyWebhook(
    rawBody: Buffer,
    signature: string
  ): {
    eventId: string;
    eventType: string;
    sessionId: string | null;
  } {
    // Verify signature and timestamp using the original
    // request bytes, not a JSON-parsed request body.

   // Temporary diagnostic: compare server configuration
// without exposing the actual signing secret.
console.log(
  "SERVER WEBHOOK FINGERPRINT:",
  createHash("sha256")
    .update(this.signingSecret)
    .digest("hex")
    .slice(0, 12)
);

// Verify the original Stripe webhook signature.
const event = this.stripe.webhooks.constructEvent(
  rawBody,
  signature,
  this.signingSecret
);

    // Reject live events in the sandbox implementation.
    if (event.livemode) {
      throw new Error("Live event is not accepted");
    }

    // Only process supported checkout lifecycle events.
    const accepted = new Set([
      "checkout.session.completed",
      "checkout.session.async_payment_succeeded",
      "checkout.session.async_payment_failed",
      "checkout.session.expired",
    ]);

    // Ignore valid but unsupported event types.
    if (!accepted.has(event.type)) {
      return {
        eventId: event.id,
        eventType: event.type,
        sessionId: null,
      };
    }

    const object =
      event.data.object as Stripe.Checkout.Session;

    // Return only the information required
    // for server-side payment reconciliation.

    return {
      eventId: event.id,
      eventType: event.type,
      sessionId: object.id,
    };
  }
}
