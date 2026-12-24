import "dotenv/config";
import assert from "node:assert/strict";

import { env } from "../config/env.js";
import { readAiConfig } from "../modules/ai/ai.config.js";

type Json = Record<string, unknown>;

const obj = (value: unknown): value is Json =>
  !!value &&
  typeof value === "object" &&
  !Array.isArray(value);

const base = "http://localhost:5000";
const origin = "http://localhost:3000";

const call = async (
  path: string,
  body?: Json
) => {
  const response = await fetch(base + path, {
    method: body ? "POST" : "GET",

    headers: {
      Origin: origin,
      "Content-Type": "application/json",
    },

    ...(body ? { body: JSON.stringify(body) } : {}),

    signal: AbortSignal.timeout(60_000),
    redirect: "error",
  });

  const json: unknown = await response.json();

  assert(obj(json));

  return {
    status: response.status,
    json,
  };
};

async function main() {
  assert.equal(env.NODE_ENV, "development");
  assert.equal(env.DB_NAME, "zoorca_dev");
  assert.equal(env.BETTER_AUTH_URL, base);
  assert.equal(env.CLIENT_URL, origin);

  const config = readAiConfig();

  assert(config, "AI configuration is disabled or invalid");

  assert.equal(
    config.provider,
    "groq",
    "AI_PROVIDER must be groq"
  );

  const health = await call("/api/v1/ai/status");

  assert.equal(health.status, 200);
  assert(obj(health.json.data));
  assert.equal(health.json.data.enabled, true);
  assert.equal(health.json.data.provider, "groq");

  console.log("PASS: Groq configuration verified");

  console.log("Sending one real Groq shopping query...");

  const result = await call("/api/v1/ai/chat", {
    message: "৩০০০ টাকার মধ্যে নতুন জুতা দেখাও",
    language: "bn",
  });

  assert.equal(result.status, 200);
  assert(obj(result.json.data));

  const data = result.json.data;

  assert.equal(data.kind, "products");

  assert(
    Array.isArray(data.products) &&
    data.products.length > 0 &&
    data.products.length <= 6
  );

  assert(obj(data.filters));
  assert.equal(data.filters.category, "footwear");
  assert.equal(data.filters.condition, "new");
  assert.equal(data.filters.maxPrice, 3000);

  for (const product of data.products) {
    assert(obj(product));

    assert(typeof product.id === "string");
    assert(typeof product.price === "number");
    assert(product.price <= 3000);

    assert.equal(product.currency, "BDT");
    assert.equal(product.categorySlug, "footwear");
    assert.equal(product.condition, "new");

    const detail = await call(
      "/api/v1/listings/" + product.id
    );

    assert.equal(detail.status, 200);
    assert(obj(detail.json.data));

    assert.equal(
      product.price,
      detail.json.data.price
    );

    assert.equal(
      product.title,
      detail.json.data.title
    );

    assert.equal(
      product.href,
      "/listings/" + product.id
    );
  }

  console.log(
    "PASS: Real Groq Bangla search and exact MongoDB product prices"
  );

  console.log("ALL LIVE GROQ AI CHECKS PASSED");
}

main().catch((error) => {
  console.error(
    "FAIL: Live Groq test (" +
    (error instanceof Error
      ? error.name
      : "UnknownError") +
    ")"
  );

  const e = error as {
    actual?: unknown;
    expected?: unknown;
  };

  if (
    typeof e.actual === "number" &&
    typeof e.expected === "number"
  ) {
    console.error(
      "HTTP/value actual: " +
      e.actual +
      "; expected: " +
      e.expected
    );
  }

  process.exitCode = 1;
});