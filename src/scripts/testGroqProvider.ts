import "dotenv/config";
import assert from "node:assert/strict";

import { readAiConfig } from "../modules/ai/ai.config.js";
import { classify } from "../modules/ai/ai.provider.js";
import { chatSchema } from "../modules/ai/ai.validation.js";

const config = {
  provider: "groq" as const,
  key: "synthetic-groq-key-not-real",
  model: "openai/gpt-oss-20b",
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

const response = (name: string, args: unknown) => ({
  choices: [
    {
      finish_reason: "tool_calls",
      message: {
        tool_calls: [
          {
            type: "function",
            function: {
              name,
              arguments: JSON.stringify(args),
            },
          },
        ],
      },
    },
  ],
});

async function main() {
  // CHECK 1: Safe configuration.
  assert.deepEqual(
    readAiConfig({
      ZOORCA_AI_ENABLED: "true",
      AI_PROVIDER: "groq",
      GROQ_API_KEY: config.key,
      GROQ_MODEL: config.model,
    }),
    config
  );

  assert.equal(
    readAiConfig({
      ZOORCA_AI_ENABLED: "false",
      AI_PROVIDER: "groq",
      GROQ_API_KEY: config.key,
    }),
    null
  );

  console.log("PASS: Groq configuration");

  // CHECK 2: Mock provider request.
  let calls = 0;

  const fakeFetch: typeof fetch = async (url, init) => {
    calls++;

    assert.equal(
      url,
      "https://api.groq.com/openai/v1/chat/completions"
    );

    assert.equal(init?.method, "POST");
    assert.equal(init?.redirect, "error");

    const body = JSON.parse(String(init?.body));

    assert.equal(body.model, config.model);
    assert.equal(body.tool_choice, "required");
    assert.equal(body.parallel_tool_calls, false);
    assert.equal(body.tools.length, 3);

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

  console.log(
    "PASS: Groq function calling and correct endpoint"
  );

  // CHECK 3: Invalid provider data.
  for (const invalid of [
    response("unknown_tool", {}),

    response("search_listings", {
      ...filters,
      maxPrice: -200,
    }),

    response("search_listings", {
      ...filters,
      ownerId: "invalid",
    }),

    { choices: [] },
  ]) {
    await assert.rejects(() =>
      classify(
        config,
        input,
        ["footwear"],
        async () => Response.json(invalid)
      )
    );
  }

  console.log("PASS: Invalid tool responses rejected");

  // CHECK 4: Provider rate limit.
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

  console.log("PASS: Groq rate limit error handling");

  console.log("ALL 4 GROQ OFFLINE CHECKS PASSED");
}

main().catch((error) => {
  console.error(
    "GROQ TEST FAILED:",
    error instanceof Error
      ? error.name
      : "UnknownError"
  );

  process.exitCode = 1;
});