import { z } from "zod";

export const listingId = z.string().regex(/^[a-fA-F0-9]{24}$/);
export const LISTING_CONDITIONS = ["new", "like-new", "used", "refurbished"] as const;
export const conditions = z.enum(LISTING_CONDITIONS);
export type ListingCondition = z.infer<typeof conditions>;
export const statuses = z.enum(["pending", "active", "rejected", "sold"]);

// Prices arrive as taka; persist exact integer poisha rather than floats.
const price = z.number().finite().min(0.01).max(10_000_000)
  .refine(n => Math.abs(n * 100 - Math.round(n * 100)) < 0.00001, "At most two decimal places");
const attributes = z.array(z.string().trim().min(1).max(40)).max(20);
const fields = {
  title: z.string().trim().min(3).max(150),
  description: z.string().trim().min(10).max(5000),
  categoryId: listingId,
  condition: conditions,
  price,
  location: z.string().trim().min(2).max(120),
  mediaIds: z.array(listingId).min(1).max(8)
    .refine(ids => new Set(ids.map(id => id.toLowerCase())).size === ids.length, "Duplicate images"),
  sizes: attributes.default([]),
  colors: attributes.default([]),
};
export const createListingSchema = z.strictObject(fields);
export const updateListingSchema = z.strictObject({
  ...fields, sizes: attributes, colors: attributes,
}).partial().refine(x => Object.keys(x).length > 0, "Provide at least one field");

const queryPrice = z.string().regex(/^\d+(?:\.\d{1,2})?$/)
  .transform(Number).pipe(z.number().min(0).max(10_000_000));
const queryFields = {
  q: z.string().trim().max(100).default(""),
  category: z.string().trim().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(100).optional(),
  minPrice: queryPrice.optional(),
  maxPrice: queryPrice.optional(),
  condition: conditions.optional(),
  location: z.string().trim().max(100).optional(),
  size: z.string().trim().min(1).max(40).optional(),
  color: z.string().trim().min(1).max(40).optional(),
  sort: z.enum(["newest", "oldest", "price_asc", "price_desc", "popular"]).default("newest"),
  page: z.coerce.number().int().min(1).max(10000).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(12),
};
const validRange = (x: { minPrice?: number; maxPrice?: number }) =>
  x.minPrice === undefined || x.maxPrice === undefined || x.minPrice <= x.maxPrice;
export const publicListingQuery = z.strictObject(queryFields).refine(validRange, "Invalid price range");
export const privateListingQuery = z.strictObject({
  ...queryFields, status: statuses.optional(),
  archived: z.enum(["true", "false"]).optional(),
}).refine(validRange, "Invalid price range");

export const moderationSchema = z.strictObject({
  decision: z.enum(["approved", "rejected", "archived"]),
  revision: z.number().int().min(1),
  reason: z.string().trim().min(3).max(500).optional(),
}).refine(x => x.decision === "approved" || !!x.reason, "A reason is required");
export const featuredSchema = z.strictObject({ isFeatured: z.boolean(), revision: z.number().int().min(1) });

export type CreateListingInput = z.infer<typeof createListingSchema>;
export type UpdateListingInput = z.infer<typeof updateListingSchema>;
// Seller ID filtering belongs exclusively to admin endpoints.
export const adminListingQuery = z.strictObject({
  ...queryFields, status: statuses.optional(),
  archived: z.enum(["true", "false"]).optional(),
  sellerId: z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/).optional(),
}).refine(validRange, "Invalid price range");
export type ListingQuery = z.infer<typeof adminListingQuery>;
export type ModerationInput = z.infer<typeof moderationSchema>;
export type FeaturedInput = z.infer<typeof featuredSchema>;
