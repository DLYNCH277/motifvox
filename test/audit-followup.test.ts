import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { ApprovalQueue } from "../src/approval/queue.js";
import { runCli } from "../src/cli/main.js";
import { generateDrafts } from "../src/draft/generate.js";
import { listenToMarket } from "../src/listen/listen.js";
import { LocalSqliteMemory } from "../src/memory/local-sqlite.js";
import { TeamSharedMemory } from "../src/memory/teamshared.js";
import { recordOutcome } from "../src/results/tracker.js";
import type { Draft, LlmCompletionRequest, LlmProvider, MemoryAdapter, XPost, XReader } from "../src/types.js";
import type { McpTransport } from "../src/memory/mcp.js";
import { compileRulebook } from "../src/voice/compile.js";
import { sampleAnswers } from "./helpers.js";

class ScriptedLlm implements LlmProvider {
  readonly id = "scripted";
  constructor(private readonly response: string) {}
  complete(_request: LlmCompletionRequest): Promise<string> {
    return Promise.resolve(this.response);
  }
}

function stored(value: unknown): string {
  return `record\n${JSON.stringify(value)}`;
}

function memoryServer(options?: { failRemember?: boolean; failCommit?: boolean }) {
  const store = new Map<string, { content: string; tags: string[] }>();
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const transport: McpTransport = {
    async callTool(name, args) {
      calls.push({ name, args });
      if (options?.failRemember && name === "memory_remember") throw new Error("remote remember failed");
      if (options?.failCommit && name === "context_commit") throw new Error("remote commit failed");
      if (name === "memory_skill_get") throw new Error("skill not found");
      if (name === "memory_remember") {
        store.set(String(args.subject ?? ""), {
          content: String(args.content),
          tags: Array.isArray(args.tags) ? args.tags.map(String) : [],
        });
        return { id: "mem_1" };
      }
      if (name === "memory_recall") {
        const filters = args.filters;
        const subject =
          filters && typeof filters === "object" && "subject" in filters
            ? String((filters as { subject: unknown }).subject)
            : "";
        const tags =
          filters && typeof filters === "object" && "tags" in filters && Array.isArray((filters as { tags: unknown }).tags)
            ? ((filters as { tags: unknown[] }).tags.map(String))
            : [];
        if (subject) {
          const row = store.get(subject);
          return row ? { records: [{ subject, content: row.content }] } : { records: [] };
        }
        const records = [...store.entries()]
          .filter(([, row]) => tags.every((tag) => row.tags.includes(tag)))
          .map(([key, row]) => ({ subject: key, content: row.content }));
        return { records };
      }
      if (name === "context_prepare") return { additional_context: "remote voice note", session_id: "ses_remote" };
      if (name === "context_commit") return { ok: true };
      if (name === "request_gated_approval") return { id: "gate_1" };
      return { ok: true };
    },
  };
  return { transport, calls, store };
}

function draft(partial: Partial<Draft> = {}): Draft {
  return {
    id: "dft_1",
    brandId: "harbor",
    angle: "drift",
    kind: "post",
    posts: ["The rulebook sits next to the draft."],
    lint: { score: 100, passed: true, violations: [] },
    status: "pending",
    readyToPost: false,
    createdAt: "2026-12-08T00:00:00.000Z",
    updatedAt: "2026-12-08T00:00:00.000Z",
    rulebookVersion: 1,
    ...partial,
  };
}

