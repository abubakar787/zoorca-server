export type AiConfig = {
  provider?: "openai" | "gemini" | "groq";
  key: string;
  model: string;
};

export const readAiConfig = (
  raw: NodeJS.ProcessEnv = process.env
): AiConfig | null => {
  if (raw.ZOORCA_AI_ENABLED !== "true") {
    return null;
  }

  const provider = raw.AI_PROVIDER || "openai";

  if (
    provider !== "openai" &&
    provider !== "gemini" &&
    provider !== "groq"
  ) {
    return null;
  }

  let key = "";
  let model = "";

  switch (provider) {
    case "groq":
      key = raw.GROQ_API_KEY?.trim() ?? "";
      model =
        raw.GROQ_MODEL?.trim() ||
        "openai/gpt-oss-20b";
      break;

    case "gemini":
      key = raw.GEMINI_API_KEY?.trim() ?? "";
      model =
        raw.GEMINI_MODEL?.trim() ||
        "gemini-3.5-flash-lite";
      break;

    default:
      key = raw.OPENAI_API_KEY?.trim() ?? "";
      model =
        raw.OPENAI_MODEL?.trim() ||
        "gpt-6-luna";
  }

  if (
    key.length < 20 ||
    key.length > 512 ||
    /\s/.test(key) ||
    !/^[a-zA-Z0-9._:/-]{1,100}$/.test(model)
  ) {
    return null;
  }

  if (provider === "openai") {
    return { key, model };
  }

  return {
    provider,
    key,
    model,
  };
};