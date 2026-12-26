import { Router, urlencoded } from "express";
import type { Request, Response, RequestHandler } from "express";
import { z } from "zod";
import type { AuthenticatedUser } from "../../types/auth.js";
import { authorize, requireApprovedSeller } from "../../middlewares/authorize.js";
import { StripePaymentGateway } from "../../integrations/payments/stripe.provider.js";
import { sandboxPaymentsAllowed } from "../../config/hosted-demo.js";
import { getSslIpnSettings, matchSslIpnToken, parseSslIpn } from "../../config/sslcommerz-ipn.js";
import { PaymentError } from "./payment.types.js";
import { env } from "../../config/env.js";
import { paymentReturnTarget, wantsPaymentReturnHtml } from "./payment-return.js";
import { PaymentService } from "./payment.service.js";
import { refundStripeOrder } from "./refund.service.js";
import { actionSchema, initiateSchema, orderIdSchema, paymentQuerySchema, adminPaymentQuerySchema } from "./payment.validation.js";

const user = (res: Response) => res.locals.authUser as AuthenticatedUser;
const parse = <T>(schema: z.ZodType<T>, body: unknown): T => {
  const result = schema.safeParse(body);
  if (!result.success) throw new PaymentError(400, "Invalid payment request");
  return result.data;
};
const orderId = (req: Request) => parse(orderIdSchema, req.params.orderId);
const noCache: RequestHandler = (_req, res, next) => { res.setHeader("Cache-Control", "private, no-store"); next(); };
const run = (handler: (req: Request, res: Response) => Promise<void>): RequestHandler =>
  async (req, res) => {
    try { await handler(req, res); }
    catch (error) {
      if (error instanceof PaymentError) {
        res.status(error.status).json({ success: false, message: error.message });
        return;
      }
      // Never log Stripe objects, raw request bodies, checkout URLs, keys or PII.
      console.error("Payment request failed", { name: error instanceof Error ? error.name : "UnknownError" });
      res.status(500).json({ success: false, message: "Payment request failed" });
    }
  };

// Mount this exact handler with express.raw BEFORE the global JSON parser.
export const stripeWebhookHandler: RequestHandler = async (req, res) => {
  const signature = req.get("stripe-signature");
  if (!signature || !Buffer.isBuffer(req.body)) {
    res.status(400).json({ success: false, message: "Expected signed raw webhook body" });
    return;
  }
  let adapter: StripePaymentGateway;
  try { adapter = new StripePaymentGateway(); }
  catch { res.status(503).json({ success: false, message: "Stripe sandbox unavailable" }); return; }
  let event: ReturnType<StripePaymentGateway["verifyWebhook"]>;
  try { event = adapter.verifyWebhook(req.body, signature); }
  catch { res.status(400).json({ success: false, message: "Invalid Stripe webhook signature" }); return; }
  if (!event.sessionId) { res.json({ received: true }); return; }
  try {
    await PaymentService.webhook(event.sessionId, { eventId: event.eventId, eventType: event.eventType });
    res.json({ received: true });
  } catch (error) {
    // Non-2xx tells Stripe to retry transient DB/provider failures.
    console.error("Stripe webhook reconciliation failed", { name: error instanceof Error ? error.name : "UnknownError" });
    res.status(503).json({ received: false });
  }
};

// In-memory concurrency fence. In staging, also rate-limit at the reverse
// proxy and redact callback URLs in access logs. Never log token or form.
const sslInFlight = new Set<string>();
const sslIpnHandler: RequestHandler = async (req, res) => {
  if (!req.is("application/x-www-form-urlencoded")) {
    res.status(415).json({ received: false }); return;
  }
  let settings: ReturnType<typeof getSslIpnSettings>;
  try {
    if (!sandboxPaymentsAllowed()) throw new Error("Sandbox only");
    settings = getSslIpnSettings();
  } catch { res.status(503).json({ received: false }); return; }
  if (!settings) { res.status(503).json({ received: false }); return; }
  const attemptId = req.params.attemptId;
  if (typeof attemptId !== "string" || !matchSslIpnToken(settings.secret, attemptId, req.params.token)) {
    res.status(401).json({ received: false }); return;
  }
  const body = req.body as Record<string, unknown> | undefined;
  if (!body || body.tran_id !== attemptId) { res.status(400).json({ received: false }); return; }
  if (["FAILED", "CANCELLED", "EXPIRED", "UNATTEMPTED"].some(status => status === body.status)) {
    // Acknowledge non-capture notifications without changing ANY order state.
    res.json({ received: true }); return;
  }
  const parsed = parseSslIpn(body, attemptId);
  if (!parsed) { res.status(400).json({ received: false }); return; }
  if (sslInFlight.size >= 8 || sslInFlight.has(attemptId)) {
    res.status(503).json({ received: false }); return;
  }
  sslInFlight.add(attemptId);
  try {
    await PaymentService.sslIpn(parsed);
    res.json({ received: true });
  } catch (error) {
    // No raw request, checkout URL, secret, validation ID or payment data.
    res.status(error instanceof PaymentError && error.status === 400 ? 400 : 503).json({ received: false });
  } finally { sslInFlight.delete(attemptId); }
};

