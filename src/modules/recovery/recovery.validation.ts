import {z} from "zod";
import {stages} from "./recovery.policy.js";
export const listingIdSchema=z.string().regex(/^[a-fA-F0-9]{24}$/).transform(v=>v.toLowerCase());
export const activitySchema=z.strictObject({listingId:listingIdSchema,event:z.enum(["cart","order_now","checkout","removed"])});
export const consentSchema=z.strictObject({channel:z.enum(["email","phone"]).nullable()});
export const empty=z.strictObject({});
export const followupSchema=z.strictObject({outcome:z.enum(["contacted","resolved","declined"]),note:z.string().trim().max(200)});
export const recoveryQuery=z.strictObject({
  page:z.coerce.number().int().min(1).max(100).default(1),
  limit:z.coerce.number().int().min(1).max(30).default(12),
  stage:z.enum(stages).optional(),
  followup:z.enum(["ready","new","contacted","resolved","declined"]).optional(),
});
export type Activity=z.infer<typeof activitySchema>;
export type RecoveryQuery=z.infer<typeof recoveryQuery>;
