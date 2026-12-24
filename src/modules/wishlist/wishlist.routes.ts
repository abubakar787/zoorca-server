import { Router } from "express";
import type { Request, Response, RequestHandler } from "express";
import { z } from "zod";
import { authorize } from "../../middlewares/authorize.js";
import type { AuthenticatedUser } from "../../types/auth.js";
import { WishlistError, WishlistService as Service } from "./wishlist.service.js";
import { noFields, wishlistListingId, wishlistQuery } from "./wishlist.validation.js";

const actor = (res: Response) => (res.locals.authUser as AuthenticatedUser).id;
const parse = <T>(schema: z.ZodType<T>, value: unknown): T => {
  const result = schema.safeParse(value);
  if (!result.success) throw new WishlistError(400, "Invalid wishlist request");
  return result.data;
};
const run = (handler: (req: Request, res: Response) => Promise<void>): RequestHandler =>
  async (req, res) => {
    try { await handler(req, res); }
    catch (error) {
      if(error instanceof WishlistError) {
        res.status(error.status).json({ success: false, message: error.message });
        return;
      }
      console.error("Wishlist request failed", {name: error instanceof Error ? error.name : "UnknownError"});
      res.status(500).json({ success: false, message: "Wishlist request failed" });
    }
  };
const validateMutation = (req: Request) => {
  parse(noFields, req.query);
  parse(noFields, req.body ?? {});
  return parse(wishlistListingId, req.params.listingId);
};

export const createWishlistRoutes = (authenticate: RequestHandler) => {
  const router = Router();
  router.use((_req, res, next) => { res.setHeader("Cache-Control", "private, no-store"); next(); });
  // Seller status is irrelevant to buyer actions; even pending/suspended
  // non-banned sellers retain buyer access. Admin is not a buying role.
  router.use(authenticate, authorize("buyer", "seller"));
  router.get("/", run(async (req, res) => {
    res.json({ success: true, ...await Service.list(actor(res), parse(wishlistQuery, req.query)) });
  }));
  router.get("/count", run(async (req, res) => {
    parse(noFields, req.query);
    res.json({ success: true, data: await Service.count(actor(res)) });
  }));
  router.get("/:listingId", run(async (req, res) => {
    parse(noFields, req.query);
    res.json({ success: true, data: await Service.getState(actor(res), parse(wishlistListingId, req.params.listingId)) });
  }));
  router.put("/:listingId", run(async (req, res) => {
    res.json({ success: true, data: await Service.save(actor(res), validateMutation(req)) });
  }));
  router.delete("/:listingId", run(async (req, res) => {
    res.json({ success: true, data: await Service.remove(actor(res), validateMutation(req)) });
  }));
  return router;
};
