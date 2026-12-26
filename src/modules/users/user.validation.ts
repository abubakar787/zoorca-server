import { z } from "zod";

export const updateProfileSchema = z
  .strictObject({
    name: z.string().trim().min(2).max(80).optional(),

    image: z
      .string()
      .url()
      .max(2048)
      .refine((value) => /^https?:\/\//i.test(value))
      .nullable()
      .optional(),

    phone: z
      .string()
      .trim()
      .regex(/^\+?[0-9][0-9 ()-]{6,24}$/)
      .nullable()
      .optional(),

    address: z
      .string()
      .trim()
      .min(3)
      .max(300)
      .nullable()
      .optional(),
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: "At least one field is required",
  });

// Business fields are isolated from the general account PATCH route.
export const sellerBusinessSchema = z.strictObject({
  businessName: z.string().trim().min(2).max(100).refine(v => !/[<>\u0000-\u001f]/u.test(v)),
  businessDescription: z.string().trim().min(10).max(1000).refine(v => !/[<>\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(v)),
});
export type SellerBusinessInput = z.infer<typeof sellerBusinessSchema>;

export const userQuerySchema = z.object({
  search: z.string().trim().max(100).default(""),

  role: z.enum(["buyer", "seller", "admin"]).optional(),
  status: z.enum(["active", "banned"]).optional(),
  sellerStatus: z.enum(["pending", "approved", "rejected"]).optional(),

  page: z.coerce.number().int().min(1).max(100000).default(1),

  limit: z.coerce.number().int().min(1).max(50).default(12),
});

export type UpdateProfileInput = z.infer<
  typeof updateProfileSchema
>;

export type UserQueryInput = z.infer<
  typeof userQuerySchema
>;

export const userIdSchema = z.string().trim().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/);

export const banUserSchema = z.strictObject({
  isBanned: z.boolean(),
  reason: z.string().trim().min(3).max(300),
});

export const suspendSellerSchema = z.strictObject({
  sellerSuspended: z.boolean(),
  reason: z.string().trim().min(3).max(300),
});

export type BanUserInput = z.infer<typeof banUserSchema>;
export type SuspendSellerInput = z.infer<typeof suspendSellerSchema>;

export const promoteSellerSchema = z.strictObject({
  reason: z.string().trim().min(3).max(300).refine(v => !/[<>\u0000-\u001f\u007f]/u.test(v)),
});
export type PromoteSellerInput = z.infer<typeof promoteSellerSchema>;
