import { z } from "zod";

export const wishlistListingId = z.string().regex(/^[a-fA-F0-9]{24}$/)
  .transform(value => value.toLowerCase());
export const wishlistQuery = z.strictObject({
  page: z.coerce.number().int().min(1).max(10000).default(1),
  limit: z.coerce.number().int().min(1).max(20).default(12),
});
export const noFields = z.strictObject({});
export type WishlistQuery = z.output<typeof wishlistQuery>;
