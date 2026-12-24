import { Router } from "express";
import type { Request, Response, RequestHandler } from "express";
import { z } from "zod";
import type { AuthenticatedUser } from "../../types/auth.js";
import { authorize, requireApprovedSeller } from "../../middlewares/authorize.js";
import { StripePaymentGateway } from "../../integrations/payments/stripe.provider.js";
import { PaymentError } from "./payment.types.js";
import { PaymentService } from "./payment.service.js";
import { actionSchema, initiateSchema, orderIdSchema, paymentQuerySchema } from "./payment.validation.js";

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

export const createPaymentRoutes = (authenticate: RequestHandler) => {
  const router = Router();
  router.use(noCache);
  // Demo redirect only. No order status is set or asserted here.
  router.get("/result", (_req, res) => {
    res.json({ success: true, message: "Return to your application and check verified order/payment status. This redirect is not proof of payment." });
  });
  router.use(authenticate);
  router.get("/me", authorize("buyer", "seller"), run(async (req, res) => {
    res.json({ success: true, ...await PaymentService.list(user(res).id, "buyer", parse(paymentQuerySchema, req.query)) });
  }));
  router.get("/sales", requireApprovedSeller, run(async (req, res) => {
    res.json({ success: true, ...await PaymentService.list(user(res).id, "seller", parse(paymentQuerySchema, req.query)) });
  }));
  router.post("/:orderId/initiate", authorize("buyer", "seller"), run(async (req, res) => {
    parse(initiateSchema, req.body);
    res.json({ success: true, ...await PaymentService.initiate(user(res).id, orderId(req)) });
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
    res.json({ success: true, ...await PaymentService.list(user(res).id, "admin", parse(paymentQuerySchema, req.query)) });
  }));
  router.post("/:orderId/expire", run(async (req, res) => {
    parse(actionSchema, req.body);
    // Provider decides whether this is paid or safely expired; admin cannot
    // manually mark a payment paid/failed through this endpoint.
    res.json({ success: true, ...await PaymentService.reconcile(user(res).id, "admin", orderId(req), "cancel") });
  }));
  return router;
};
