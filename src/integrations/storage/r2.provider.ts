import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

import type { StorageConfig } from "../../config/storage-env.js";
import type {
  StorageObject,
  StorageProvider,
  StoredObject,
  UploadObjectInput,
} from "./storage.interface.js";

// Only accept server-generated object keys; never use original filenames as keys.
const validateKey = (key: string): string => {
  if (
    key.length > 512 ||
    !key.split("/").every((part) =>
      /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(part)
    )
  ) {
    throw new Error("Invalid storage object key");
  }
  return key;
};

export class R2StorageProvider implements StorageProvider {
  readonly name = "r2";
  private readonly client: S3Client;

  constructor(private readonly config: StorageConfig) {
    this.client = new S3Client({
      region: "auto",
      endpoint: `https://${config.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: config.R2_ACCESS_KEY_ID,
        secretAccessKey: config.R2_SECRET_ACCESS_KEY,
      },
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
      maxAttempts: 3,
    });
  }

  private bucket(visibility: StorageObject["visibility"]): string {
    if (visibility === "public") return this.config.R2_BUCKET_NAME;
    if (visibility === "private") return this.config.R2_PRIVATE_BUCKET_NAME;
    throw new Error("Invalid storage visibility");
  }

  async upload(input: UploadObjectInput): Promise<StoredObject> {
    const key = validateKey(input.key);

    await this.client.send(new PutObjectCommand({
      Bucket: this.bucket(input.visibility),
      Key: key,
      Body: input.body,
      ContentType: input.contentType,
      ContentLength: input.body.byteLength,
      // During development avoid stale cached files after replacement/deletion.
      CacheControl: input.visibility === "private" ? "private, no-store" : "no-store",
      ...(input.visibility === "private" ? { ContentDisposition: "attachment" } : {}),
    }));

    return {
      provider: this.name,
      key,
      visibility: input.visibility,
      size: input.body.byteLength,
      contentType: input.contentType,
      publicUrl: input.visibility === "public"
        ? `${this.config.R2_PUBLIC_URL.replace(/\/$/, "")}/${key}`
        : null,
    };
  }

  async exists(object: StorageObject): Promise<boolean> {
    try {
      await this.client.send(new HeadObjectCommand({
        Bucket: this.bucket(object.visibility),
        Key: validateKey(object.key),
      }));
      return true;
    } catch (error) {
      const status = (error as { $metadata?: { httpStatusCode?: number } })
        ?.$metadata?.httpStatusCode;
      if (status === 404) return false;
      throw error;
    }
  }

  async delete(object: StorageObject): Promise<void> {
    await this.client.send(new DeleteObjectCommand({
      Bucket: this.bucket(object.visibility),
      Key: validateKey(object.key),
    }));
  }

  // Call this ONLY after checking applicant/admin access in the application.
  // The signed URL is itself a temporary credential. Never log or persist it.
  async getPrivateDownloadUrl(key: string, expiresInSeconds = 120): Promise<string> {
    if (!Number.isInteger(expiresInSeconds) || expiresInSeconds < 1 || expiresInSeconds > 300) {
      throw new Error("Private URL expiry must be between 1 and 300 seconds");
    }
    return getSignedUrl(this.client, new GetObjectCommand({
      Bucket: this.config.R2_PRIVATE_BUCKET_NAME,
      Key: validateKey(key),
    }), { expiresIn: expiresInSeconds });
  }
}
