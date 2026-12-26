
import express from "express";
import cors from "cors";
import helmet from "helmet";
import { toNodeHandler } from "better-auth/node";
import { createNotificationRoutes } from "./modules/notifications/notification.routes.js";
import { createRecoveryRoutes, createAdminRecoveryRoutes } from "./modules/recovery/recovery.routes.js";
// ==================================================
// Configuration
// ==================================================

import { env } from "./config/env.js";
import { assertHostedDeployment } from "./config/hosted-demo.js";
import { createAuth } from "./lib/auth.js";
import { connectDB, isDatabaseConnected } from "./config/database.js";

// ==================================================
// Authentication and Middlewares
// ==================================================

import type { Auth } from "./lib/auth.js";

import { errorHandler } from "./middlewares/errorHandler.js";
import { createAuthenticate } from "./middlewares/authenticate.js";
import {
  authorize,
  requireApprovedSeller,
} from "./middlewares/authorize.js";

// ==================================================
// User Management Module
// ==================================================
import { createAnalyticsRoutes } from "./modules/analytics/analytics.routes.js";
import {
  createUserRoutes,
  createAdminUserRoutes,
  createAdminSellerRoutes,
} from "./modules/users/user.routes.js";

import {
  createPublicProductUpdateRoutes,
  createAdminProductUpdateRoutes,
} from "./modules/product-updates/product-update.routes.js";
// ==================================================
// Media Upload Module
// ==================================================

import { createMediaRoutes } from "./modules/media/media.routes.js";

// ==================================================
// Seller Application Module
// ==================================================

import {
  createSellerApplicationRoutes,
  createAdminSellerApplicationRoutes,
} from "./modules/seller-applications/seller-application.routes.js";

// ==================================================
// Category Management Module
// ==================================================
import { createAiRoutes } from "./modules/ai/ai.routes.js";
import {
  createCategoryRoutes,
  createAdminCategoryRoutes,
} from "./modules/categories/category.routes.js";

// ==================================================
// Product Listing Module
// ==================================================
import { createWishlistRoutes } from "./modules/wishlist/wishlist.routes.js";
import {
  createPublicListingRoutes,
  createPublicSellerStoreRoutes,
  createSellerListingRoutes,
  createAdminListingRoutes,
} from "./modules/listings/listing.routes.js";

// ==================================================
// Order Management Module
// ==================================================

import {
  createOrderRoutes,
  createSellerSalesRoutes,
  createAdminOrderRoutes,
} from "./modules/orders/order.routes.js";

// ==================================================
// Payment Management Module
// ==================================================

import {
  stripeWebhookHandler,
  createPaymentRoutes,
  createAdminTransactionRoutes,
} from "./modules/payments/payment.routes.js";

import {
  createReviewRoutes,
  createPublicSellerReviewRoutes,
  createAdminReviewRoutes,
} from "./modules/reviews/review.routes.js";
// ==================================================
// Express Application Factory
// ==================================================

