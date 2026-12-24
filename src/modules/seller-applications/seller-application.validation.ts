import { z } from "zod";

export const applicationIdSchema = z.string().regex(/^[a-fA-F0-9]{24}$/);

export const submitApplicationSchema = z.strictObject({
  businessName: z.string().trim().min(2).max(100),
  description: z.string().trim().min(10).max(1000),
  verificationMediaId: applicationIdSchema,
});

export const reviewApplicationSchema = z.strictObject({
  decision: z.enum(["approved", "rejected"]),
  reason: z.string().trim().min(3).max(300),
});

export const listApplicationsSchema = z.object({
  status: z.enum(["pending", "approved", "rejected"]).optional(),
  search: z.string().trim().max(100).default(""),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(12),
});

export type SubmitApplicationInput = z.infer<typeof submitApplicationSchema>;
export type ReviewApplicationInput = z.infer<typeof reviewApplicationSchema>;
export type ListApplicationsInput = z.infer<typeof listApplicationsSchema>;
