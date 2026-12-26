import "dotenv/config";
import assert from "node:assert/strict";

import { readAiConfig } from "../modules/ai/ai.config.js";
import { classify } from "../modules/ai/ai.provider.js";
import { chatSchema } from "../modules/ai/ai.validation.js";

const config = {
  provider: "gemini" as const,
  key: "synthetic-gemini-test-key-not-real",
  model: "gemini-3.5-flash-lite",
};

const filters = {
  q: null,
  category: "footwear",
  minPrice: null,
  maxPrice: 3000,
  condition: "new",
  location: null,
  size: null,
  color: null,
  sort: "price_asc",
};

const input = chatSchema.parse({
  message: "৩০০০ টাকার মধ্যে নতুন জুতা দেখাও",
  language: "bn",
});

const response = (
  name: string,
  args: unknown
) => ({
  candidates: [
    {
      finishReason: "STOP",
      content: {
        parts: [
          {
            functionCall: {
              name,
              args,
            },
          },
        ],
      },
    },
  ],
});

async function main() {
  // CHECK 1: Gemini configuration.
  assert.deepEqual(
    readAiConfig({
      ZOORCA_AI_ENABLED: "true",
      AI_PROVIDER: "gemini",
      GEMINI_API_KEY: config.key,
      GEMINI_MODEL: config.model,
    }),
    config
  );

  assert.equal(
    readAiConfig({
      ZOORCA_AI_ENABLED: "false",
      AI_PROVIDER: "gemini",
      GEMINI_API_KEY: config.key,
    }),
    null
  );

  assert.equal(
    readAiConfig({
      ZOORCA_AI_ENABLED: "true",
      AI_PROVIDER: "gemini",
      OPENAI_API_KEY: config.key,
    }),
    null
  );

  console.log("PASS: Gemini provider configuration");

  // CHECK 2: Mock Gemini API request.
  let calls = 0;

  const fakeFetch: typeof fetch = async (url, init) => {
    calls++;

    assert.equal(
      url,
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent"
    );

    assert.equal(init?.method, "POST");
    assert.equal(init?.redirect, "error");

    const headers = new Headers(init?.headers);

    assert.equal(
      headers.get("x-goog-api-key"),
      config.key
    );

    const body = JSON.parse(String(init?.body));

    assert.equal(
      body.toolConfig.functionCallingConfig.mode,
      "ANY"
    );

    assert.equal(
      body.generationConfig.maxOutputTokens,
      1024
    );

    assert.equal(
      body.tools[0].functionDeclarations.length,
      3
    );

    assert(!String(init?.body).includes(config.key));

    return Response.json(
      response("search_listings", filters)
    );
  };

  const result = await classify(
    config,
    input,
    ["footwear"],
    fakeFetch
  );

  assert.equal(calls, 1);

  assert.deepEqual(result, {
    kind: "search",
    args: filters,
  });

  console.log("PASS: Gemini function calling and BDT filters");

  // CHECK 3: Invalid provider responses.
  for (const bad of [
    response("unknown_function", {}),

    response("search_listings", {
      ...filters,
      ownerId: "invalid",
    }),

    response("search_listings", {
      ...filters,
      maxPrice: -100,
    }),

    { candidates: [] },
  ]) {
    await assert.rejects(() =>
      classify(
        config,
        input,
        ["footwear"],
        async () => Response.json(bad)
      )
    );
  }

  console.log("PASS: Invalid Gemini tool responses rejected");

  // CHECK 4: Provider unavailable.
  await assert.rejects(() =>
    classify(
      config,
      input,
      ["footwear"],
      async () =>
        new Response("Rate limited", {
          status: 429,
        })
    )
  );

  console.log("PASS: Gemini rate limit failure handled");

  console.log(
    "ALL 4 GEMINI OFFLINE CHECKS PASSED"
  );
}

main().catch((error) => {
  console.error(
    "FAIL: Gemini offline test (" +
    (error instanceof Error
      ? error.name
      : "UnknownError") +
    ")"
  );

  process.exitCode = 1;
});