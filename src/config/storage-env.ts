import "dotenv/config";
import { z } from "zod";

// Storage settings are read only when the storage provider is initialized.
// Other modules and account seed scripts do not depend on R2 credentials.
const bucketName = z.string().min(3).max(63)
  .regex(/^[a-z0-9][a-z0-9-]*[a-z0-9]$/);

const storageSchema = z.object({
  STORAGE_PROVIDER: z.literal("r2"),
  R2_ACCOUNT_ID: z.string().regex(/^[a-f0-9]{32}$/i),
  R2_ACCESS_KEY_ID: z.string().trim().min(1),
  R2_SECRET_ACCESS_KEY: z.string().trim().min(1),
  R2_BUCKET_NAME: bucketName,
  R2_PRIVATE_BUCKET_NAME: bucketName,
  R2_PUBLIC_URL: z.string().url().refine((value) => {
    try {
      const url = new URL(value);
      return url.protocol === "https:" && !url.username && !url.password &&
        url.pathname === "/" && !url.search && !url.hash;
    } catch {
      return false;
    }
  }),
}).refine((value) => value.R2_BUCKET_NAME !== value.R2_PRIVATE_BUCKET_NAME, {
  path: ["R2_PRIVATE_BUCKET_NAME"],
  message: "Public and private buckets must be different",
});

export type StorageConfig = z.infer<typeof storageSchema>;

export const getStorageConfig = (): StorageConfig => {
  const result = storageSchema.safeParse(process.env);
  if (!result.success) {
    // Never print environment values or the raw validation error.
    const fields = [...new Set(result.error.issues.map((issue) => issue.path.join(".")))];
    throw new Error("Invalid storage configuration: " + fields.join(", "));
  }
  return result.data;
};
