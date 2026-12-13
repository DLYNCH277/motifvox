import { TeamSharedMemory } from "../src/memory/teamshared.js";
import type { McpTransport } from "../src/memory/mcp.js";
import type { TeamSharedOptions } from "../src/memory/teamshared.js";

/**
 * Stand-in for the TeamShared that was checked live.
 * k defaults to 8 and there is no next page. A second write with the same
 * subject supersedes the first. A filter that matches nothing comes back
 * with filter_relaxed and unrelated rows. Subject and tag matches are exact
 * and case-insensitive. context_commit stores each fact itself.
 */
export interface FakeRow {
  id: string;
  subject: string;
  content: string;
  tags: string[];
  createdAt: string;
  status: "active" | "superseded" | "merged";
  kind: string;
  pillar: string;
  supersededBy?: string;
}

export interface FakeTeamShared {
  memory: TeamSharedMemory;
  transport: McpTransport;
  calls: { name: string; args: Record<string, unknown> }[];
  rows: FakeRow[];
  plant(row: {
    subject: string;
    content: string;
    tags?: string[];
    createdAt?: string;
    status?: "active" | "superseded" | "merged";
    kind?: string;
    pillar?: string;
    supersededBy?: string;
  }): void;
}

const FILTER_KEYS = new Set(["kind", "pillar", "subject", "tags", "since", "until"]);
const DEFAULT_K = 8;

export function fakeTeamShared(options?: {
  failConnect?: boolean;
  failRemember?: boolean;
  /** Throw on the remember call after this many have succeeded. */
  failRememberAfter?: number;
  /** Throw when a remember subject matches. */
  failRememberSubject?: (subject: string) => boolean;
  failCommit?: boolean;
  /** Let this many context_commit calls succeed, then fail. */
  failCommitAfter?: number;
  team?: TeamSharedOptions;
}): FakeTeamShared {
  const rows: FakeRow[] = [];
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  let remembered = 0;
  let commits = 0;
  let clock = 0;
  const retrieved = new Map<string, string>();
  const plant = (row: {
    subject: string;
    content: string;
    tags?: string[];
    createdAt?: string;
    status?: "active" | "superseded" | "merged";
    kind?: string;
    pillar?: string;
    supersededBy?: string;
  }): FakeRow => {
    clock += 1;
    const stored: FakeRow = {
      id: `mem_${clock}`,
      subject: row.subject,
      content: row.content,
      tags: row.tags ?? ["motifvox"],
      createdAt: row.createdAt ?? stamp(clock),
      status: row.status ?? "active",
      kind: row.kind ?? "note",
      pillar: row.pillar ?? "semantic",
      ...(row.supersededBy ? { supersededBy: row.supersededBy } : {}),
    };
    rows.push(stored);
    return stored;
  };
  const supersede = (subject: string, replacementId: string): { id: string; status: "superseded" }[] => {
    const replaced: { id: string; status: "superseded" }[] = [];
    for (const row of rows) {
      if (row.status !== "active") continue;
      if (row.subject.toLowerCase() !== subject.toLowerCase()) continue;
      row.status = "superseded";
      row.supersededBy = replacementId;
      replaced.push({ id: row.id, status: "superseded" });
    }
    return replaced;
  };
  const transport: McpTransport = {
    async connect() {
      if (options?.failConnect) throw new Error("connection refused");
    },
    async callTool(name, args) {
      calls.push({ name, args });
      if (name === "memory_skill_get") throw new Error(`No active skill named '${String(args.name ?? "motifvox-voice")}'`);
      if (name === "memory_session_open") return { session_id: "ses_open" };
      if (name === "memory_get") {
        const ids = Array.isArray(args.ids) ? args.ids.map(String) : [];
        if (ids.length > 25) throw new Error("memory_get takes at most 25 ids");
        return { records: rows.filter((row) => ids.includes(row.id)).map((row) => toRecord(row, row.content.length)) };
      }
      if (name === "memory_remember") {
        const subject = String(args.subject ?? "");
        if (options?.failRemember) throw new Error("remote remember failed");
        if (options?.failRememberSubject?.(subject)) throw new Error("remote remember failed");
        if (options?.failRememberAfter !== undefined && remembered >= options.failRememberAfter) {
          throw new Error("remote remember failed");
        }
        remembered += 1;
        const id = `mem_${remembered}`;
        const content = String(args.content);
        const replaced = [
          ...(subject ? supersede(subject, id) : []),
          ...mergeIdentical(rows, content, subject, id),
        ];
        clock += 1;
        rows.push({
          id,
          subject,
          content,
          tags: Array.isArray(args.tags) ? args.tags.map(String) : [],
          createdAt: stamp(clock),
          status: "active",
          kind: typeof args.kind === "string" ? args.kind : "note",
          pillar: args.kind === "event" ? "episodic" : "semantic",
        });
        return { memory_id: id, replaced };
      }
      if (name === "memory_recall") return recall(rows, args, retrieved);
      if (name === "context_prepare") {
        return {
          additional_context: "ORG SOUL: unrelated private notes about another client",
          session_id: args.session_id ?? "ses_remote",
        };
      }
      if (name === "context_retrieve") {
        const ref = String(args.ref ?? "");
        const content = retrieved.get(ref);
        return content ? { ref, found: true, content } : { ref, found: false, content: "" };
      }
      if (name === "context_commit") {
        if (typeof args.agent === "string" && args.agent !== "Motifvox") {
          throw new Error(`permission_denied: session ${String(args.session_id ?? "ses_open")} belongs to another agent`);
        }
        if (options?.failCommit) throw new Error("remote commit failed");
        commits += 1;
        if (options?.failCommitAfter !== undefined && commits > options.failCommitAfter) {
          throw new Error("remote commit failed");
        }
        const facts = Array.isArray(args.facts) ? args.facts : [];
        const namespace = typeof args.namespace === "string" ? args.namespace : "";
        const memories = facts.map((fact) => {
          const row = fact && typeof fact === "object" ? (fact as Record<string, unknown>) : {};
          const tags = Array.isArray(row.tags) ? row.tags.map(String) : [];
          if (namespace && !tags.some((tag) => tag.toLowerCase() === namespace.toLowerCase())) tags.push(namespace);
          const subject = typeof row.subject === "string" ? row.subject : "";
          remembered += 1;
          const id = `mem_${remembered}`;
          const replaced = subject ? supersede(subject, id) : [];
          clock += 1;
          rows.push({
            id,
            subject,
            content: typeof row.content === "string" ? row.content : "",
            tags,
            createdAt: stamp(clock),
            status: "active",
            kind: "fact",
            pillar: "semantic",
          });
          return { id, replaced };
        });
        return { ok: true, session_id: args.session_id ?? "ses_commit", memories };
      }
      if (name === "request_gated_approval") return { id: "gate_1", gate: args.gate };
      if (name === "agent_create") return { slug: args.slug };
      if (name === "review_decide") return { ok: true, decision: args.decision };
      return { ok: true };
    },
  };
  return { memory: new TeamSharedMemory(transport, options?.team), transport, calls, rows, plant };
}

