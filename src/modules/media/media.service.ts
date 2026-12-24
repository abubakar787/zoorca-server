import mongoose from "mongoose";
import { ObjectId } from "mongodb";
import { env } from "../../config/env.js";
import { getStorageProvider } from "../../integrations/storage/storage.provider.js";
import { MediaError, normalizeImage } from "./media.validation.js";
import type { MediaPurpose } from "./media.validation.js";

interface MediaDocument {
  _id: ObjectId;
  ownerId: string;
  purpose: MediaPurpose;
  provider: string;
  key: string;
  visibility: "public" | "private";
  status: "pending" | "ready" | "cleanup_required";
  url: string | null;
  contentType: string;
  size: number;
  width: number;
  height: number;
  createdAt: Date;
  updatedAt: Date;
}

const mediaCollection = () => mongoose.connection
  .getClient().db(env.DB_NAME).collection<MediaDocument>("media");

// A conservative development quota. Not a distributed billing/spend cap.
const MAX_FILES_PER_OWNER = 100;

const upload = async (
  ownerId: string, purpose: MediaPurpose, buffer: Buffer, contentType: string
) => {
  const media = mediaCollection();
  if (await media.countDocuments({ ownerId }, { limit: MAX_FILES_PER_OWNER }) >= MAX_FILES_PER_OWNER) {
    throw new MediaError(429, "Development media quota reached");
  }

  if (purpose === "verification" &&
      await media.countDocuments({ ownerId, purpose }, { limit: 10 }) >= 10) {
    throw new MediaError(429, "Development verification upload quota reached");
  }

  const normalized = await normalizeImage(buffer, contentType, purpose);
  const storage = getStorageProvider();
  const id = new ObjectId();
  const prefix = purpose === "profile" ? "profiles" : purpose === "product" ? "products" : "verification";
  const key = `${prefix}/${id.toHexString()}.webp`;
  const visibility = purpose === "verification" ? "private" : "public";
  const object = { key, visibility } as const;
  const now = new Date();

  // Reserve metadata first so an interrupted upload can be reconciled later.
  // This record is not usable until marked ready.
  const record: MediaDocument = {
    _id: id, ownerId, purpose, provider: storage.name, ...object,
    status: "pending", url: null,
    contentType: normalized.contentType, size: normalized.body.length,
    width: normalized.width, height: normalized.height,
    createdAt: now, updatedAt: now,
  };
  await media.insertOne(record);

  try {
    const stored = await storage.upload({
      ...object, body: normalized.body, contentType: normalized.contentType,
    });
    if ((visibility === "public" && !stored.publicUrl) ||
        (visibility === "private" && stored.publicUrl !== null)) {
      throw new Error("Unexpected storage URL visibility");
    }
    const updated = await media.updateOne(
      { _id: id, ownerId, status: "pending" },
      { $set: { status: "ready", url: stored.publicUrl, updatedAt: new Date() } }
    );
    if (updated.modifiedCount !== 1) throw new Error("Media state update failed");
    return {
      id: id.toHexString(), purpose, url: stored.publicUrl,
      contentType: record.contentType, size: record.size,
      width: record.width, height: record.height,
    };
  } catch {
    // Only delete the server-generated object for this unsuccessful request.
    // Preserve the DB record if compensation is uncertain.
    try {
      await storage.delete(object);
      if (await storage.exists(object)) throw new Error("Object cleanup not confirmed");
      await media.deleteOne({ _id: id, ownerId });
    } catch {
      try {
        await media.updateOne({ _id: id, ownerId }, {
          $set: { status: "cleanup_required", updatedAt: new Date() },
        });
      } catch {
        // The pending record or R2 object must be reconciled operationally.
      }
      console.error("Media cleanup requires attention", { mediaId: id.toHexString() });
    }
    throw new MediaError(502, "Media storage unavailable; try again later");
  }
};

export const MediaService = { upload };
