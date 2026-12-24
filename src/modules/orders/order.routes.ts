import { Router } from "express";
import type { Request, Response, RequestHandler } from "express";
import { z } from "zod";
import { authorize, requireApprovedSeller } from "../../middlewares/authorize.js";
import type { AuthenticatedUser } from "../../types/auth.js";
import { OrderError, OrderService as Service } from "./order.service.js";
import { checkoutSchema, orderId, orderQuerySchema, adminOrderQuerySchema, emptyActionSchema } from "./order.validation.js";

const user = (res: Response) => res.locals.authUser as AuthenticatedUser;
const parse = <T>(schema: z.ZodType<T>, input: unknown): T => {
  const result = schema.safeParse(input);
  if (!result.success) throw new OrderError(400, "Invalid order data: " + result.error.issues
    .map(issue => issue.path.join(".") || "request").slice(0, 8).join(", "));
  return result.data;
};
const id = (req: Request) => parse(orderId, req.params.id);
const actionBody = (req: Request) => parse(emptyActionSchema, req.body);
const run = (handler: (req: Request, res: Response) => Promise<void>): RequestHandler =>
  async (req, res) => {
    try { await handler(req, res); }
    catch (error) {
      if (error instanceof OrderError) {
        res.status(error.status).json({ success: false, message: error.message });
        return;
      }
      console.error("Order request failed", { name: error instanceof Error ? error.name : "UnknownError" });
      res.status(500).json({ success: false, message: "Order request failed" });
    }
  };
const noCache: RequestHandler = (_req, res, next) => {
  res.setHeader("Cache-Control", "private, no-store");
  next();
};

export const createOrderRoutes = (authenticate: RequestHandler) => {
  const router = Router();
  router.use(noCache, authenticate);

  router.post("/", authorize("buyer", "seller"), run(async (req, res) => {
    const result = await Service.checkout(user(res).id, parse(checkoutSchema, req.body));
    res.status(result.created ? 201 : 200).json({ success: true, ...result });
  }));
  router.get("/me", authorize("buyer", "seller"), run(async (req, res) => {
    res.json({ success: true, ...await Service.list({ kind: "buyer", id: user(res).id }, parse(orderQuerySchema, req.query)) });
  }));
  router.get("/:id/receipt", run(async (req, res) => {
    res.json({ success: true, data: await Service.receipt(user(res).id, user(res).role, id(req)) });
  }));
  router.patch("/:id/cancel", authorize("buyer", "seller"), run(async (req, res) => {
    actionBody(req);
    res.json({ success: true, data: await Service.cancel(user(res).id, id(req)) });
  }));
  router.patch("/:id/deliver", authorize("buyer", "seller"), run(async (req, res) => {
    actionBody(req);
    res.json({ success: true, data: await Service.transition(user(res).id, id(req), "deliver") });
  }));
  router.get("/:id", run(async (req, res) => {
    res.json({ success: true, data: await Service.detail(user(res).id, user(res).role, id(req)) });
  }));
  return router;
};

export const createSellerSalesRoutes = (authenticate: RequestHandler) => {
  const router = Router();
  router.use(noCache, authenticate, requireApprovedSeller);
  router.get("/", run(async (req, res) => {
    res.json({ success: true, ...await Service.list({ kind: "seller", id: user(res).id }, parse(orderQuerySchema, req.query)) });
  }));
  router.patch("/:id/ship", run(async (req, res) => {
    actionBody(req);
    res.json({ success: true, data: await Service.transition(user(res).id, id(req), "ship") });
  }));
  return router;
};

export const createAdminOrderRoutes = (authenticate: RequestHandler) => {
  const router = Router();
  router.use(noCache, authenticate, authorize("admin"));
  router.get("/", run(async (req, res) => {
    res.json({ success: true, ...await Service.list({ kind: "admin" }, parse(adminOrderQuerySchema, req.query)) });
  }));
  router.get("/:id", run(async (req, res) => {
    res.json({ success: true, data: await Service.detail(user(res).id, user(res).role, id(req)) });
  }));
  router.patch("/:id/expire", run(async (req, res) => {
    actionBody(req);
    res.json({ success: true, data: await Service.expire(user(res).id, id(req)) });
  }));
  return router;
};
