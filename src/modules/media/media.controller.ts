import type { RequestHandler } from "express";
import type { AuthenticatedUser } from "../../types/auth.js";
import { MediaService } from "./media.service.js";
import { MediaError } from "./media.validation.js";
import type { MediaPurpose } from "./media.validation.js";

export const uploadImage = (purpose: MediaPurpose): RequestHandler => {
  return async (req, res) => {
    const user = res.locals.authUser as AuthenticatedUser | undefined;
    if (!user) {
      res.status(401).json({ success: false, message: "Authentication required" });
      return;
    }
    if (!req.file) {
      res.status(400).json({ success: false, message: "Select one image using the image field" });
      return;
    }

    try {
      const data = await MediaService.upload(user.id, purpose, req.file.buffer, req.file.mimetype);
      res.status(201).json({ success: true, message: "Image uploaded successfully", data });
    } catch (error) {
      if (error instanceof MediaError) {
        res.status(error.status).json({ success: false, message: error.message });
        return;
      }
      // Never log raw image bytes, request headers, credentials or SDK error bodies.
      console.error("Media upload failed", {
        name: error instanceof Error ? error.name : "UnknownError",
      });
      res.status(500).json({ success: false, message: "Image upload failed" });
    }
  };
};
