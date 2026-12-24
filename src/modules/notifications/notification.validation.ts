import { z } from "zod";

// Current audited notification producers. Extend this list when introducing
// a new notification event (for example refund approval).
export const notificationTypes = [
  "seller_application", "listing_moderation", "payment_success",
  "paid_order_received", "order_shipped", "order_delivered",
] as const;
export type NotificationType = (typeof notificationTypes)[number];
export const notificationId = z.string().regex(/^[a-fA-F0-9]{24}$/);
export const noFields = z.strictObject({});
export const notificationQuery = z.strictObject({
  page: z.coerce.number().int().min(1).max(10000).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(12),
  status: z.enum(["all","read","unread"]).default("all"),
  type: z.enum(notificationTypes).optional(),
});
export type NotificationQuery = z.output<typeof notificationQuery>;
