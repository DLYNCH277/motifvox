import { MotifvoxError } from "../errors.js";
import { jsonRecord } from "../text.js";
import type { LlmCompletionRequest, LlmProvider } from "../types.js";

export interface OpenAiCompatibleOptions {
  apiKey: string;
  baseUrl: string;
  model: string;
  fetchImpl?: typeof fetch;
}

/** Chat completions client for any OpenAI-compatible host. */
export class OpenAiCompatibleProvider implements LlmProvider {
  readonly id = "openai-compatible";
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: OpenAiCompatibleOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async complete(request: LlmCompletionRequest): Promise<string> {
    const base = this.options.baseUrl.replace(/\/$/, "");
    const response = await this.fetchImpl(`${base}/chat/completions`, {
      method: "POST",
      signal: AbortSignal.timeout(20_000),
      headers: {
        authorization: `Bearer ${this.options.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: request.model ?? this.options.model,
        temperature: request.temperature ?? 0.7,
        messages: request.messages,
      }),
    });
    const body = await response.text();
    if (!response.ok) {
      throw new MotifvoxError("llm_error", `LLM request failed (${response.status}).`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body) as unknown;
    } catch (error) {
      throw new MotifvoxError("llm_error", "LLM response was not JSON.", { cause: error });
    }
    const content = readContent(parsed);
    if (!content) {
      throw new MotifvoxError("llm_error", "LLM response did not include message content.");
    }
    return content;
  }
}

function readContent(value: unknown): string | null {
  const record = jsonRecord(value);
  if (!record || !Array.isArray(record.choices)) return null;
  const choice = jsonRecord(record.choices[0]);
  const message = choice ? jsonRecord(choice.message) : null;
  if (!message) return null;
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return null;
  const text = message.content
    .map((part) => {
      const row = jsonRecord(part);
      return row && typeof row.text === "string" ? row.text : "";
    })
    .join("");
  return text.length > 0 ? text : null;
}
