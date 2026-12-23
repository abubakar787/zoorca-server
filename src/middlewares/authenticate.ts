import type { RequestHandler } from "express";
import type { JWTPayload } from "jose";

import { jwtVerify, createLocalJWKSet } from "jose";
import { ObjectId } from "mongodb";
import mongoose from "mongoose";

import { env } from "../config/env.js";
import type { Auth } from "../lib/auth.js";
import { isUserRole, isSellerStatus } from "../types/auth.js";
import type { AuthenticatedUser } from "../types/auth.js";

interface SessionRecord {
  _id: ObjectId | string;
  userId: ObjectId | string;
  expiresAt: Date;
}

interface UserRecord {
  _id: ObjectId | string;
  name: string;
  email: string;
  role: string;
  isBanned?: boolean;
  sellerStatus?: unknown;
  sellerSuspended?: boolean;
}

const idCandidates = (id: string): (ObjectId | string)[] => {
  return ObjectId.isValid(id)
    ? [id, new ObjectId(id)]
    : [id];
};

export const createAuthenticate = (
  auth: Auth
): RequestHandler => {
  return async (req, res, next) => {
    const authorization = req.headers.authorization;

    const match = authorization?.match(/^Bearer\s+(\S+)$/i);

    if (!match) {
      res.status(401).json({
        success: false,
        message: "Authentication required",
      });
      return;
    }

    const token = match[1];

    try {
      const keys = await auth.api.getJwks();
      const JWKS = createLocalJWKSet(keys);

      let payload: JWTPayload;

      // Verify JWT signature and claims
      try {
        const verified = await jwtVerify(token, JWKS, {
          issuer: env.BETTER_AUTH_URL,
          audience: "zoorca-api",
          algorithms: ["EdDSA"],
          requiredClaims: ["sub", "sid", "exp"],
        });

        payload = verified.payload;
      } catch {
        res.status(401).json({
          success: false,
          message: "Invalid or expired token",
        });
        return;
      }

      const userId = payload.sub;
      const sessionId = payload.sid;

      if (
        typeof userId !== "string" ||
        typeof sessionId !== "string"
      ) {
        res.status(401).json({
          success: false,
          message: "Invalid token claims",
        });
        return;
      }

      const db = mongoose.connection
        .getClient()
        .db(env.DB_NAME);

      // Verify active session
      const session = await db
        .collection<SessionRecord>("session")
        .findOne({
          _id: { $in: idCandidates(sessionId) },
          userId: { $in: idCandidates(userId) },
          expiresAt: { $gt: new Date() },
        });

      if (!session) {
        res.status(401).json({
          success: false,
          message: "Session expired or revoked",
        });
        return;
      }

      // Find the current user
      const user = await db
        .collection<UserRecord>("user")
        .findOne(
          {
            _id: { $in: idCandidates(userId) },
          },
          {
            projection: {
              name: 1,
              email: 1,
              role: 1,
              isBanned: 1,
              sellerStatus: 1,
              sellerSuspended: 1,
            },
          }
        );

      if (!user || !isUserRole(user.role)) {
        res.status(401).json({
          success: false,
          message: "Invalid user account",
        });
        return;
      }

      // Check the current DB state, not a possibly stale JWT role or status.
      if (user.isBanned === true) {
        res.status(403).json({ success: false, message: "Account is banned" });
        return;
      }

      const authUser: AuthenticatedUser = {
        id: userId,
        name: user.name,
        email: user.email,
        role: user.role,
        sellerStatus: isSellerStatus(user.sellerStatus) ? user.sellerStatus : null,
        sellerSuspended: user.sellerSuspended === true,
      };

      res.locals.authUser = authUser;

      next();
    } catch (error) {
      next(error);
    }
  };
};