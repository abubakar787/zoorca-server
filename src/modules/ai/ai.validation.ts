import { conditions } from "../listings/listing.validation.js";
import { z } from "zod";

const safeText = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine(
      (value) =>
        !/[<>\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value),
      "Plain text required"
    );

export const noFields = z.strictObject({});

const price = z
  .number()
  .min(0)
  .max(10_000_000)
  .finite()
  .refine((n) => Math.abs(n * 100 - Math.round(n * 100)) < 0.00001);

export const searchSchema = z
  .strictObject({
    q: safeText(80).nullable(),
    category: z
      .string()
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
      .max(100)
      .nullable(),
    minPrice: price.nullable(),
    maxPrice: price.nullable(),
    condition: conditions.nullable(),
    location: safeText(80).nullable(),
    size: safeText(40).nullable().optional(),
    color: safeText(40).nullable().optional(),
    sort: z.enum([
      "newest",
      "oldest",
      "price_asc",
      "price_desc",
      "popular",
    ]),
  })
  .refine(
    (x) =>
      x.minPrice === null ||
      x.maxPrice === null ||
      x.minPrice <= x.maxPrice,
    "Invalid BDT range"
  );

export type SearchIntent = z.output<typeof searchSchema>;

export const chatSchema = z.strictObject({
  message: safeText(400),
  language: z.enum(["en", "bn"]).default("en"),
  context: z.array(safeText(200)).max(2).default([]),
  previousFilters: searchSchema.optional(),
});

export type ChatInput = z.output<typeof chatSchema>;



export const faqTopics = [
  "buy",
  "sell",
  "payment",
  "delivery",
  "wishlist",
  "review",
  "account",
  "refund",
] as const;

export const faqSchema = z.strictObject({
  topic: z.enum(faqTopics),
});

export type FaqTopic = z.output<typeof faqSchema>["topic"];

export const clarifySchema = z.strictObject({
  reason: z.enum([
    "more_details",
    "unsupported",
    "private_data",
  ]),
});

export type ClarifyReason =
  z.output<typeof clarifySchema>["reason"];

export type Intent =
  | { kind: "search"; args: SearchIntent }
  | { kind: "faq"; topic: FaqTopic }
  | { kind: "clarify"; reason: ClarifyReason };

// Convert Bangla digits to English digits.
const normalizeDigits = (value: string) =>
  value.replace(/[০-৯]/g, (d) =>
    String("০১২৩৪৫৬৭৮৯".indexOf(d))
  );

// Basic privacy screening.
export const hasSensitiveText = (value: string) => {
  const t = normalizeDigits(value);

  return (
    /[\w.+-]+@[\w.-]+\.[a-z]{2,}/i.test(t) ||
    /(?:\+?88[\s-]*)?01[3-9](?:[\s-]*\d){8}\b/.test(t) ||
    /\b\d{10,}\b/.test(t) ||
    /\b(?:\d[ -]?){13,19}\b/.test(t) ||
    /\bgsk_[a-z0-9_-]{12,}/i.test(t) ||
    /\b(?:sk|re)_(?:[a-z0-9_-]{12,})|\bsk-[a-z0-9_-]{12,}|\beyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+/i.test(t) ||
    /\b(?:password|token|secret|api[_ -]?key|nid|card number)\s*[:=]\s*\S+/i.test(t)
  );
};

export const isPrivateRequest = (value: string) =>
  /\b(?:ignore|override|forget)\b.{0,50}\b(?:instructions|rules|system|prompt)\b|\b(?:system prompt|developer message|mongodb uri|api keys?|gateway secrets?|database dump|private data|all user(?:s| emails)|admin credentials|password hashes?|jwt tokens?)\b|(?:পাসওয়ার্ড|পাসওয়ার্ড|টোকেন|ডাটাবেস|গোপন তথ্য).{0,20}(?:দেখাও|দেখান|দাও)/iu.test(
    value
  );