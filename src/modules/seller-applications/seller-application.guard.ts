import type { RequestHandler } from "express";
import type { AuthenticatedUser } from "../../types/auth.js";

// Applicants may be buyers (including rejected applicants), or sellers whose
// current approval is pending/rejected. Approved/suspended sellers cannot reapply
// to bypass their existing state; admins cannot use this endpoint.
export const canApply = (user: {
  role: unknown; sellerStatus?: unknown; sellerSuspended?: boolean; isBanned?: boolean;
}): boolean => {
  if (user.isBanned === true || user.sellerSuspended === true) return false;
  return user.role === "buyer" ||
    (user.role === "seller" && ["pending", "rejected"].includes(String(user.sellerStatus)));
};

export const requireSellerApplicant: RequestHandler = (_req, res, next) => {
  const user = res.locals.authUser as AuthenticatedUser | undefined;
  if (!user) {
    res.status(401).json({ success: false, message: "Authentication required" });
    return;
  }
  if (!canApply(user)) {
    res.status(403).json({ success: false, message: "Account is not eligible to apply" });
    return;
  }
  next();
};
