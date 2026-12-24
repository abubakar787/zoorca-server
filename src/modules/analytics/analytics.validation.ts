import { z } from "zod";

export const analyticsQuery = z.strictObject({
  months: z.coerce.number().int().min(1).max(12).default(6),
});
export type AnalyticsQuery = z.output<typeof analyticsQuery>;
