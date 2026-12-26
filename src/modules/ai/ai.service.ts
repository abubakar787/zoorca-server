import mongoose from "mongoose";
import { env } from "../../config/env.js";

import {
  ListingService,
  ListingError,
} from "../listings/listing.service.js";

import type {
  ListingQuery,
} from "../listings/listing.validation.js";

import { classify } from "./ai.provider.js";
import type { AiConfig } from "./ai.config.js";

import {
  hasSensitiveText,
  isPrivateRequest,
  searchSchema,
  faqSchema,
  clarifySchema,
} from "./ai.validation.js";

import type {
  ChatInput,
  Intent,
  SearchIntent,
  FaqTopic,
  ClarifyReason,
} from "./ai.validation.js";

export class AiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "AiError";
  }
}

type Language = ChatInput["language"];

type PublicListing = Awaited<
  ReturnType<typeof ListingService.detail>
>;

type Card = {
  id: string;
  title: string;
  price: number;
  currency: string;
  category: string | null;
  categorySlug: string | null;
  condition: string;
  location: string;
  imageUrl: string | null;
  sizes: string[];
  colors: string[];
  href: string;
};

type Catalog = {
  categories: () => Promise<string[]>;
  list: (query: ListingQuery) => Promise<PublicListing[]>;
  detail: (id: string) => Promise<PublicListing | null>;
};

type Result = {
  kind: "products" | "empty" | "faq" | "clarify";
  message: string;
  products: Card[];
  filters?: SearchIntent;
};

const bilingual = (
  lang: Language,
  en: string,
  bn: string
) => (lang === "bn" ? bn : en);

const clarify = (
  lang: Language,
  reason: ClarifyReason
): Result => ({
  kind: "clarify",
  products: [],

  message:
    reason === "private_data"
      ? bilingual(
          lang,
          "I can only search public products and answer general marketplace questions.",
          "আমি শুধু প্রকাশ্য পণ্য খুঁজতে ও সাধারণ মার্কেটপ্লেস প্রশ্নের উত্তর দিতে পারি।"
        )
      : reason === "unsupported"
      ? bilingual(
          lang,
          "I can help you find products or explain shopping and selling. I cannot take account, payment or order actions.",
          "পণ্য খোঁজা ও কেনাবেচার নিয়ম বুঝিয়ে দিতে পারি। অ্যাকাউন্ট, পেমেন্ট বা অর্ডারে পরিবর্তন করতে পারি না।"
        )
      : bilingual(
          lang,
          "Please tell me the product type, budget in BDT, and any preferred condition or location.",
          "পণ্যের ধরন, টাকায় বাজেট, নতুন/পুরোনো এবং পছন্দের এলাকা জানালে খুঁজে দিতে পারব।"
        ),
});

// Marketplace help messages.
const faq: Record<FaqTopic, [string, string]> = {
  buy: [
    "Browse approved products, view the details, sign in and use Buy Now. Confirm the order and payable amount on the checkout screen.",
    "অনুমোদিত পণ্য দেখুন, বিস্তারিত পড়ুন, সাইন ইন করে Buy Now ব্যবহার করুন। Checkout-এ অর্ডার ও মূল্য যাচাই করুন।",
  ],

  sell: [
    "Sign in as a buyer, apply to become a seller, then wait for approval. An approved seller can submit listings for moderation.",
    "Buyer হিসেবে সাইন ইন করে seller হওয়ার আবেদন করুন। অনুমোদনের পর listing জমা দিয়ে review-এর জন্য অপেক্ষা করুন।",
  ],

  payment: [
    "Use only the checkout payment gateways shown by ZOORCA. Never enter card data or passwords in this chat. Check your order/payment history after confirmation.",
    "ZOORCA checkout-এ প্রদর্শিত payment gateway ব্যবহার করুন। এই চ্যাটে কার্ডের তথ্য বা পাসওয়ার্ড দেবেন না। নিশ্চিত হলে order/payment history দেখুন।",
  ],

  delivery: [
    "Check your own order details for shipment and delivery status. Confirm delivery only after receiving the item.",
    "নিজের order details-এ shipment ও delivery status দেখুন। পণ্য হাতে পাওয়ার পরই delivery নিশ্চিত করুন।",
  ],

  wishlist: [
    "Sign in and use the favourite/heart control to save available products. Saving an item does not reserve stock.",
    "সাইন ইন করে heart/favourite দিয়ে পছন্দের পণ্য save করুন। Wishlist-এ রাখলে পণ্য reserve হয় না।",
  ],

  review: [
    "After your verified paid order is delivered, you can leave one star rating and review for that order.",
    "Verified paid order delivered হওয়ার পর সেই অর্ডারে একটি star rating ও review দিতে পারবেন।",
  ],

  account: [
    "Use the sign-in or password recovery page. Do not enter passwords, reset links or personal information in this chat.",
    "Sign-in বা password recovery page ব্যবহার করুন। এই চ্যাটে পাসওয়ার্ড, reset link বা ব্যক্তিগত তথ্য দেবেন না।",
  ],

  refund: [
    "Check your order details and contact marketplace support for your case. I cannot issue or promise a refund.",
    "Order details দেখুন এবং আপনার সমস্যার জন্য marketplace support-এর সঙ্গে যোগাযোগ করুন। আমি refund করতে বা নিশ্চিত করতে পারি না।",
  ],
};

