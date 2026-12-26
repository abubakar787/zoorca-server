import type { RequestHandler, Response } from "express";

import { UserService } from "./user.service.js";

import {
  updateProfileSchema,
  sellerBusinessSchema,
  userQuerySchema,
  userIdSchema,
  banUserSchema,
  suspendSellerSchema,
  promoteSellerSchema,
} from "./user.validation.js";

import type {
  AuthenticatedUser,
} from "../../types/auth.js";

// Get profile
const getMyProfile: RequestHandler = async (req, res) => {
  const authUser = res.locals
    .authUser as AuthenticatedUser;

  const user = await UserService.getProfile(authUser.id);

  if (!user) {
    res.status(404).json({
      success: false,
      message: "User not found",
    });
    return;
  }

  res.status(200).json({
    success: true,
    message: "Profile retrieved successfully",
    data: user,
  });
};

// Update profile
const updateMyProfile: RequestHandler = async (req, res) => {
  const authUser = res.locals
    .authUser as AuthenticatedUser;

  const parsed = updateProfileSchema.safeParse(req.body);

  if (!parsed.success) {
    res.status(400).json({
      success: false,
      message: "Invalid profile data",
      errors: parsed.error.issues.map((issue) => ({
        field: issue.path.join("."),
        message: issue.message,
      })),
    });
    return;
  }

  const user = await UserService.updateProfile(
    authUser.id,
    parsed.data
  );

  if (!user) {
    res.status(404).json({
      success: false,
      message: "User not found",
    });
    return;
  }

  res.status(200).json({
    success: true,
    message: "Profile updated successfully",
    data: user,
  });
};

// Dedicated seller business settings; no modification to reviewed application records.
const getSellerBusiness: RequestHandler = async (_req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  const actor = res.locals.authUser as AuthenticatedUser;
  const data = await UserService.getSellerBusiness(actor.id);
  if (!data) { res.status(403).json({success:false,message:"Approved active seller required"}); return; }
  res.json({success:true,data});
};
const updateSellerBusiness: RequestHandler = async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  const actor = res.locals.authUser as AuthenticatedUser;
  const parsed = sellerBusinessSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({success:false,message:"Invalid business details"}); return; }
  const data = await UserService.updateSellerBusiness(actor.id, parsed.data);
  if (!data) { res.status(403).json({success:false,message:"Approved active seller required"}); return; }
  res.json({success:true,data});
};

// Admin: Get all users
const getAllUsers: RequestHandler = async (req, res) => {
  const parsed = userQuerySchema.safeParse(req.query);

  if (!parsed.success) {
    res.status(400).json({
      success: false,
      message: "Invalid query parameters",
    });
    return;
  }

  const result = await UserService.getAllUsers(parsed.data);

  res.status(200).json({
    success: true,
    message: "Users retrieved successfully",
    ...result,
  });
};

const getUserDetails: RequestHandler = async (req, res) => {
  const id = userIdSchema.safeParse(req.params.id);
  if (!id.success) {
    res.status(400).json({ success: false, message: "Invalid user ID" });
    return;
  }

  const user = await UserService.getProfile(id.data);
  if (!user) {
    res.status(404).json({ success: false, message: "User not found" });
    return;
  }
  // Order history will be added when the Orders module is implemented.
  res.status(200).json({ success: true, data: user });
};

const getAllSellers: RequestHandler = async (req, res) => {
  const parsed = userQuerySchema.safeParse({ ...req.query, role: "seller" });
  if (!parsed.success) {
    res.status(400).json({ success: false, message: "Invalid query parameters" });
    return;
  }
  const result = await UserService.getAllUsers(parsed.data);
  res.status(200).json({ success: true, ...result });
};

const getSellerDetails: RequestHandler = async (req, res) => {
  const id = userIdSchema.safeParse(req.params.id);
  if (!id.success) {
    res.status(400).json({ success: false, message: "Invalid seller ID" });
    return;
  }
  const seller = await UserService.getProfile(id.data);
  if (!seller || seller.role !== "seller") {
    res.status(404).json({ success: false, message: "Seller not found" });
    return;
  }
  res.status(200).json({ success: true, data: seller });
};

const respondToStatusChange = (
  res: Response,
  result: Awaited<ReturnType<typeof UserService.setBan>>,
  message: string
): void => {
  if (result.kind === "notFound") {
    res.status(404).json({ success: false, message: "Account not found" });
    return;
  }
  if (result.kind === "forbidden") {
    res.status(403).json({ success: false, message: "Account state change forbidden" });
    return;
  }
  res.status(200).json({
    success: true,
    message: result.changed ? message : "Account already has requested state",
    changed: result.changed,
    data: result.data,
  });
};

const setBan: RequestHandler = async (req, res) => {
  const id = userIdSchema.safeParse(req.params.id);
  const input = banUserSchema.safeParse(req.body);
  if (!id.success || !input.success) {
    res.status(400).json({ success: false, message: "Invalid ban request" });
    return;
  }

  const actor = res.locals.authUser as AuthenticatedUser;
  const result = await UserService.setBan(actor.id, id.data, input.data);
  respondToStatusChange(res, result, input.data.isBanned ? "User banned" : "User unbanned");
};

const setSellerSuspension: RequestHandler = async (req, res) => {
  const id = userIdSchema.safeParse(req.params.id);
  const input = suspendSellerSchema.safeParse(req.body);
  if (!id.success || !input.success) {
    res.status(400).json({ success: false, message: "Invalid suspension request" });
    return;
  }
  const actor = res.locals.authUser as AuthenticatedUser;
  const result = await UserService.setSellerSuspension(actor.id, id.data, input.data);
  respondToStatusChange(res, result, input.data.sellerSuspended ? "Seller suspended" : "Seller restored");
};

const promoteSeller: RequestHandler = async (req, res) => {
  const id = userIdSchema.safeParse(req.params.id);
  const input = promoteSellerSchema.safeParse(req.body);
  if (!id.success || !input.success) {
    res.status(400).json({ success: false, message: "Invalid promotion request" }); return;
  }
  const actor = res.locals.authUser as AuthenticatedUser;
  const result = await UserService.promoteSeller(actor.id, id.data, input.data);
  respondToStatusChange(res, result, "Pending seller role enabled");
};

export const UserController = {
  promoteSeller,
  getSellerBusiness,
  updateSellerBusiness,
  getUserDetails,
  getAllSellers,
  getSellerDetails,
  setBan,
  setSellerSuspension,
  getMyProfile,
  updateMyProfile,
  getAllUsers,
};