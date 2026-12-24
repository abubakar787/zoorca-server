import { Router } from "express";
import type { Request, Response, RequestHandler } from "express";
import { authorize } from "../../middlewares/authorize.js";
import type { AuthenticatedUser } from "../../types/auth.js";
import { CategoryError, CategoryService as Service } from "./category.service.js";
import {
  createCategorySchema, updateCategorySchema, idSchema, slugSchema,
  publicCategoryQuery, adminCategoryQuery,
} from "./category.validation.js";

const actorId = (res: Response) => (res.locals.authUser as AuthenticatedUser).id;

const idFrom = (req: Request) => {
  const parsed = idSchema.safeParse(req.params.id);
  if (!parsed.success) throw new CategoryError(400, "Invalid category ID");
  return parsed.data;
};

const run = (handler: (req: Request, res: Response) => Promise<void>): RequestHandler =>
  async (req, res) => {
    try { await handler(req, res); }
    catch (error) {
      if (error instanceof CategoryError) {
        res.status(error.status).json({ success: false, message: error.message });
        return;
      }
      console.error("Category request failed", {
        name: error instanceof Error ? error.name : "UnknownError",
      });
      res.status(500).json({ success: false, message: "Category request failed" });
    }
  };

export const createCategoryRoutes = () => {
  const router = Router();
  router.get("/", run(async (req, res) => {
    const parsed = publicCategoryQuery.safeParse(req.query);
    if (!parsed.success) throw new CategoryError(400, "Invalid query parameters");
    res.json({ success: true, ...await Service.list(parsed.data, true) });
  }));
  router.get("/:slug", run(async (req, res) => {
    const parsed = slugSchema.safeParse(req.params.slug);
    if (!parsed.success) throw new CategoryError(404, "Category not found");
    res.json({ success: true, data: await Service.getPublicBySlug(parsed.data) });
  }));
  return router;
};

export const createAdminCategoryRoutes = (authenticate: RequestHandler) => {
  const router = Router();
  router.use(authenticate, authorize("admin"));
  router.use((_req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store");
    next();
  });
  router.get("/", run(async (req, res) => {
    const parsed = adminCategoryQuery.safeParse(req.query);
    if (!parsed.success) throw new CategoryError(400, "Invalid query parameters");
    res.json({ success: true, ...await Service.list(parsed.data, false) });
  }));
  router.get("/:id", run(async (req, res) => {
    res.json({ success: true, data: await Service.getById(idFrom(req)) });
  }));
  router.post("/", run(async (req, res) => {
    const parsed = createCategorySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        success: false, message: "Invalid category data",
        errors: parsed.error.issues.map((issue) => ({ field: issue.path.join("."), message: issue.message })),
      });
      return;
    }
    res.status(201).json({ success: true, data: await Service.create(actorId(res), parsed.data) });
  }));
  router.patch("/:id", run(async (req, res) => {
    const parsed = updateCategorySchema.safeParse(req.body);
    if (!parsed.success) throw new CategoryError(400, "Invalid category update");
    res.json({ success: true, ...await Service.update(actorId(res), idFrom(req), parsed.data) });
  }));
  router.delete("/:id", run(async (req, res) => {
    res.json({ success: true, data: await Service.remove(actorId(res), idFrom(req)) });
  }));
  return router;
};
