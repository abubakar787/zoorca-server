import "dotenv/config";
import assert from "node:assert/strict";

async function main() {
  const key = process.env.GROQ_API_KEY;

  assert(key, "GROQ_API_KEY is required");

  const response = await fetch(
    "https://api.groq.com/openai/v1/chat/completions",
    {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(30_000),

      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },

      body: JSON.stringify({
        model: "openai/gpt-oss-20b",
        max_completion_tokens: 1024,

        messages: [
          {
            role: "user",
            content:
              "৩০০০ টাকার মধ্যে নতুন জুতা দেখাও। Call search_listings.",
          },
        ],

        tools: [
          {
            type: "function",
            function: {
              name: "search_listings",
              description:
                "Search public footwear products. Prices are BDT.",

              parameters: {
                type: "object",

                properties: {
                  category: {
                    type: "string",
                    enum: ["footwear"],
                  },

                  maxPrice: {
                    type: "number",
                  },

                  condition: {
                    type: "string",
                    enum: ["new", "used"],
                  },
                },

                required: [
                  "category",
                  "maxPrice",
                  "condition",
                ],

                additionalProperties: false,
              },
            },
          },
        ],

        tool_choice: "required",
      }),
    }
  );

  console.log("GROQ HTTP STATUS:", response.status);

  assert.equal(response.status, 200);

  const data = await response.json();

  const calls =
    data.choices?.[0]?.message?.tool_calls;

  assert(Array.isArray(calls));
  assert.equal(calls.length, 1);

  assert.equal(
    calls[0].function.name,
    "search_listings"
  );

  const args = JSON.parse(
    calls[0].function.arguments
  );

  assert.equal(args.category, "footwear");
  assert.equal(args.maxPrice, 3000);
  assert.equal(args.condition, "new");

  console.log("PASS: Groq API access");
  console.log("PASS: Bangla shopping query");
  console.log("PASS: Function calling with BDT price");
  console.log("ALL GROQ ACCESS CHECKS PASSED");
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