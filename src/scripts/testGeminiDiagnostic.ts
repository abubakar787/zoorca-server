import "dotenv/config";

import assert from "node:assert/strict";

import { env } from "../config/env.js";
import { readAiConfig } from "../modules/ai/ai.config.js";
import { classify } from "../modules/ai/ai.provider.js";
import { chatSchema } from "../modules/ai/ai.validation.js";

async function main() {
  assert.equal(env.NODE_ENV, "development");
  assert.equal(env.DB_NAME, "zoorca_dev");

  const config = readAiConfig();

  assert(config);
  assert.equal(config.provider, "gemini");

  console.log("Provider: Gemini");
  console.log("Model:", config.model);

  const diagnosticFetch: typeof fetch = async (
    url,
    init
  ) => {
    console.log("Sending Gemini request...");

    const response = await fetch(url, init);

    console.log("GEMINI HTTP STATUS:", response.status);

    try {
      const data = await response.clone().json();

      if (!response.ok) {
        const message = String(
          data.error?.message ?? ""
        ).toLowerCase();

        const hints = [
          "schema",
          "parameters",
          "nullable",
          "additionalproperties",
          "function",
          "type",
          "enum",
          "required",
          "model",
          "quota",
          "api key",
          "billing",
        ].filter((hint) => message.includes(hint));

        console.log(
          "ERROR HINTS:",
          hints.join(", ") || "None"
        );

      } else {
        const candidate = data.candidates?.[0];

        const reasons = [
          "STOP",
          "MAX_TOKENS",
          "SAFETY",
          "OTHER",
          "MALFORMED_FUNCTION_CALL",
          "UNEXPECTED_TOOL_CALL",
        ];

        const reason = candidate?.finishReason;

        console.log(
          "FINISH REASON:",
          reasons.includes(reason)
            ? reason
            : "OTHER_OR_MISSING"
        );

        const parts = candidate?.content?.parts;

        const calls = Array.isArray(parts)
          ? parts.filter(
              (part) => part?.functionCall
            )
          : [];

        console.log("FUNCTION CALL COUNT:", calls.length);

        const args = calls[0]?.functionCall?.args;

        if (args && typeof args === "object") {
          const expectedFields = [
            "q",
            "category",
            "minPrice",
            "maxPrice",
            "condition",
            "location",
            "sort",
          ];

          const missing = expectedFields.filter(
            (field) =>
              !Object.prototype.hasOwnProperty.call(
                args,
                field
              )
          );

          console.log(
            "MISSING SEARCH FIELDS:",
            missing.join(", ") || "None"
          );
        }
      }

    } catch {
      console.log("Unable to inspect response format");
    }

    return response;
  };

  const input = chatSchema.parse({
    message: "৩০০০ টাকার মধ্যে নতুন জুতা দেখাও",
    language: "bn",
  });

  const result = await classify(
    config,
    input,
    ["footwear"],
    diagnosticFetch
  );

  console.log("Intent:", result.kind);
  console.log("GEMINI DIAGNOSTIC PASSED");
}

main().catch((error) => {
  console.error(
    "DIAGNOSTIC FAILED:",
    error instanceof Error
      ? error.name
      : "UnknownError"
  );

  process.exitCode = 1;
});