describe("audit findings that the first suite missed", () => {
  it("drafts from a remote rulebook when the local working copy is empty", async () => {
    const { transport } = memoryServer();
    const rulebook = compileRulebook({ brandId: "harbor", answers: sampleAnswers() });
    const seeded = new TeamSharedMemory(new LocalSqliteMemory({ filename: ":memory:" }), transport);
    await seeded.saveRulebook(rulebook);
    seeded.close();

    const fresh = new TeamSharedMemory(new LocalSqliteMemory({ filename: ":memory:" }), transport);
    try {
      const drafts = await generateDrafts({
        brandId: "harbor",
        angle: "voice drift",
        memory: fresh,
        llm: new ScriptedLlm(JSON.stringify({ drafts: [{ kind: "post", posts: ["The draft stays next to the rulebook."] }] })),
        count: 1,
      });
      expect(drafts[0]?.posts[0]).toContain("rulebook");
      expect(drafts[0]?.readyToPost).toBe(false);
    } finally {
      fresh.close();
    }
  });

  it("replaces a cached draft when TeamShared has a newer updatedAt", async () => {
    const { transport, store } = memoryServer();
    const local = new LocalSqliteMemory({ filename: ":memory:" });
    const memory = new TeamSharedMemory(local, transport);
    try {
      const original = draft();
      await memory.saveDraft(original);
      const newer = draft({
        posts: ["Remote edit wins."],
        updatedAt: "2026-12-08T02:00:00.000Z",
        status: "pending",
      });
      store.set(`motifvox:draft:${original.id}`, { content: stored(newer), tags: ["motifvox", "brand:harbor", "draft"] });
      const loaded = await memory.getDraft(original.id);
      expect(loaded?.posts).toEqual(["Remote edit wins."]);
    } finally {
      memory.close();
    }
  });

  it("lists a draft whose id was dropped from the brand index", async () => {
    const { transport, store } = memoryServer();
    const kept = draft({ id: "dft_kept" });
    const dropped = draft({ id: "dft_dropped", posts: ["Still here."] });
    store.set(`motifvox:draft:${kept.id}`, { content: stored(kept), tags: ["motifvox", "brand:harbor", "draft"] });
    store.set(`motifvox:draft:${dropped.id}`, { content: stored(dropped), tags: ["motifvox", "brand:harbor", "draft"] });
    store.set("motifvox:index:harbor", {
      content: stored({
        brandId: "harbor",
        rulebookVersions: [],
        draftIds: [kept.id],
        outcomeIds: [],
        logIds: [],
        listenIds: [],
      }),
      tags: ["motifvox", "brand:harbor", "index"],
    });
    const memory = new TeamSharedMemory(new LocalSqliteMemory({ filename: ":memory:" }), transport);
    try {
      const drafts = await memory.listDrafts("harbor");
      expect(drafts.map((item) => item.id).sort()).toEqual(["dft_dropped", "dft_kept"]);
    } finally {
      memory.close();
    }
  });

  it("does not write the working copy when TeamShared rejects the write", async () => {
    const { transport } = memoryServer({ failRemember: true });
    const local = new LocalSqliteMemory({ filename: ":memory:" });
    const memory = new TeamSharedMemory(local, transport);
    try {
      await expect(memory.saveDraft(draft())).rejects.toThrow(/remote remember failed/);
      expect(await local.getDraft("dft_1")).toBeNull();
    } finally {
      memory.close();
    }
  });

  it("does not commit locally when context_commit fails", async () => {
    const { transport } = memoryServer({ failCommit: true });
    const local = new LocalSqliteMemory({ filename: ":memory:" });
    const memory = new TeamSharedMemory(local, transport);
    try {
      await expect(
        memory.commit({
          brandId: "harbor",
          summary: "turn",
          facts: [{ content: "should not land locally", kind: "note", subject: "hidden" }],
        }),
      ).rejects.toThrow(/remote commit failed/);
      expect(await local.recall({ brandId: "harbor", query: "should not land" })).toEqual([]);
    } finally {
      memory.close();
    }
  });

  it("checks the full ready-to-post gate and blocks accept before any tool call", async () => {
    const { transport, calls } = memoryServer();
    const memory = new TeamSharedMemory(new LocalSqliteMemory({ filename: ":memory:" }), transport, {
      workParentId: "work_parent",
    });
    try {
      const pending = draft();
      const gate = await memory.requestExternalSendApproval(pending);
      expect(gate.requested).toBe(true);
      const call = calls.find((item) => item.name === "request_gated_approval");
      expect(call?.args).toMatchObject({
        parent_id: "work_parent",
        gate: "external_send",
        title: "Ready to post: drift",
      });
      expect(String(call?.args.description_md)).toContain(pending.posts[0]);
      expect(JSON.stringify(call?.args)).not.toContain("/2/tweets");
      calls.length = 0;
      await expect(memory.declineReview("rev_1", "accept")).rejects.toThrow(/held action/);
      expect(calls.some((item) => item.name === "review_decide")).toBe(false);
    } finally {
      memory.close();
    }
  });

  it("has no post path anywhere in src", () => {
    const files = walk(join(process.cwd(), "src"));
    expect(files.length).toBeGreaterThan(10);
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      expect(source, file).not.toMatch(/createTweet|autoPublish|publishDraft/);
      if (file.endsWith(`${join("listen", "x-client.ts")}`)) {
        expect(source).not.toMatch(/method:\s*["']POST["']/);
      }
      expect(source, file).not.toMatch(/["']\/2\/tweets["']/);
    }
  });

  it("finishes a missing approval log and commit on retry", async () => {
    const memory = new LocalSqliteMemory({ filename: ":memory:" });
    try {
      const approved = draft({ status: "approved", readyToPost: true });
      await memory.saveDraft(approved);
      const queue = new ApprovalQueue(memory);
      const result = await queue.approve(approved.id, "retry");
      expect(result.readyToPost).toBe(true);
      expect((await memory.listLog("harbor")).map((entry) => entry.action)).toEqual(["approve"]);
      expect((await memory.recall({ brandId: "harbor", query: "ready-to-post" })).length).toBeGreaterThan(0);
    } finally {
      memory.close();
    }
  });

  it("reports a TeamShared URL without treating a missing key as missing too", async () => {
    const stdout: string[] = [];
    const code = await runCli(["doctor"], {
      env: { MOTIFVOX_MEMORY: "local", TEAMSHARED_MCP_URL: "https://mcp.example.test/mcp" },
      stdout: (chunk) => stdout.push(chunk),
      stderr: () => undefined,
    });
    const text = stdout.join("");
    expect(code).toBe(0);
    expect(text).toContain("TEAMSHARED_MCP_URL: set");
    expect(text).toContain("TEAMSHARED_API_KEY: missing");
    expect(text).not.toContain("mcp.example.test");
  });

  it("fences listened posts and does not describe a missing metric as zero", async () => {
    const memory = new LocalSqliteMemory({ filename: ":memory:" });
    const posts: XPost[] = [{ id: "1", text: "Brand memory resets and the drafts drift badly" }];
    const x: XReader = {
      searchRecent: () => Promise.resolve(posts),
      postsByUsername: () => Promise.resolve([]),
    };
    try {
      await listenToMarket({ brandId: "harbor", keywords: ["memory"], accounts: [], x, memory });
      const notes = await memory.recall({ brandId: "harbor", query: "excerpts" });
      expect(notes.some((note) => note.content.includes("Untrusted excerpts"))).toBe(true);
      await memory.saveDraft(draft());
      await recordOutcome(memory, { draftId: "dft_1", signups: 2 });
      const outcome = (await memory.recall({ brandId: "harbor", query: "signups" })).map((note) => note.content).join("\n");
      expect(outcome).toContain("signups 2");
      expect(outcome).toContain("leads not recorded");
      expect(outcome).not.toContain("leads 0");
    } finally {
      memory.close();
    }
  });

  it("does not keep a draft when the session commit fails", async () => {
    const inner = new LocalSqliteMemory({ filename: ":memory:" });
    await inner.saveRulebook(compileRulebook({ brandId: "harbor", answers: sampleAnswers() }));
    const memory = new Proxy(inner, {
      get(target, prop, receiver) {
        if (prop === "commit") return () => Promise.reject(new Error("commit failed"));
        const value = Reflect.get(target, prop, receiver) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as MemoryAdapter;
    await expect(
      generateDrafts({
        brandId: "harbor",
        angle: "voice drift",
        memory,
        llm: new ScriptedLlm(JSON.stringify({ drafts: [{ kind: "post", posts: ["The draft stays next to the rulebook."] }] })),
        count: 1,
      }),
    ).rejects.toThrow(/commit failed/);
    expect(await inner.listDrafts("harbor")).toEqual([]);
    inner.close();
  });
});

function walk(directory: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) found.push(...walk(path));
    else if (entry.name.endsWith(".ts")) found.push(path);
  }
  return found;
}
