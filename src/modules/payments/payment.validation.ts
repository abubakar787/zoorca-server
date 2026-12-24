import { z } from "zod";
export const orderIdSchema = z.string().regex(/^[a-fA-F0-9]{24}$/);
export const initiateSchema = z.strictObject({ method: z.enum(["stripe", "sslcommerz"]) });
export const actionSchema = z.strictObject({}).optional();
export const paymentQuerySchema = z.strictObject({
  status: z.enum(["creating", "pending", "paid", "expired", "review_required"]).optional(),
  q: z.string().trim().max(100).default(""),
  page: z.coerce.number().int().min(1).max(10000).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
export type PaymentQuery = z.infer<typeof paymentQuerySchema>;