export const createPaymentRoutes = (authenticate: RequestHandler) => {
  const router = Router();
  router.use(noCache);
  // Both browser returns are navigation only. The body/outcome are never
  // settlement evidence. HTML clients return to the configured frontend;
  // existing JSON API clients retain their original response contract.
  const browserReturn: RequestHandler = (req, res) => {
    res.vary("Accept");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (wantsPaymentReturnHtml(req.get("accept"))) {
      const target = paymentReturnTarget(env.CLIENT_URL, req.query.orderId);
      if (!target) { res.status(503).json({ success: false, message: "Frontend return destination is not configured." }); return; }
      res.redirect(303, target);
      return;
    }
    res.json({ success: true, message: "Return received. Check the authenticated payment status. This redirect is not proof of payment." });
  };
  router.get("/result", browserReturn);
  router.get("/sslcommerz/result", browserReturn);
  router.post("/sslcommerz/result", urlencoded({ extended: false, limit: "32kb", parameterLimit: 80 }), browserReturn);
  router.post("/webhooks/sslcommerz/:attemptId/:token",
    urlencoded({ extended: false, limit: "32kb", parameterLimit: 80 }), sslIpnHandler);
  router.use(authenticate);
  router.get("/me", authorize("buyer", "seller"), run(async (req, res) => {
    res.json({ success: true, ...await PaymentService.list(user(res).id, "buyer", parse(paymentQuerySchema, req.query)) });
  }));
  router.get("/sales", requireApprovedSeller, run(async (req, res) => {
    res.json({ success: true, ...await PaymentService.list(user(res).id, "seller", parse(paymentQuerySchema, req.query)) });
  }));
  router.get("/:orderId/status", authorize("buyer", "seller"), run(async (req, res) => {
    parse(actionSchema, req.query);
    res.json({ success: true, data: await PaymentService.statusForOrder(user(res).id, orderId(req)) });
  }));
  router.post("/:orderId/initiate", authorize("buyer", "seller"), run(async (req, res) => {
    const { method } = parse(initiateSchema, req.body);
    res.json({ success: true, ...await PaymentService.initiate(user(res).id, orderId(req), method) });
  }));
  router.post("/:orderId/reconcile", authorize("buyer", "seller", "admin"), run(async (req, res) => {
    parse(actionSchema, req.body);
    res.json({ success: true, ...await PaymentService.reconcile(user(res).id, user(res).role, orderId(req), "verify") });
  }));
  router.post("/:orderId/cancel", authorize("buyer", "seller"), run(async (req, res) => {
    parse(actionSchema, req.body);
    res.json({ success: true, ...await PaymentService.reconcile(user(res).id, user(res).role, orderId(req), "cancel") });
  }));
  return router;
};
export const createAdminTransactionRoutes = (authenticate: RequestHandler) => {
  const router = Router();
  router.use(noCache, authenticate, authorize("admin"));
  router.get("/", run(async (req, res) => {
    res.json({ success: true, ...await PaymentService.list(user(res).id, "admin", parse(adminPaymentQuerySchema, req.query)) });
  }));
  // Repeating this action reconciles provider state; it cannot issue a second refund.
  router.post("/:orderId/refund", run(async (req, res) => {
    parse(actionSchema, req.body);
    parse(actionSchema, req.query);
    const result = await refundStripeOrder(user(res).id, orderId(req));
    res.status(result.refundStatus === "succeeded" ? 200 : 202).json({ success: true, data: result });
  }));
  router.post("/:orderId/expire", run(async (req, res) => {
    parse(actionSchema, req.body);
    // Provider decides whether this is paid or safely expired; admin cannot
    // manually mark a payment paid/failed through this endpoint.
    res.json({ success: true, ...await PaymentService.reconcile(user(res).id, "admin", orderId(req), "cancel") });
  }));
  return router;
};
