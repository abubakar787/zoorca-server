import { z } from "zod";

export const reviewId = z.string().regex(/^[a-fA-F0-9]{24}$/);
export const sellerId = z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/);
const text = (min: number, max: number) => z.string().trim().min(min).max(max)
  .refine(value => !/[<>\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value), "Use plain text");
export const createReviewSchema = z.strictObject({
  orderId: reviewId,
  rating: z.number().int().min(1).max(5),
  comment: text(3, 1000),
});
export const removeReviewSchema = z.strictObject({ reason: text(3, 500) });
const listFields = {
  page: z.coerce.number().int().min(1).max(10000).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(12),
  rating: z.coerce.number().int().min(1).max(5).optional(),
};
export const publicReviewQuery = z.strictObject(listFields);
export const ownerReviewQuery = z.strictObject({ ...listFields, visibility: z.enum(["visible","removed"]).optional() });
export const adminReviewQuery = z.strictObject({
  ...listFields, visibility: z.enum(["visible","removed"]).optional(),
  q: z.string().trim().max(100).default(""),
});
export type CreateReviewInput = z.output<typeof createReviewSchema>;
export type PublicReviewQuery = z.output<typeof publicReviewQuery>;
export type OwnerReviewQuery = z.output<typeof ownerReviewQuery>;
export type AdminReviewQuery = z.output<typeof adminReviewQuery>;
