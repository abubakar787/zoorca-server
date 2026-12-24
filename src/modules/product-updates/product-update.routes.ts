import { Router } from "express";
import type { Request, Response, RequestHandler } from "express";
import { z } from "zod";
import { authorize } from "../../middlewares/authorize.js";
import type { AuthenticatedUser } from "../../types/auth.js";
import { ProductUpdateError, ProductUpdateService as Service } from "./product-update.service.js";
import { adminProductUpdateQuery, createProductUpdateSchema, patchProductUpdateSchema, updateId } from "./product-update.validation.js";

const actor = (res: Response) => (res.locals.authUser as AuthenticatedUser).id;
const parse = <T>(schema: z.ZodType<T>, value: unknown): T => {
  const result = schema.safeParse(value);
  if (!result.success) throw new ProductUpdateError(400, "Invalid announcement data");
  return result.data;
};
const noCache: RequestHandler = (_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
};
const run = (handler: (req: Request, res: Response) => Promise<void>): RequestHandler =>
  async (req, res) => {
    try { await handler(req, res); }
    catch (error) {
      if (error instanceof ProductUpdateError) {
        res.status(error.status).json({ success: false, message: error.message });
        return;
      }
      console.error("Product update request failed", { name: error instanceof Error ? error.name : "UnknownError" });
      res.status(500).json({ success: false, message: "Product update request failed" });
    }
  };

export const createPublicProductUpdateRoutes = () => {
  const router = Router();
  router.use(noCache);
  router.get("/", run(async (req, res) => {
    parse(z.strictObject({}), req.query);
    res.json({ success: true, ...await Service.publicFeed() });
  }));
  return router;
};

export const createAdminProductUpdateRoutes = (authenticate: RequestHandler) => {
  const router = Router();
  router.use(noCache, authenticate, authorize("admin"));
  router.get("/", run(async (req, res) => {
    res.json({ success: true, ...await Service.adminList(parse(adminProductUpdateQuery, req.query)) });
  }));
  router.get("/:id", run(async (req, res) => {
    res.json({ success: true, data: await Service.adminDetail(parse(updateId, req.params.id)) });
  }));
  router.post("/", run(async (req, res) => {
    res.status(201).json({ success: true, data: await Service.create(actor(res), parse(createProductUpdateSchema, req.body)) });
  }));
  router.patch("/:id", run(async (req, res) => {
    res.json({ success: true, data: await Service.patch(actor(res), parse(updateId, req.params.id),
      parse(patchProductUpdateSchema, req.body)) });
  }));
  return router;
};
