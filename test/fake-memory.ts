import { TeamSharedMemory } from "../src/memory/teamshared.js";
import type { McpTransport } from "../src/memory/mcp.js";
import type { TeamSharedOptions } from "../src/memory/teamshared.js";

export interface FakeTeamShared {
  memory: TeamSharedMemory;
  transport: McpTransport;
  calls: { name: string; args: Record<string, unknown> }[];
  store: Map<string, { content: string; tags: string[] }>;
}

export function fakeTeamShared(options?: {
  failConnect?: boolean;
  failRemember?: boolean;
  failCommit?: boolean;
  team?: TeamSharedOptions;
}): FakeTeamShared {
  const store = new Map<string, { content: string; tags: string[] }>();
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const transport: McpTransport = {
    async connect() {
      if (options?.failConnect) throw new Error("connection refused");
    },
    async callTool(name, args) {
      calls.push({ name, args });
      if (options?.failRemember && name === "memory_remember") throw new Error("remote remember failed");
      if (options?.failCommit && name === "context_commit") throw new Error("remote commit failed");
      if (name === "memory_skill_get") throw new Error("skill not found");
      if (name === "memory_remember") {
        const subject = String(args.subject ?? "");
        store.set(subject, {
          content: String(args.content),
          tags: Array.isArray(args.tags) ? args.tags.map(String) : [],
        });
        return { id: "mem_1" };
      }
      if (name === "memory_recall") return recall(store, args);
      if (name === "context_prepare") {
        return { additional_context: "remote voice note", session_id: "ses_remote" };
      }
      if (name === "context_commit") return { ok: true, session_id: args.session_id };
      if (name === "request_gated_approval") return { id: "gate_1", gate: args.gate };
      if (name === "agent_create") return { slug: args.slug };
      if (name === "review_decide") return { ok: true, decision: args.decision };
      return { ok: true };
    },
  };
  return { memory: new TeamSharedMemory(transport, options?.team), transport, calls, store };
}

function recall(
  store: Map<string, { content: string; tags: string[] }>,
  args: Record<string, unknown>,
): { records: { subject: string; content: string }[] } {
  const filters = args.filters;
  const subject = stringField(filters, "subject");
  const tags = stringListField(filters, "tags");
  const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
  if (subject) {
    const row = store.get(subject);
    return row ? { records: [{ subject, content: row.content }] } : { records: [] };
  }
  const records = [...store.entries()]
    .filter(([, row]) => tags.every((tag) => row.tags.includes(tag)))
    .filter(([key, row]) => (query ? matchesQuery(`${key}\n${row.content}`, query) : true))
    .map(([key, row]) => ({ subject: key, content: row.content }));
  return { records };
}

function matchesQuery(haystack: string, query: string): boolean {
  const hay = haystack.toLowerCase();
  return query.split(/\s+/).every((token) => token.length === 0 || hay.includes(token));
}

function stringField(value: unknown, key: string): string {
  if (!value || typeof value !== "object" || !(key in value)) return "";
  const found = (value as Record<string, unknown>)[key];
  return typeof found === "string" ? found : "";
}

function stringListField(value: unknown, key: string): string[] {
  if (!value || typeof value !== "object" || !(key in value)) return [];
  const found = (value as Record<string, unknown>)[key];
  return Array.isArray(found) ? found.map(String) : [];
}