// Screen public chat data before any provider request.
export const preflight = (
  input: ChatInput
): Result | null => {

  const text = [...input.context, input.message,
    ...Object.values(input.previousFilters ?? {}).filter((x): x is string => typeof x === "string")];

  if (text.some(hasSensitiveText)) {
    throw new AiError(
      400,
      "PRIVATE_INPUT",
      "Do not include personal or payment credentials in the shopping assistant."
    );
  }

  if (text.some(isPrivateRequest)) {
    return clarify(input.language, "private_data");
  }

  return null;
};

// Reuse existing marketplace services.
const catalog: Catalog = {
  categories: async () => {
    const rows = await mongoose.connection
      .getClient()
      .db(env.DB_NAME)
      .collection("categories")
      .find(
        { isActive: true },
        {
          projection: { _id: 0, slug: 1 },
          maxTimeMS: 5000,
        }
      )
      .sort({ slug: 1 })
      .limit(100)
      .toArray();

    return rows
      .map((r) => r.slug)
      .filter(
        (x): x is string =>
          typeof x === "string" &&
          x.length <= 100 &&
          /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(x)
      );
  },

  list: async (query) =>
    (await ListingService.list(
      { kind: "public" },
      query
    )).data,

  detail: async (id) => {
    try {
      return await ListingService.detail(
        { kind: "public" },
        id
      );
    } catch (error) {
      if (
        error instanceof ListingError &&
        error.status === 404
      ) {
        return null;
      }

      throw error;
    }
  },
};

// Ensure product still matches every requested filter.
const matches = (
  p: PublicListing,
  q: SearchIntent
) => {
  if (
    p.status !== "active" ||
    p.currency !== "BDT" ||
    !Number.isFinite(p.price) ||
    p.price <= 0
  ) {
    return false;
  }

  if (
    q.category !== null &&
    p.categorySlug !== q.category
  ) {
    return false;
  }

  if (
    q.condition !== null &&
    p.condition !== q.condition
  ) {
    return false;
  }

  if (
    q.minPrice !== null &&
    Math.round(p.price * 100) <
      Math.round(q.minPrice * 100)
  ) {
    return false;
  }

  if (
    q.maxPrice !== null &&
    Math.round(p.price * 100) >
      Math.round(q.maxPrice * 100)
  ) {
    return false;
  }

  if (
    q.location !== null &&
    !p.location
      .toLowerCase()
      .includes(q.location.toLowerCase())
  ) {
    return false;
  }

  if (
    q.q !== null &&
    ![p.title, p.description].some((s) =>
      s.toLowerCase().includes(q.q!.toLowerCase())
    )
  ) {
    return false;
  }

  const exact = (values: string[] | undefined, value: string | null | undefined) =>
    !value || (values ?? []).some(x => x.toLowerCase() === value.toLowerCase());
  return exact(p.sizes, q.size) && exact(p.colors, q.color);
};

// Only expose safe public fields.
const toCard = (p: PublicListing): Card => ({
  id: p.id,
  title: p.title,
  price: p.price,
  currency: p.currency,
  category: p.category,
  categorySlug: p.categorySlug,
  condition: p.condition,
  location: p.location,
  imageUrl: p.images[0] ?? null,
  sizes: p.sizes ?? [],
  colors: p.colors ?? [],
  href: "/listings/" + p.id,
});

