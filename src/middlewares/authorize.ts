import type { RequestHandler } from "express";

import type {
  UserRole,
  AuthenticatedUser,
} from "../types/auth.js";

export const authorize = (
  ...allowedRoles: UserRole[]
): RequestHandler => {
  return (req, res, next) => {
    const user = res.locals.authUser as
      | AuthenticatedUser
      | undefined;

    if (!user) {
      res.status(401).json({
        success: false,
        message: "Authentication required",
      });
      return;
    }

    if (!allowedRoles.includes(user.role)) {
      res.status(403).json({
        success: false,
        message: "Access forbidden",
      });
      return;
    }

    next();
  };
};

// Separate seller privilege guard: suspended/pending sellers retain buyer access.
export const requireApprovedSeller: RequestHandler = (req, res, next) => {
  const user = res.locals.authUser as AuthenticatedUser | undefined;

  if (!user) {
    res.status(401).json({ success: false, message: "Authentication required" });
    return;
  }

  if (user.role !== "seller" || user.sellerStatus !== "approved" || user.sellerSuspended) {
    res.status(403).json({ success: false, message: "Approved, active seller required" });
    return;
  }

  next();
};
