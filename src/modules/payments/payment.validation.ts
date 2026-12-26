import { z } from "zod";
export const orderIdSchema = z.string().regex(/^[a-fA-F0-9]{24}$/);
export const initiateSchema = z.strictObject({ method: z.enum(["stripe", "sslcommerz"]) });
export const actionSchema = z.strictObject({}).optional();
export const paymentQuerySchema = z.strictObject({
  status: z.enum(["creating", "pending", "paid", "expired", "review_required", "refunded"]).optional(),
  refundStatus: z.enum(["requested", "processing", "review_required", "succeeded"]).optional(),
  q: z.string().trim().max(100).default(""),
  page: z.coerce.number().int().min(1).max(10000).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
export const adminPaymentQuerySchema = paymentQuerySchema.extend({orderId:orderIdSchema.optional()});
export type PaymentQuery = z.infer<typeof adminPaymentQuerySchema>;
