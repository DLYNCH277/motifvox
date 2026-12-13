import { TeamSharedMemory } from "../src/memory/teamshared.js";
import type { McpTransport } from "../src/memory/mcp.js";
import type { TeamSharedOptions } from "../src/memory/teamshared.js";

/**
 * A stand-in for TeamShared that keeps every write.
 * One subject can have many rows. A tag query returns at most 20.
 * A filter that matches nothing comes back relaxed, with a row for another brand.
 * A subject query also includes one extra row so the caller has to check the subject.
 */
export interface FakeRow {
  subject: string;
  content: string;
  tags: string[];
  createdAt: string;
}

export interface FakeTeamShared {
  memory: TeamSharedMemory;
  transport: McpTransport;
  calls: { name: string; args: Record<string, unknown> }[];
  rows: FakeRow[];
  plant(row: { subject: string; content: string; tags?: string[]; createdAt?: string }): void;
}

const PAGE = 20;

const DECOY: FakeRow = {
  subject: "motifvox:note:other-brand",
  content: "loose recall for a different brand",
  tags: ["motifvox", "brand:other-brand", "note"],
  createdAt: "1999-01-01T00:00:00.000Z",
};

export function fakeTeamShared(options?: {
  failConnect?: boolean;
  failRemember?: boolean;
  /** Throw on the remember call after this many have succeeded. */
  failRememberAfter?: number;
  /** Throw when a remember subject matches. */
  failRememberSubject?: (subject: string) => boolean;
  failCommit?: boolean;
  team?: TeamSharedOptions;
}): FakeTeamShared {
  const rows: FakeRow[] = [];
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  let remembered = 0;
  let clock = 0;
  const plant = (row: { subject: string; content: string; tags?: string[]; createdAt?: string }): void => {
    clock += 1;
    rows.push({
      subject: row.subject,
      content: row.content,
      tags: row.tags ?? ["motifvox"],
      createdAt: row.createdAt ?? stamp(clock),
    });
  };
  const transport: McpTransport = {
    async connect() {
      if (options?.failConnect) throw new Error("connection refused");
    },
    async callTool(name, args) {
      calls.push({ name, args });
      if (name === "memory_skill_get") throw new Error("skill not found");
      if (name === "memory_remember") {
        const subject = String(args.subject ?? "");
        if (options?.failRemember) throw new Error("remote remember failed");
        if (options?.failRememberSubject?.(subject)) throw new Error("remote remember failed");
        if (options?.failRememberAfter !== undefined && remembered >= options.failRememberAfter) {
          throw new Error("remote remember failed");
        }
        remembered += 1;
        plant({
          subject,
          content: String(args.content),
          tags: Array.isArray(args.tags) ? args.tags.map(String) : [],
        });
        return { id: `mem_${remembered}` };
      }
      if (name === "memory_recall") return recall(rows, args);
      if (name === "context_prepare") {
        return { additional_context: "remote voice note", session_id: "ses_remote" };
      }
      if (name === "context_commit") {
        if (options?.failCommit) throw new Error("remote commit failed");
        return { ok: true, session_id: args.session_id };
      }
      if (name === "request_gated_approval") return { id: "gate_1", gate: args.gate };
      if (name === "agent_create") return { slug: args.slug };
      if (name === "review_decide") return { ok: true, decision: args.decision };
      return { ok: true };
    },
  };
  return { memory: new TeamSharedMemory(transport, options?.team), transport, calls, rows, plant };
}

function recall(rows: FakeRow[], args: Record<string, unknown>): { filter_relaxed?: boolean; records: object[] } {
  const filters = args.filters;
  const subject = stringField(filters, "subject");
  const tags = stringListField(filters, "tags");
  const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
  const offset = typeof args.offset === "number" && args.offset > 0 ? args.offset : 0;
  let matched: FakeRow[];
  let relaxed = false;
  if (subject) {
    matched = rows.filter((row) => row.subject === subject);
  } else {
    matched = rows.filter((row) => tags.every((tag) => row.tags.includes(tag)));
    if (query) matched = matched.filter((row) => matchesQuery(`${row.subject}\n${row.content}`, query));
    if (matched.length === 0) {
      relaxed = true;
      matched = rows.filter((row) => (query ? matchesQuery(`${row.subject}\n${row.content}`, query) : true));
    }
  }
  const page = matched.slice(offset, offset + PAGE);
  const visible = page.length < PAGE ? [...page, DECOY] : page;
  return {
    ...(relaxed ? { filter_relaxed: true } : {}),
    records: visible.map((row) => ({
      subject: row.subject,
      content: row.content,
      tags: row.tags,
      created_at: row.createdAt,
      updated_at: row.createdAt,
    })),
  };
}

function stamp(clock: number): string {
  return new Date(Date.UTC(2020, 0, 1) + clock * 1000).toISOString();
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
