import { Router } from "express";
import type { Request, Response, RequestHandler } from "express";
import { authorize, requireApprovedSeller } from "../../middlewares/authorize.js";
import type { AuthenticatedUser } from "../../types/auth.js";
import { ListingError, ListingService as Service } from "./listing.service.js";
import {
  listingId, createListingSchema, updateListingSchema, publicListingQuery,
  privateListingQuery, adminListingQuery, moderationSchema, featuredSchema,
} from "./listing.validation.js";
import { z } from "zod";

const actorId = (res: Response) => (res.locals.authUser as AuthenticatedUser).id;
const parse = <T>(schema: z.ZodType<T>, input: unknown): T => {
  const result = schema.safeParse(input);
  if (!result.success) throw new ListingError(400, "Invalid listing data: " + result.error.issues
    .map(issue => issue.path.join(".") || issue.message).slice(0, 8).join(", "));
  return result.data;
};
const id = (req: Request) => parse(listingId, req.params.id);
const run = (handler: (req: Request, res: Response) => Promise<void>): RequestHandler =>
  async (req, res) => {
    try { await handler(req, res); }
    catch (error) {
      if (error instanceof ListingError) {
        res.status(error.status).json({ success: false, message: error.message });
        return;
      }
      console.error("Listing request failed", { name: error instanceof Error ? error.name : "UnknownError" });
      res.status(500).json({ success: false, message: "Listing request failed" });
    }
  };
const noCache: RequestHandler = (_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
};

export const createPublicListingRoutes = () => {
  const router = Router();
  router.use(noCache);
  router.get("/", run(async (req, res) => {
    res.json({ success: true, ...await Service.list({ kind: "public" }, parse(publicListingQuery, req.query)) });
  }));
  router.get("/featured", run(async (req, res) => {
    res.json({ success: true, ...await Service.list({ kind: "public", featured: true }, parse(publicListingQuery, req.query)) });
  }));
  router.post("/:id/view", run(async (req, res) => {
    const address = req.ip ?? req.socket.remoteAddress;
    if (!address) throw new ListingError(400, "Client address unavailable");
    res.json({ success: true, data: await Service.view(id(req), address) });
  }));
  router.get("/:id", run(async (req, res) => {
    res.json({ success: true, data: await Service.detail({ kind: "public" }, id(req)) });
  }));
  return router;
};

export const createPublicSellerStoreRoutes = () => {
  const router = Router();
  router.use(noCache);
  router.get("/:id/store", run(async (req, res) => {
    const sellerId = parse(z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/), req.params.id);
    res.json({ success: true, ...await Service.store(sellerId, parse(publicListingQuery, req.query)) });
  }));
  return router;
};

export const createSellerListingRoutes = (authenticate: RequestHandler) => {
  const router = Router();
  router.use(noCache, authenticate, requireApprovedSeller);
  router.get("/", run(async (req, res) => {
    res.json({ success: true, ...await Service.list({ kind: "seller", sellerId: actorId(res) }, parse(privateListingQuery, req.query)) });
  }));
  router.get("/:id", run(async (req, res) => {
    res.json({ success: true, data: await Service.detail({ kind: "seller", sellerId: actorId(res) }, id(req)) });
  }));
  router.post("/", run(async (req, res) => {
    const data = await Service.create(actorId(res), parse(createListingSchema, req.body));
    res.status(201).json({ success: true, message: "Listing submitted for review", data });
  }));
  router.patch("/:id", run(async (req, res) => {
    res.json({ success: true, ...await Service.update(actorId(res), id(req), parse(updateListingSchema, req.body)) });
  }));
  router.delete("/:id", run(async (req, res) => {
    res.json({ success: true, ...await Service.archive(actorId(res), id(req)) });
  }));
  return router;
};

export const createAdminListingRoutes = (authenticate: RequestHandler) => {
  const router = Router();
  router.use(noCache, authenticate, authorize("admin"));
  router.get("/", run(async (req, res) => {
    res.json({ success: true, ...await Service.list({ kind: "admin" }, parse(adminListingQuery, req.query)) });
  }));
  router.get("/:id", run(async (req, res) => {
    res.json({ success: true, data: await Service.detail({ kind: "admin" }, id(req)) });
  }));
  router.patch("/:id/moderation", run(async (req, res) => {
    res.json({ success: true, ...await Service.moderate(actorId(res), id(req), parse(moderationSchema, req.body)) });
  }));
  router.patch("/:id/featured", run(async (req, res) => {
    res.json({ success: true, ...await Service.feature(actorId(res), id(req), parse(featuredSchema, req.body)) });
  }));
  return router;
};