export const createApp = (auth: Auth) => {
  const app = express();

  // Reusable authentication middleware
  const authenticate = createAuthenticate(auth);

  // ================================================
  // 1. Global Security Middlewares
  // ================================================

  // Adds HTTP security headers
  app.use(helmet());

  // Allows requests from the configured frontend
  app.use(
    cors({
      origin: env.CLIENT_URL,
      credentials: true,
    })
  );

  // ================================================
  // 2. Better Auth Routes
  // ================================================

  // Better Auth handles its own request processing.
  // Register before the global JSON body parser.
  app.all("/api/auth/*splat", toNodeHandler(auth));

  // ================================================
  // 3. Stripe Webhook
  // ================================================

  // IMPORTANT:
  // This route MUST appear before express.json().
  //
  // Stripe requires the original raw request body
  // to securely verify webhook signatures.
  //
  // Do not attach user authentication middleware.
  // Stripe webhook authentication uses its signature.

  app.post(
    "/api/v1/payments/webhooks/stripe",
    express.raw({
      type: "application/json",
      limit: "256kb",
    }),
    stripeWebhookHandler
  );

  // ================================================
  // 4. Global Body Parser
  // ================================================

  // Parse JSON requests for remaining API routes.
  // Keep this AFTER the Stripe webhook route.
  app.use(express.json({ limit: "1mb" }));

app.use("/api/v1/ai", createAiRoutes());
app.use("/api/v1/analytics", createAnalyticsRoutes(authenticate));
  app.use("/api/v1/notifications", createNotificationRoutes(authenticate));
  app.use("/api/v1/sales-recovery", createRecoveryRoutes(authenticate));
  app.use("/api/v1/admin/sales-recovery", createAdminRecoveryRoutes(authenticate));
  // ================================================
  // 5. System and Health Check Routes
  // ================================================
app.use("/api/v1/reviews", createReviewRoutes(authenticate));

app.use("/api/v1/sellers", createPublicSellerReviewRoutes());

app.use("/api/v1/admin/reviews", createAdminReviewRoutes(authenticate));
  // API welcome route
  app.get("/", (_req, res) => {
    res.status(200).json({
      success: true,
      message: "Welcome to Zoorca Fashion & Footwear API",
    });
  });

  // Check whether the server is running
  app.get("/api/health", (_req, res) => {
    res.status(200).json({
      success: true,
      status: "healthy",
      uptime: process.uptime(),
    });
  });

  // Check database connection readiness
  app.get("/api/ready", (_req, res) => {
    const connected = isDatabaseConnected();

    res.status(connected ? 200 : 503).json({
      success: connected,
      database: connected ? "connected" : "disconnected",
    });
  });

  // API version information
  app.get("/api/v1", (_req, res) => {
    res.status(200).json({
      success: true,
      message: "Zoorca API Version 1",
    });
  });

  // ================================================
  // 6. Authentication and Role Check Routes
  // ================================================

  // Returns the currently authenticated user
  app.get("/api/v1/auth/me", authenticate, (_req, res) => {
    res.status(200).json({
      success: true,
      user: res.locals.authUser,
    });
  });

  // Only approved and active sellers can access
  app.get(
    "/api/v1/seller/check",
    authenticate,
    requireApprovedSeller,
    (_req, res) => {
      res.status(200).json({
        success: true,
        message: "Seller access granted",
      });
    }
  );

  // Only administrators can access
  app.get(
    "/api/v1/admin/check",
    authenticate,
    authorize("admin"),
    (_req, res) => {
      res.status(200).json({
        success: true,
        message: "Admin access granted",
      });
    }
  );

  // ================================================
  // 7. Public Routes
  // ================================================

  // Public product categories
  app.use(
    "/api/v1/categories",
    createCategoryRoutes()
  );

  // Public product listings and search
  app.use(
    "/api/v1/listings",
    createPublicListingRoutes()
  );

  // Public seller storefronts
  app.use(
    "/api/v1/sellers",
    createPublicSellerStoreRoutes()
  );

  // ================================================
  // 8. User Management Routes
  // ================================================

  // User profile and account management
  app.use(
    "/api/v1/users",
    createUserRoutes(authenticate)
  );

  // ================================================
  // 9. Media Upload Routes
  // ================================================

  // Profile, product and verification image uploads.
  // Authentication and permission checks are handled
  // inside the media module.
  app.use(
    "/api/v1/uploads",
    createMediaRoutes(authenticate)
  );

  // ================================================
  // 10. Seller Application Routes
  // ================================================

  // Buyers apply for seller approval
  // and retrieve their application status.
  app.use(
    "/api/v1/seller-applications",
    createSellerApplicationRoutes(authenticate)
  );

  // ================================================
  // 11. Seller Management Routes
  // ================================================

  // Seller product listing management
  app.use(
    "/api/v1/seller/listings",
    createSellerListingRoutes(authenticate)
  );

  // Seller sales and order management
  app.use(
    "/api/v1/seller/sales",
    createSellerSalesRoutes(authenticate)
  );

  // ================================================
  // 12. Order Management Routes
  // ================================================

  // Buyer checkout, purchases and order cancellation
  app.use(
    "/api/v1/orders",
    createOrderRoutes(authenticate)
  );

  // ================================================
  // 13. Payment Management Routes
  // ================================================

  // Payment initiation, reconciliation,
  // cancellation and payment history.
  //
  // Payment-specific authentication is managed
  // inside the payment router.
  app.use(
    "/api/v1/payments",
    createPaymentRoutes(authenticate)
  );

  // ================================================
  // 14. Admin Management Routes
  // ================================================

  // Admin user management
  app.use(
    "/api/v1/admin/users",
    createAdminUserRoutes(authenticate)
  );

  // Admin seller management
  app.use(
    "/api/v1/admin/sellers",
    createAdminSellerRoutes(authenticate)
  );

  // Admin seller application review and approval
  app.use(
    "/api/v1/admin/seller-applications",
    createAdminSellerApplicationRoutes(authenticate)
  );

  // Admin category management
  app.use(
    "/api/v1/admin/categories",
    createAdminCategoryRoutes(authenticate)
  );

  // Admin product listing moderation
  app.use(
    "/api/v1/admin/listings",
    createAdminListingRoutes(authenticate)
  );

  // Admin order monitoring and management
  app.use(
    "/api/v1/admin/orders",
    createAdminOrderRoutes(authenticate)
  );

  // Admin payment transaction management
  app.use(
    "/api/v1/admin/transactions",
    createAdminTransactionRoutes(authenticate)
  );
  app.use(
  "/api/v1/product-updates",
  createPublicProductUpdateRoutes()
);

app.use(
  "/api/v1/admin/product-updates",
  createAdminProductUpdateRoutes(authenticate)
);
app.use(
  "/api/v1/wishlist",
  createWishlistRoutes(authenticate)
);

  // ================================================
  // 15.404 Not Found Middleware
  // ================================================

  // Must appear after all registered API routes.
  // Handles requests to nonexistent endpoints.
  app.use((_req, res) => {
    res.status(404).json({
      success: false,
      message: "Route not found",
    });
  });

  // ================================================
  // 16. Global Error Handler
  // ================================================

  // Centralized error handling.
  // Keep this as the last middleware.
  app.use(errorHandler);

  return app;
};

// One shared initialization per warm process. Vercel's entrypoint imports this
// default Express application; local scripts retain createApp(auth).
let runtimeApp: Promise<ReturnType<typeof createApp>> | undefined;
export const getRuntimeApp = () => {
  if (!runtimeApp) {
    runtimeApp = (async () => {
      assertHostedDeployment();
      await connectDB();
      return createApp(createAuth());
    })().catch(error => {
      runtimeApp = undefined;
      throw error;
    });
  }
  return runtimeApp;
};
const hostedApp = express();
hostedApp.disable("x-powered-by");
hostedApp.use(async (req, res, next) => {
  try {
    const app = await getRuntimeApp();
    app(req, res, next);
  } catch {
    console.error("ZOORCA server initialization failed");
    if (!res.headersSent) res.status(503).json({ success: false, message: "Service temporarily unavailable" });
  }
});
export default hostedApp;
