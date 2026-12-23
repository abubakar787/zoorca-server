import express from "express";
import cors from "cors";
import helmet from "helmet";

import { env } from "./config/env.js";
import { isDatabaseConnected } from "./config/database.js";
import { errorHandler } from "./middlewares/errorHandler.js";

const app = express();

// ==========================================
// Global Middlewares
// ==========================================

app.use(helmet());

app.use(
  cors({
    origin: env.CLIENT_URL,
    credentials: true,
  })
);

app.use(express.json({ limit: "1mb" }));

// ==========================================
// Public Routes
// ==========================================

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

// Database readiness check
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

// ==========================================
// Error Handling
// ==========================================

// Not found middleware
app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: "Route not found",
  });
});

// Global error middleware
app.use(errorHandler);

export default app;