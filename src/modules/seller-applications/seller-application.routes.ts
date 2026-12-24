import { Router } from "express";
import type { RequestHandler, Request, Response } from "express";
import { authorize } from "../../middlewares/authorize.js";
import type { AuthenticatedUser } from "../../types/auth.js";
import { requireSellerApplicant } from "./seller-application.guard.js";
import {
  applicationIdSchema, submitApplicationSchema,
  reviewApplicationSchema, listApplicationsSchema,
} from "./seller-application.validation.js";
import { ApplicationError, SellerApplicationService as Service } from "./seller-application.service.js";

const userId = (res: Response) => (res.locals.authUser as AuthenticatedUser).id;
const idFrom = (req: Request): string => {
  const result = applicationIdSchema.safeParse(req.params.id);
  if (!result.success) throw new ApplicationError(400, "Invalid application ID");
  return result.data;
};

const run = (handler: (req: Request, res: Response) => Promise<void>): RequestHandler =>
  async (req, res) => {
    res.setHeader("Cache-Control", "private, no-store");
    try {
      await handler(req, res);
    } catch (error) {
      if (error instanceof ApplicationError) {
        res.status(error.status).json({ success: false, message: error.message });
        return;
      }
      console.error("Seller application request failed", {
        name: error instanceof Error ? error.name : "UnknownError",
      });
      res.status(500).json({ success: false, message: "Seller application request failed" });
    }
  };

export const createSellerApplicationRoutes = (authenticate: RequestHandler) => {
  const router = Router();
  router.use(authenticate);
  router.post("/", requireSellerApplicant, run(async (req, res) => {
    const parsed = submitApplicationSchema.safeParse(req.body);
    if (!parsed.success) throw new ApplicationError(400, "Invalid application data");
    const data = await Service.submit(userId(res), parsed.data);
    res.status(201).json({ success: true, data });
  }));
  router.get("/me", run(async (_req, res) => {
    res.json({ success: true, data: await Service.getMine(userId(res)) });
  }));
  router.get("/:id/document", run(async (req, res) => {
    const data = await Service.getDocumentUrl(userId(res), idFrom(req), false);
    res.json({ success: true, data });
  }));
  return router;
};

export const createAdminSellerApplicationRoutes = (authenticate: RequestHandler) => {
  const router = Router();
  router.use(authenticate, authorize("admin"));
  router.get("/", run(async (req, res) => {
    const parsed = listApplicationsSchema.safeParse(req.query);
    if (!parsed.success) throw new ApplicationError(400, "Invalid query parameters");
    res.json({ success: true, ...await Service.list(parsed.data) });
  }));
  router.get("/:id", run(async (req, res) => {
    res.json({ success: true, data: await Service.getById(idFrom(req)) });
  }));
  router.get("/:id/document", run(async (req, res) => {
    res.json({ success: true, data: await Service.getDocumentUrl(userId(res), idFrom(req), true) });
  }));
  router.patch("/:id/review", run(async (req, res) => {
    const parsed = reviewApplicationSchema.safeParse(req.body);
    if (!parsed.success) throw new ApplicationError(400, "Invalid review data");
    res.json({ success: true, ...await Service.review(userId(res), idFrom(req), parsed.data) });
  }));
  return router;
};
