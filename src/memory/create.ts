import { join } from "node:path";

import type { MotifvoxConfig } from "../config.js";
import { MotifvoxError } from "../errors.js";
import type { MemoryAdapter } from "../types.js";
import { LocalSqliteMemory } from "./local-sqlite.js";
import { HttpMcpTransport } from "./mcp.js";
import { TeamSharedMemory } from "./teamshared.js";

export function createMemory(config: MotifvoxConfig): MemoryAdapter {
  const local = new LocalSqliteMemory({
    filename: join(config.dataDir, "motifvox.sqlite"),
    snapshotDir: config.dataDir,
  });
  if (config.memory === "local") return local;
  if (!config.teamshared) {
    local.close();
    throw new MotifvoxError(
      "config",
      "TeamShared memory requires TEAMSHARED_MCP_URL and TEAMSHARED_API_KEY.",
    );
  }
  return new TeamSharedMemory(local, new HttpMcpTransport({
    url: config.teamshared.mcpUrl,
    apiKey: config.teamshared.apiKey,
  }), {
    agent: config.agent,
    ...(config.namespace ? { namespace: config.namespace } : {}),
    ...(config.github ? { github: config.github } : {}),
    ...(config.repo ? { repo: config.repo } : {}),
    ...(config.workParentId ? { workParentId: config.workParentId } : {}),
  });
}
