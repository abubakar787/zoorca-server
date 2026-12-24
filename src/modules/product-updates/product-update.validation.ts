import { z } from "zod";

// Manual messages are text, not markup; client renders them as ordinary React text.
const message = z.string().trim().min(3).max(180)
  .refine(value => !/[<>\u0000-\u001f\u007f]/u.test(value), "Use a single line of plain text");
const href = z.enum(["/listings", "/categories", "/become-seller", "/about", "/contact"]).nullable();
const priority = z.number().int().min(0).max(1000);
const durationSeconds = z.number().int().min(3).max(20);
const instant = z.string().datetime({ offset: true }).transform(value => new Date(value)).nullable();
const revision = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER - 1);
export const updateId = z.string().regex(/^[a-fA-F0-9]{24}$/);

export const validSchedule = (startsAt: Date | null, endsAt: Date | null) =>
  startsAt === null || endsAt === null || startsAt.getTime() < endsAt.getTime();

export const createProductUpdateSchema = z.strictObject({
  message, href: href.default(null), priority: priority.default(0),
  durationSeconds: durationSeconds.default(5), isActive: z.boolean().default(false),
  startsAt: instant.default(null), endsAt: instant.default(null),
}).refine(value => validSchedule(value.startsAt, value.endsAt), {
  path: ["endsAt"], message: "End must be after start",
});

export const patchProductUpdateSchema = z.strictObject({
  revision, message: message.optional(), href: href.optional(),
  priority: priority.optional(), durationSeconds: durationSeconds.optional(),
  isActive: z.boolean().optional(), startsAt: instant.optional(), endsAt: instant.optional(),
}).refine(value => Object.keys(value).some(key => key !== "revision"), "Provide at least one change");

export const adminProductUpdateQuery = z.strictObject({
  q: z.string().trim().max(100).default(""),
  visibility: z.enum(["active", "hidden"]).optional(),
  page: z.coerce.number().int().min(1).max(10000).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(12),
});
export type CreateProductUpdate = z.output<typeof createProductUpdateSchema>;
export type PatchProductUpdate = z.output<typeof patchProductUpdateSchema>;
export type AdminProductUpdateQuery = z.output<typeof adminProductUpdateQuery>;
