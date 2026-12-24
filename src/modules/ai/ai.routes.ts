import { Router } from "express";
import { createHash } from "node:crypto";

import { env } from "../../config/env.js";
import { AiRateLimit } from "./ai.rate-limit.js";
import { readAiConfig } from "./ai.config.js";
import { chatSchema, noFields } from "./ai.validation.js";
import { AiError, AiService } from "./ai.service.js";

const limiter = new AiRateLimit();

export const createAiRoutes = () => {
  const router = Router();

  // Disable caching for AI responses.
  router.use((_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  // AI configuration and active provider status.
  router.get("/status", (req, res) => {
    if (!noFields.safeParse(req.query).success) {
      res.status(400).json({
        success: false,
        message: "Invalid AI request",
      });
      return;
    }

    const config = readAiConfig();

    res.json({
      success: true,
      data: {
        enabled: !!config,
        provider: config
          ? config.provider ?? "openai"
          : null,
      },
    });
  });

  // AI shopping assistant.
  router.post("/chat", async (req, res) => {
    const origin = req.get("Origin");

    if (origin && origin !== env.CLIENT_URL) {
      res.status(403).json({
        success: false,
        message: "Origin forbidden",
      });
      return;
    }

    const parsed = chatSchema.safeParse(req.body);

    if (
      !noFields.safeParse(req.query).success ||
      !parsed.success
    ) {
      res.status(400).json({
        success: false,
        message: "Invalid AI request",
      });
      return;
    }

    try {
      const immediate = AiService.preflight(parsed.data);

      if (immediate) {
        res.json({
          success: true,
          data: immediate,
        });
        return;
      }

      const config = readAiConfig();

      if (!config) {
        res.status(503).json({
          success: false,
          code: "AI_DISABLED",
          message:
            "Shopping assistant is unavailable. Browse products directly.",
          browseHref: "/listings",
        });
        return;
      }

      const key = createHash("sha256")
        .update(req.socket.remoteAddress ?? "unknown")
        .digest("hex");

      const permit = limiter.acquire(key);

      if (!permit.ok) {
        res.setHeader(
          "Retry-After",
          String(permit.retryAfter)
        );

        res.status(429).json({
          success: false,
          code: "AI_RATE_LIMIT",
          message: "Please wait before trying again.",
          browseHref: "/listings",
        });
        return;
      }

      try {
        const result = await AiService.chat(
          config,
          parsed.data
        );

        res.json({
          success: true,
          data: result,
        });
      } finally {
        permit.release();
      }

    } catch (error) {
      if (error instanceof AiError) {
        res.status(error.status).json({
          success: false,
          code: error.code,
          message: error.message,
          browseHref: "/listings",
        });
        return;
      }

      // Never log API keys, prompts or private information.
      console.warn("AI shopping assistant unavailable");

      res.status(503).json({
        success: false,
        code: "AI_UNAVAILABLE",
        message:
          "Shopping assistant temporarily unavailable. Browse products directly.",
        browseHref: "/listings",
      });
    }
  });

  return router;
};