function mergeIdentical(
  rows: FakeRow[],
  content: string,
  subject: string,
  replacementId: string,
): { id: string; status: "superseded" }[] {
  const replaced: { id: string; status: "superseded" }[] = [];
  for (const row of rows) {
    if (row.status !== "active" || row.content !== content) continue;
    if (subject && row.subject.toLowerCase() === subject.toLowerCase()) continue;
    row.status = "merged";
    row.supersededBy = replacementId;
    replaced.push({ id: row.id, status: "superseded" });
  }
  return replaced;
}

function recall(
  rows: FakeRow[],
  args: Record<string, unknown>,
  retrieved: Map<string, string>,
): { filter_relaxed?: boolean; records: object[]; _teamshared?: { compressed: boolean; ref: string; note: string } } {
  if (typeof args.query !== "string") throw new Error("query is required");
  if (typeof args.k === "number" && args.k > 50) {
    throw new Error("invalid_body: k: Input should be less than or equal to 50");
  }
  const filters = args.filters;
  if (filters !== undefined && filters !== null) {
    if (typeof filters !== "object" || Array.isArray(filters)) throw new Error("unknown filter key");
    for (const key of Object.keys(filters)) {
      if (!FILTER_KEYS.has(key)) throw new Error(`unknown filter key: ${key}`);
    }
  }
  const subject = stringField(filters, "subject").toLowerCase();
  const kind = stringField(filters, "kind").toLowerCase();
  const pillar = stringField(filters, "pillar").toLowerCase();
  const tags = stringListField(filters, "tags").map((tag) => tag.toLowerCase());
  const includeSuperseded = args.include_superseded === true;
  const k = typeof args.k === "number" && args.k > 0 ? Math.min(args.k, 50) : DEFAULT_K;
  const visible = rows.filter((row) => includeSuperseded || row.status === "active");
  const matched = visible.filter((row) => {
    if (subject && row.subject.toLowerCase() !== subject) return false;
    if (kind && row.kind.toLowerCase() !== kind) return false;
    if (pillar && row.pillar.toLowerCase() !== pillar) return false;
    if (tags.length > 0 && !tags.every((tag) => row.tags.some((item) => item.toLowerCase() === tag))) return false;
    return true;
  });
  const relaxed = matched.length === 0 && (subject.length > 0 || kind.length > 0 || pillar.length > 0 || tags.length > 0);
  const chosen = relaxed ? visible.slice(0, k) : matched.slice(0, k);
  const needsRetrieve = chosen.some((row) => row.content.length > 600);
  const records = chosen.map((row) => toRecord(row, 48));
  if (!needsRetrieve) {
    return { ...(relaxed ? { filter_relaxed: true } : {}), records };
  }
  const ref = `ccr_${chosen.map((row) => row.id).join("_") || "empty"}`;
  retrieved.set(
    ref,
    JSON.stringify({
      ...(relaxed ? { filter_relaxed: true } : {}),
      records: chosen.map((row) => toRecord(row, 600)),
    }),
  );
  return {
    _teamshared: { compressed: true, ref, note: "text was shortened" },
    records,
  };
}

function toRecord(row: FakeRow, cap?: number): object {
  const content = cap !== undefined && row.content.length > cap ? row.content.slice(0, cap) : row.content;
  return {
    id: row.id,
    subject: row.subject,
    content,
    tags: row.tags,
    created_at: row.createdAt,
    status: row.status,
    kind: row.kind,
    pillar: row.pillar,
    ...(row.supersededBy ? { superseded_by: row.supersededBy } : {}),
  };
}

function stamp(clock: number): string {
  return new Date(Date.UTC(2020, 0, 1) + clock * 1000).toISOString();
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
