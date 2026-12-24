import { z } from "zod";

export const nameSchema = z.string().trim().min(2).max(80)
  .transform((value) => value.normalize("NFKC").replace(/\s+/gu, " ").trim())
  .refine((value) => value.length >= 2 && value.length <= 80);

export const slugSchema = z.string().trim().min(2).max(100)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
export const idSchema = z.string().regex(/^[a-fA-F0-9]{24}$/);

export const normalizeCategoryName = (name: string) =>
  name.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();

export const slugFromName = (name: string) =>
  name.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

const imageUrl = z.string().trim().url().max(2048).refine((value) => {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) return false;
    // Don't accept private S3 delivery URLs or common signed URL credentials.
    if (url.hostname.endsWith(".r2.cloudflarestorage.com") || url.hostname === "r2.cloudflarestorage.com") return false;
    let signed = false;
    url.searchParams.forEach((_value, key) => {
      if (/^x-amz-|^signature$|^token$|^access_token$/i.test(key)) signed = true;
    });
    return !signed;
  } catch { return false; }
}).nullable();

const description = z.string().trim().max(500);

export const createCategorySchema = z.strictObject({
  name: nameSchema,
  slug: slugSchema.optional(),
  description: description.default(""),
  imageUrl: imageUrl.default(null),
  isActive: z.boolean().default(true),
}).refine((data) => !!data.slug || slugSchema.safeParse(slugFromName(data.name)).success, {
  path: ["slug"], message: "Provide a unique lowercase English URL slug",
});

export const updateCategorySchema = z.strictObject({
  name: nameSchema.optional(),
  slug: slugSchema.optional(),
  description: description.optional(),
  imageUrl: imageUrl.optional(),
  isActive: z.boolean().optional(),
}).refine((data) => Object.keys(data).length > 0, "At least one field is required");

const searchQuery = {
  search: z.string().trim().max(100).default(""),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
};
export const publicCategoryQuery = z.object(searchQuery);
export const adminCategoryQuery = z.object({
  ...searchQuery,
  status: z.enum(["active", "inactive"]).optional(),
});

export type CreateCategoryInput = z.infer<typeof createCategorySchema>;
export type UpdateCategoryInput = z.infer<typeof updateCategorySchema>;
export type CategoryQuery = z.infer<typeof adminCategoryQuery>;
