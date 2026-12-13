import { MotifvoxError } from "./errors.js";

export interface MotifvoxConfig {
  /** True when MOTIFVOX_MEMORY=local. That mode has been removed. */
  localModeRequested: boolean;
  brandId?: string;
  github?: string;
  repo?: string;
  namespace?: string;
  /** Set only when MOTIFVOX_AGENT is set. Omitted so the API key's own agent owns the session. */
  agent?: string;
  workParentId?: string;
  teamsharedUrl?: string;
  teamsharedKeySet: boolean;
  teamshared?: { mcpUrl: string; apiKey: string };
  xBearerToken?: string;
  llm: { baseUrl: string; apiKey?: string; model: string };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): MotifvoxConfig {
  const memoryRaw = envStr(env, "MOTIFVOX_MEMORY");
  if (memoryRaw && memoryRaw !== "teamshared" && memoryRaw !== "local") {
    throw new MotifvoxError(
      "config",
      `MOTIFVOX_MEMORY=${memoryRaw} is not used. Motifvox requires TeamShared.`,
    );
  }
  const mcpUrl = envStr(env, "TEAMSHARED_MCP_URL");
  const apiKey = envStr(env, "TEAMSHARED_API_KEY");
  const brandId = envStr(env, "MOTIFVOX_BRAND_ID");
  const github = envStr(env, "MOTIFVOX_GITHUB");
  const repo = envStr(env, "MOTIFVOX_REPO");
  const namespace = envStr(env, "MOTIFVOX_NAMESPACE");
  const agent = envStr(env, "MOTIFVOX_AGENT");
  const workParentId = envStr(env, "MOTIFVOX_WORK_PARENT_ID");
  const xBearerToken = envStr(env, "X_BEARER_TOKEN");
  const llmKey = envStr(env, "LLM_API_KEY");
  return {
    localModeRequested: memoryRaw === "local",
    ...(brandId ? { brandId } : {}),
    ...(github ? { github } : {}),
    ...(repo ? { repo } : {}),
    ...(namespace ? { namespace } : {}),
    ...(agent ? { agent } : {}),
    ...(workParentId ? { workParentId } : {}),
    ...(mcpUrl ? { teamsharedUrl: mcpUrl } : {}),
    teamsharedKeySet: Boolean(apiKey),
    ...(mcpUrl && apiKey ? { teamshared: { mcpUrl, apiKey } } : {}),
    ...(xBearerToken ? { xBearerToken } : {}),
    llm: {
      baseUrl: envStr(env, "LLM_BASE_URL") ?? "https://api.openai.com/v1",
      ...(llmKey ? { apiKey: llmKey } : {}),
      model: envStr(env, "LLM_MODEL") ?? "gpt-4o-mini",
    },
  };
}

export function envStr(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const value = env[key];
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}
