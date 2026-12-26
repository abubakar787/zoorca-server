import { Router } from "express";
import type { RequestHandler } from "express";

import { UserController } from "./user.controller.js";
import { authorize, requireApprovedSeller } from "../../middlewares/authorize.js";

export const createUserRoutes = (
  authenticate: RequestHandler
) => {
  const router = Router();

  // Keep business data on an explicitly seller-only route.
  router.get("/me/business", authenticate, requireApprovedSeller, UserController.getSellerBusiness);
  router.patch("/me/business", authenticate, requireApprovedSeller, UserController.updateSellerBusiness);

  router.get(
    "/me",
    authenticate,
    UserController.getMyProfile
  );

  router.patch(
    "/me",
    authenticate,
    UserController.updateMyProfile
  );

  return router;
};

export const createAdminUserRoutes = (authenticate: RequestHandler) => {
  const router = Router();
  router.use((_req,res,next)=>{res.setHeader("Cache-Control","private, no-store");next();}, authenticate, authorize("admin"));

  router.get("/", UserController.getAllUsers);
  router.get("/:id", UserController.getUserDetails);
  router.patch("/:id/ban", UserController.setBan);
  router.patch("/:id/promote-seller", UserController.promoteSeller);

  return router;
};

export const createAdminSellerRoutes = (authenticate: RequestHandler) => {
  const router = Router();
  router.use((_req,res,next)=>{res.setHeader("Cache-Control","private, no-store");next();}, authenticate, authorize("admin"));

  router.get("/", UserController.getAllSellers);
  router.get("/:id", UserController.getSellerDetails);
  router.patch("/:id/suspension", UserController.setSellerSuspension);

  return router;
};
