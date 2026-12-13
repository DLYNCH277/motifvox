import type { MotifvoxConfig } from "../config.js";
import { MotifvoxError } from "../errors.js";
import type { McpTransport } from "./mcp.js";
import { HttpMcpTransport } from "./mcp.js";
import { TeamSharedMemory } from "./teamshared.js";

export function requireTeamSharedConfig(config: MotifvoxConfig): { mcpUrl: string; apiKey: string } {
  if (config.localModeRequested) {
    throw new MotifvoxError(
      "config",
      "Motifvox requires TeamShared. Local-only mode has been removed. Set TEAMSHARED_MCP_URL and TEAMSHARED_API_KEY. Nothing was written.",
    );
  }
  if (!config.teamshared) {
    throw new MotifvoxError(
      "config",
      "TeamShared is required. Set TEAMSHARED_MCP_URL and TEAMSHARED_API_KEY. Nothing was written.",
    );
  }
  return config.teamshared;
}

export function createMemory(config: MotifvoxConfig, transport?: McpTransport): TeamSharedMemory {
  const teamshared = requireTeamSharedConfig(config);
  const mcp =
    transport ??
    new HttpMcpTransport({
      url: teamshared.mcpUrl,
      apiKey: teamshared.apiKey,
    });
  return new TeamSharedMemory(mcp, {
    ...(config.agent ? { agent: config.agent } : {}),
    ...(config.namespace ? { namespace: config.namespace } : {}),
    ...(config.github ? { github: config.github } : {}),
    ...(config.repo ? { repo: config.repo } : {}),
    ...(config.workParentId ? { workParentId: config.workParentId } : {}),
  });
}
