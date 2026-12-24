import { z } from "zod";

export const orderId = z.string().regex(/^[a-fA-F0-9]{24}$/);
const phone = z.string().trim().regex(/^(?:\+8801|01)[3-9]\d{8}$/, "Enter a valid Bangladesh mobile number")
  .transform(value => value.startsWith("+880") ? "0" + value.slice(4) : value);
export const shippingSchema = z.strictObject({
  name: z.string().trim().min(2).max(100),
  phone,
  addressLine: z.string().trim().min(5).max(300),
  district: z.string().trim().min(2).max(80),
  upazila: z.string().trim().min(2).max(80).optional(),
  postalCode: z.string().trim().regex(/^\d{4}$/).optional(),
});
export const checkoutSchema = z.strictObject({
  listingId: orderId,
  shippingAddress: shippingSchema,
  requestId: z.string().uuid().transform(v => v.toLowerCase()).optional(),
});

export const orderStatus = z.enum(["pending", "confirmed", "shipped", "delivered", "cancelled", "refunded"]);
export const paymentStatus = z.enum(["pending", "paid", "failed", "refunded"]);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const d = new Date(value + "T00:00:00.000Z");
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
});
const listFields = {
  q: z.string().trim().max(100).default(""),
  status: orderStatus.optional(),
  paymentStatus: paymentStatus.optional(),
  from: date.optional(),
  to: date.optional(),
  page: z.coerce.number().int().min(1).max(10000).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
};
const validDates = (value: { from?: string; to?: string }) => !value.from || !value.to || value.from <= value.to;
export const orderQuerySchema = z.strictObject(listFields).refine(validDates, "Invalid date range");
export const adminOrderQuerySchema = z.strictObject({
  ...listFields,
  buyerId: z.string().trim().min(1).max(128).optional(),
  sellerId: z.string().trim().min(1).max(128).optional(),
}).refine(validDates, "Invalid date range");
export const emptyActionSchema = z.strictObject({}).optional();
export type CheckoutInput = z.infer<typeof checkoutSchema>;
export type ShippingAddress = z.infer<typeof shippingSchema>;
export type OrderQuery = z.infer<typeof adminOrderQuerySchema>;