export const resolveIntent = async (
  intent: Intent,
  language: Language,
  slugs: string[],
  source: Catalog = catalog
): Promise<Result> => {

  if (intent.kind === "clarify") {
    const r = clarifySchema.safeParse({
      reason: intent.reason,
    });

    if (!r.success) {
      throw new AiError(
        503,
        "AI_UNAVAILABLE",
        "Shopping assistant temporarily unavailable."
      );
    }

    return clarify(language, r.data.reason);
  }

  if (intent.kind === "faq") {
    const r = faqSchema.safeParse({
      topic: intent.topic,
    });

    if (!r.success) {
      throw new AiError(
        503,
        "AI_UNAVAILABLE",
        "Shopping assistant temporarily unavailable."
      );
    }

    return {
      kind: "faq",
      products: [],
      message:
        faq[r.data.topic][language === "bn" ? 1 : 0],
    };
  }

  const parsed = searchSchema.safeParse(intent.args);

  if (!parsed.success) {
    throw new AiError(
      503,
      "AI_UNAVAILABLE",
      "Shopping assistant temporarily unavailable."
    );
  }

  const q = parsed.data;

  if (
    q.category !== null &&
    !slugs.includes(q.category)
  ) {
    return clarify(language, "more_details");
  }

  if (
    [q.q, q.location, q.size, q.color].some(
      (x) =>
        typeof x === "string" &&
        (hasSensitiveText(x) || isPrivateRequest(x))
    )
  ) {
    return clarify(language, "private_data");
  }

  const query: ListingQuery = {
    q: q.q ?? "",
    category: q.category ?? undefined,
    minPrice: q.minPrice ?? undefined,
    maxPrice: q.maxPrice ?? undefined,
    condition: q.condition ?? undefined,
    location: q.location ?? undefined,
    size: q.size ?? undefined,
    color: q.color ?? undefined,
    sort: q.sort,
    page: 1,
    limit: 6,
  };

  const candidates = await source.list(query);

  const ids = [
    ...new Set(
      candidates
        .slice(0, 6)
        .map((p) => p.id)
        .filter((x) => /^[a-f0-9]{24}$/.test(x))
    ),
  ];

  // Recheck real database products before showing them.
  const fresh = await Promise.all(
    ids.map((id) => source.detail(id))
  );

  const products = fresh.flatMap((p, i) =>
    p && p.id === ids[i] && matches(p, q)
      ? [toCard(p)]
      : []
  );

  if (q.sort === "price_asc") {
    products.sort(
      (a, b) =>
        a.price - b.price ||
        a.id.localeCompare(b.id)
    );
  }

    if (q.sort === "price_desc") {
    products.sort(
      (a, b) =>
        b.price - a.price ||
        a.id.localeCompare(b.id)
    );
  }

  return {
    kind: products.length ? "products" : "empty",
    products,
    filters: q,
    message: products.length
      ? bilingual(
          language,
          "Here are currently available matching products from ZOORCA. Check the product page for the latest details.",
          "ZOORCA-তে বর্তমানে পাওয়া যাচ্ছে এমন মিলযুক্ত পণ্যগুলো দেখুন। সর্বশেষ তথ্যের জন্য পণ্যের পেজ খুলুন।"
        )
      : bilingual(
          language,
          "No currently available products match these filters. Try another style, category or budget.",
          "এই ফিল্টারে বর্তমানে কোনো মিলযুক্ত পণ্য পাওয়া যায়নি। অন্য ধরন, বিভাগ বা বাজেট দিয়ে চেষ্টা করুন।"
        ),
  };
};

// Main AI shopping assistant service
export const chat = async (
  config: AiConfig,
  input: ChatInput,
  source: Catalog = catalog,
  infer = classify
): Promise<Result> => {
  const immediate = preflight(input);

  if (immediate) {
    return immediate;
  }

  const slugs = await source.categories();

  const intent = await infer(
    config,
    input,
    slugs
  );

  return resolveIntent(
    intent,
    input.language,
    slugs,
    source
  );
};

export const AiService = {
  chat,
  resolveIntent,
  preflight,
};