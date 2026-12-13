import type { MotifvoxConfig } from "./config.js";
import { OpenAiCompatibleProvider } from "./draft/openai.js";
import { MotifvoxError } from "./errors.js";
import { XApiV2Client } from "./listen/x-client.js";
import type { LlmProvider, XReader } from "./types.js";

export function createLlmProvider(config: MotifvoxConfig): LlmProvider {
  if (!config.llm.apiKey) {
    throw new MotifvoxError("config", "Drafting requires LLM_API_KEY.");
  }
  return new OpenAiCompatibleProvider({
    apiKey: config.llm.apiKey,
    baseUrl: config.llm.baseUrl,
    model: config.llm.model,
  });
}

export function createXReader(config: MotifvoxConfig): XReader {
  if (!config.xBearerToken) {
    throw new MotifvoxError("config", "Listening requires X_BEARER_TOKEN.");
  }
  return new XApiV2Client({ bearerToken: config.xBearerToken });
}
