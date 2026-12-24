import { Router } from "express";
import type { RequestHandler } from "express";
import multer from "multer";

import { requireApprovedSeller } from "../../middlewares/authorize.js";
import { requireSellerApplicant } from "../seller-applications/seller-application.guard.js";
import type { AuthenticatedUser } from "../../types/auth.js";
import { uploadImage } from "./media.controller.js";
import { ALLOWED_IMAGE_TYPES, MAX_IMAGE_BYTES, MediaError } from "./media.validation.js";

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_IMAGE_BYTES,
    files: 1,
    fields: 0,
    parts: 2,
    fieldNameSize: 32,
    headerPairs: 50,
  },
  fileFilter: (_req, file, callback) => {
    if (!ALLOWED_IMAGE_TYPES.has(file.mimetype)) {
      callback(new MediaError(415, "Only JPEG, PNG and WebP images are accepted"));
      return;
    }
    callback(null, true);
  },
}).single("image");

const WINDOW_MS = 5 * 60_000;
const MAX_ATTEMPTS = 10;
const MAX_TRACKED_USERS = 10_000;
const MAX_CONCURRENT = 4;

type RateEntry = { count: number; resetAt: number };

// Development guard: bounded per-process rate limits and concurrent memory buffers.
// Deploy shared/distributed rate and byte quotas before production.
const createProtectedUpload = (handle: RequestHandler): RequestHandler => {
  return (req, res, next) => {
    const user = res.locals.authUser as AuthenticatedUser | undefined;
    if (!user) {
      res.status(401).json({ success: false, message: "Authentication required" });
      return;
    }
    if (!req.is("multipart/form-data")) {
      res.status(415).json({ success: false, message: "Use multipart/form-data with an image field" });
      return;
    }

    const now = Date.now();
    if (now >= nextSweep) {
      for (const [ownerId, entry] of attempts) {
        if (entry.resetAt <= now) attempts.delete(ownerId);
      }
      nextSweep = now + 60_000;
    }
    let entry = attempts.get(user.id);
    if (!entry || entry.resetAt <= now) {
      if (!entry && attempts.size >= MAX_TRACKED_USERS) {
        res.status(503).json({ success: false, message: "Upload capacity reached" });
        return;
      }
      entry = { count: 0, resetAt: now + WINDOW_MS };
      attempts.set(user.id, entry);
    }
    if (entry.count >= MAX_ATTEMPTS) {
      res.setHeader("Retry-After", String(Math.max(1, Math.ceil((entry.resetAt - now) / 1000))));
      res.status(429).json({ success: false, message: "Too many upload attempts; try again later" });
      return;
    }
    if (activeOwners.has(user.id) || activeOwners.size >= MAX_CONCURRENT) {
      res.setHeader("Retry-After", "5");
      res.status(429).json({ success: false, message: "Upload busy; try again shortly" });
      return;
    }
    activeOwners.add(user.id);
    entry.count++;

    let released = false;
    let processing = false;
    const release = () => {
      if (!released) {
        activeOwners.delete(user.id);
        released = true;
      }
    };
    // An interrupted request must not permanently occupy a parsing slot.
    res.once("close", () => { if (!processing) release(); });

    upload(req, res, (error?: unknown) => {
      if (res.destroyed || res.writableEnded) { release(); return; }
      if (error) {
        release();
        if (error instanceof MediaError) {
          res.status(error.status).json({ success: false, message: error.message });
        } else if (error instanceof multer.MulterError) {
          const sizeLimit = error.code === "LIMIT_FILE_SIZE";
          res.status(sizeLimit ? 413 : 400).json({
            success: false,
            message: sizeLimit ? "Image exceeds 5 MB" : "Upload exactly one image in the image field",
          });
        } else {
          res.status(400).json({ success: false, message: "Malformed image upload request" });
        }
        return;
      }
      processing = true;
      Promise.resolve()
        .then(() => handle(req, res, next))
        .catch(next)
        .finally(release);
    });
  };
};

const attempts = new Map<string, RateEntry>();
const activeOwners = new Set<string>();
let nextSweep = 0;

export const createMediaRoutes = (authenticate: RequestHandler) => {
  const router = Router();

  router.post("/profile", authenticate, createProtectedUpload(uploadImage("profile")));
  router.post("/product", authenticate, requireApprovedSeller,
    createProtectedUpload(uploadImage("product")));

  router.post("/verification", authenticate, requireSellerApplicant,
    createProtectedUpload(uploadImage("verification")));

  return router;
};
