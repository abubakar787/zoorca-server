import express from "express";
import cors from "cors";
import helmet from "helmet";
import { toNodeHandler } from "better-auth/node";

import { env } from "./config/env.js";
import { isDatabaseConnected } from "./config/database.js";
import { errorHandler } from "./middlewares/errorHandler.js";

import type { Auth } from "./lib/auth.js";

import { createAuthenticate } from "./middlewares/authenticate.js";
import { authorize, requireApprovedSeller } from "./middlewares/authorize.js";

import {
  createUserRoutes,
  createAdminUserRoutes,
  createAdminSellerRoutes,
} from "./modules/users/user.routes.js";


export const createApp = (auth: Auth) => {
  const app = express();

  const authenticate = createAuthenticate(auth);

  // Global middlewares
  app.use(helmet());

  app.use(
    cors({
      origin: env.CLIENT_URL,
      credentials: true,
    })
  );

  // Better Auth routes
  app.all("/api/auth/*splat", toNodeHandler(auth));

  // Body parser
  app.use(express.json({ limit: "1mb" }));

  // Root route
  app.get("/", (req, res) => {
    res.status(200).json({
      success: true,
      message: "Welcome to Zoorca Fashion & Footwear API",
    });
  });

  // Health check
  app.get("/api/health", (req, res) => {
    res.status(200).json({
      success: true,
      status: "healthy",
      uptime: process.uptime(),
    });
  });

  // Database readiness
  app.get("/api/ready", (req, res) => {
    const connected = isDatabaseConnected();

    res.status(connected ? 200 : 503).json({
      success: connected,
      database: connected ? "connected" : "disconnected",
    });
  });

  // API version
  app.get("/api/v1", (req, res) => {
    res.status(200).json({
      success: true,
      message: "Zoorca API Version 1",
    });
  });
// Authenticated user route
app.get("/api/v1/auth/me", authenticate, (req, res) => {
  res.status(200).json({
    success: true,
    user: res.locals.authUser,
  });
});

// Seller-only route
app.get(
  "/api/v1/seller/check",
  authenticate,
  requireApprovedSeller,
  (req, res) => {
    res.status(200).json({
      success: true,
      message: "Seller access granted",
    });
  }
);

// Admin-only route
app.get(
  "/api/v1/admin/check",
  authenticate,
  authorize("admin"),
  (req, res) => {
    res.status(200).json({
      success: true,
      message: "Admin access granted",
    });
  }
);

// User management routes
app.use(
  "/api/v1/users",
  createUserRoutes(authenticate)
);

// Admin user management routes
app.use(
  "/api/v1/admin/users",
  createAdminUserRoutes(authenticate)
);
app.use(
  "/api/v1/admin/sellers",
  createAdminSellerRoutes(authenticate)
);

  //404 Not found middleware
  app.use((req, res) => {
    res.status(404).json({
      success: false,
      message: "Route not found",
    });
  });

  // Global error handler
  app.use(errorHandler);

  return app;
};