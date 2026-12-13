import { describe, expect, it } from "vitest";

import { TeamSharedMemory } from "../src/memory/teamshared.js";
import type { McpTransport } from "../src/memory/mcp.js";
import type { Draft } from "../src/types.js";
import { fakeTeamShared } from "./fake-memory.js";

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

function stored(value: unknown): string {
  return `record\n${JSON.stringify(value)}`;
}

describe("live TeamShared contract", () => {
  it("asks for a large k and does not page", async () => {
    const fake = fakeTeamShared();
    try {
      fake.plant({
        subject: "motifvox:index:harbor",
        content: stored({
          brandId: "harbor",
          rulebookVersions: [],
          draftIds: ["dft_1"],
          outcomeIds: [],
          logIds: [],
          listenIds: [],
        }),
        tags: ["motifvox", "brand:harbor", "index"],
      });
      for (let index = 1; index <= 51; index += 1) {
        fake.plant({
          subject: `motifvox:draft:dft_${index}`,
          content: stored(draft({ id: `dft_${index}` })),
          tags: ["motifvox", "brand:harbor", "draft"],
        });
      }
      const listed = await fake.memory.listDrafts("harbor");
      expect(listed).toHaveLength(51);
      expect(listed.map((item) => item.id)).toContain("dft_51");
      const recall = fake.calls.filter((call) => call.name === "memory_recall");
      expect(recall.every((call) => call.args.k === 500)).toBe(true);
      expect(recall.every((call) => !("offset" in call.args))).toBe(true);
      expect(recall.every((call) => call.args.scope === undefined)).toBe(true);
    } finally {
      fake.memory.close();
    }
  });

  it("caps an omitted k at 8 and rejects an unknown filter key", async () => {
    const fake = fakeTeamShared();
    try {
      for (let index = 1; index <= 9; index += 1) {
        fake.plant({
          subject: `motifvox:note:harbor:${index}`,
          content: `note ${index}`,
          tags: ["motifvox", "brand:harbor", "note"],
        });
      }
      const page = (await fake.transport.callTool("memory_recall", {
        query: "",
        filters: { tags: ["motifvox"] },
      })) as { records: unknown[] };
      expect(page.records).toHaveLength(8);
      await expect(
        fake.transport.callTool("memory_recall", { query: "", filters: { offset: 0 } }),
      ).rejects.toThrow(/unknown filter key/);
      const prefix = (await fake.transport.callTool("memory_recall", {
        query: "",
        k: 500,
        filters: { subject: "motifvox:note" },
      })) as { filter_relaxed?: boolean };
      expect(prefix.filter_relaxed).toBe(true);
    } finally {
      fake.memory.close();
    }
  });

  it("treats filter_relaxed as zero matches even when a row looks right", async () => {
    const calls: { name: string; args: Record<string, unknown> }[] = [];
    const transport: McpTransport = {
      async callTool(name, args) {
        calls.push({ name, args });
        if (name === "memory_recall") {
          return {
            filter_relaxed: true,
            records: [
              {
                subject: "motifvox:draft:dft_1",
                content: stored(draft({ status: "approved", readyToPost: true })),
                tags: ["motifvox", "brand:harbor", "draft"],
                status: "active",
                kind: "note",
                pillar: "semantic",
                created_at: "2026-12-08T00:00:00.000Z",
              },
            ],
          };
        }
        return { ok: true };
      },
    };
    const memory = new TeamSharedMemory(transport);
    expect(await memory.getDraft("dft_1")).toBeNull();
    memory.close();
  });

  it("prefers the active row over a superseded row with a newer created_at", async () => {
    const pending = draft({ status: "pending", updatedAt: "2026-12-10T00:00:00.000Z" });
    const approved = draft({ status: "approved", readyToPost: true, updatedAt: "2026-12-01T00:00:00.000Z" });
    const transport: McpTransport = {
      async callTool(name) {
        if (name !== "memory_recall") return { ok: true };
        return {
          records: [
            {
              subject: "motifvox:draft:dft_1",
              content: stored(pending),
              tags: ["motifvox", "brand:harbor", "draft"],
              status: "superseded",
              kind: "note",
              pillar: "semantic",
              created_at: "2026-12-10T00:00:00.000Z",
              superseded_by: "mem_new",
            },
            {
              subject: "motifvox:draft:dft_1",
              content: stored(approved),
              tags: ["motifvox", "brand:harbor", "draft"],
              status: "active",
              kind: "note",
              pillar: "semantic",
              created_at: "2026-12-01T00:00:00.000Z",
            },
          ],
        };
      },
    };
    const memory = new TeamSharedMemory(transport);
    expect((await memory.getDraft("dft_1"))?.status).toBe("approved");
    memory.close();
  });

  it("matches a differently cased subject and drops a work-pillar hit", async () => {
    const fake = fakeTeamShared();
    try {
      await fake.memory.remember({
        brandId: "harbor",
        subject: "Motifvox:Note:Harbor",
        tags: ["MotifVox", "Brand:Harbor"],
        content: "lowercased on the way in",
      });
      const remember = fake.calls.find((call) => call.name === "memory_remember");
      expect(remember?.args.subject).toBe("motifvox:note:harbor");
      expect(remember?.args.tags).toEqual(["motifvox", "brand:harbor"]);
      fake.plant({
        subject: "Motifvox:Draft:Mixed",
        content: "mixed case subject still matches",
        tags: ["MotifVox", "Brand:Harbor", "Draft"],
      });
      fake.plant({
        subject: "motifvox:note:harbor-work",
        content: "work item that should not be a brand record",
        tags: ["motifvox", "brand:harbor", "note"],
        pillar: "work",
      });
      const hits = await fake.memory.recall({ brandId: "harbor", query: "mixed case subject" });
      expect(hits.some((hit) => hit.content.includes("mixed case subject"))).toBe(true);
      expect(hits.some((hit) => hit.content.includes("work item"))).toBe(false);
    } finally {
      fake.memory.close();
    }
  });

  it("opens a session, prepares without enrich, and lets commit store the facts", async () => {
    const fake = fakeTeamShared({ team: { namespace: "project:motifvox" } });
    try {
      fake.calls.length = 0;
      await fake.memory.prepare({ brandId: "harbor", purpose: "draft", prompt: "voice drift" });
      await fake.memory.commit({
        brandId: "harbor",
        summary: "Drafted nothing yet.",
        facts: [
          {
            content: "unique fact phrase from the turn",
            kind: "note",
            subject: "Motifvox:Note:Harbor",
            tags: ["MotifVox", "Note", "Brand:Harbor"],
          },
        ],
      });
      const names = fake.calls.map((call) => call.name);
      expect(names.indexOf("memory_session_open")).toBeGreaterThanOrEqual(0);
      expect(names.indexOf("memory_session_open")).toBeLessThan(names.indexOf("context_prepare"));
      expect(names.indexOf("context_prepare")).toBeLessThan(names.indexOf("context_commit"));
      const prepare = fake.calls.find((call) => call.name === "context_prepare");
      expect(prepare?.args.enrich).toBe(false);
      expect(prepare?.args.session_id).toBe("ses_open");
      expect(prepare?.args.scope).toBeUndefined();
      const commit = fake.calls.find((call) => call.name === "context_commit");
      expect(commit?.args.facts).toBeDefined();
      expect(fake.calls.some((call) => call.name === "memory_remember")).toBe(false);
      expect(fake.calls.every((call) => call.args.scope === undefined || !JSON.stringify(call.args.scope).includes("all"))).toBe(
        true,
      );
      const storedFact = fake.rows.find((row) => row.content.includes("unique fact phrase"));
      expect(storedFact?.kind).toBe("fact");
      expect(storedFact?.tags.map((tag) => tag.toLowerCase())).toContain("project:motifvox");
      const hits = await fake.memory.recall({ brandId: "harbor", query: "unique fact phrase" });
      expect(hits.some((hit) => hit.content.includes("unique fact phrase"))).toBe(true);
    } finally {
      fake.memory.close();
    }
  });

  it("loads a size-truncated recall through context_retrieve and bumps k when the cap is full", async () => {
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (message?: unknown) => {
      warnings.push(String(message));
    };
    const calls: string[] = [];
    const full = draft({ id: "dft_full", posts: ["The full record."] });
    let recallCount = 0;
    const transport: McpTransport = {
      async callTool(name, args) {
        calls.push(name);
        if (name === "context_retrieve") {
          expect(args.ref).toBe("ccr_full");
          return {
            records: [
              {
                subject: "motifvox:draft:dft_full",
                content: stored(full),
                tags: ["motifvox", "brand:harbor", "draft"],
                status: "active",
                kind: "note",
                pillar: "semantic",
                created_at: "2026-12-08T00:00:00.000Z",
              },
            ],
          };
        }
        if (name === "memory_recall") {
          recallCount += 1;
          const k = typeof args.k === "number" ? args.k : 8;
          if (args.filters && typeof args.filters === "object" && "subject" in args.filters) {
            if (String((args.filters as { subject: unknown }).subject) === "motifvox:draft:dft_full") {
              return { truncated: ["records"], ref: "ccr_full", records: [{ content: "short" }] };
            }
            if (k < 1000) {
              return {
                records: Array.from({ length: k }, () => ({
                  subject: "motifvox:draft:dft_cap",
                  content: stored(draft({ id: "dft_cap" })),
                  tags: ["motifvox", "brand:harbor", "draft"],
                  status: "active",
                  kind: "note",
                  pillar: "semantic",
                  created_at: "2026-12-08T00:00:00.000Z",
                })),
              };
            }
            return {
              records: [
                {
                  subject: "motifvox:draft:dft_cap",
                  content: stored(draft({ id: "dft_cap", posts: ["After the bump."] })),
                  tags: ["motifvox", "brand:harbor", "draft"],
                  status: "active",
                  kind: "note",
                  pillar: "semantic",
                  created_at: "2026-12-08T00:00:00.000Z",
                },
              ],
            };
          }
          return { records: [] };
        }
        return { ok: true };
      },
    };
    const memory = new TeamSharedMemory(transport);
    try {
      expect((await memory.getDraft("dft_full"))?.posts).toEqual(["The full record."]);
      expect(calls).toContain("context_retrieve");
      expect((await memory.getDraft("dft_cap"))?.posts).toEqual(["After the bump."]);
      expect(recallCount).toBeGreaterThan(1);
      expect(warnings.some((warning) => /asking again with k=/i.test(warning))).toBe(true);
    } finally {
      console.warn = original;
      memory.close();
    }
  });
});
