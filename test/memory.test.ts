import { describe, expect, it } from "vitest";

import { loadConfig } from "../src/config.js";
import { generateDrafts } from "../src/draft/generate.js";
import { HttpMcpTransport, interpretToolResult, parseRpcBody } from "../src/memory/mcp.js";
import { LocalSqliteMemory } from "../src/memory/local-sqlite.js";
import { TeamSharedMemory } from "../src/memory/teamshared.js";
import type { LlmCompletionRequest, LlmProvider } from "../src/types.js";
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

function memoryServer(): { transport: McpTransport; calls: { name: string; args: Record<string, unknown> }[] } {
  const store = new Map<string, string>();
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const transport: McpTransport = {
    async callTool(name, args) {
      calls.push({ name, args });
      if (name === "memory_skill_get") throw new Error("skill not found");
      if (name === "memory_remember") {
        store.set(String(args.subject ?? ""), String(args.content));
        return { id: "mem_1" };
      }
      if (name === "memory_recall") {
        const filters = args.filters;
        const subject =
          filters && typeof filters === "object" && "subject" in filters
            ? String((filters as { subject: unknown }).subject)
            : "";
        const content = store.get(subject);
        return content ? { records: [{ subject, content }] } : { records: [] };
      }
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
  return { transport, calls };
}

describe("TeamShared adapter", () => {
  it("mirrors a rulebook through memory_remember and reads it back on a fresh cache", async () => {
    const { transport } = memoryServer();
    const first = new TeamSharedMemory(new LocalSqliteMemory({ filename: ":memory:" }), transport, {
      agent: "motifvox",
      namespace: "project:motifvox",
    });
    const rulebook = compileRulebook({ brandId: "harbor", answers: sampleAnswers() });
    await first.saveRulebook(rulebook);
    first.close();

    const second = new TeamSharedMemory(new LocalSqliteMemory({ filename: ":memory:" }), transport);
    const loaded = await second.getRulebook("harbor");
    expect(loaded?.audience).toBe(rulebook.audience);
    expect(loaded?.version).toBe(1);
    second.close();

    const third = new TeamSharedMemory(new LocalSqliteMemory({ filename: ":memory:" }), transport);
    const listed = await third.listRulebooks("harbor");
    expect(listed.map((item) => item.version)).toEqual([1]);
    third.close();
  });

  it("prepares context before drafting and commits the remote session afterward", async () => {
    const { transport, calls } = memoryServer();
    const memory = new TeamSharedMemory(new LocalSqliteMemory({ filename: ":memory:" }), transport, {
      agent: "motifvox",
      workParentId: "work_parent",
    });
    try {
      await memory.saveRulebook(compileRulebook({ brandId: "harbor", answers: sampleAnswers() }));
      calls.length = 0;
      const drafts = await generateDrafts({
        brandId: "harbor",
        angle: "voice drift",
        memory,
        llm: new ScriptedLlm(
          JSON.stringify({ drafts: [{ kind: "post", posts: ["The rulebook sits next to the draft."] }] }),
        ),
        count: 1,
      });
      const names = calls.map((call) => call.name);
      const prepareAt = names.indexOf("context_prepare");
      const commitAt = names.indexOf("context_commit");
      expect(prepareAt).toBeGreaterThanOrEqual(0);
      expect(commitAt).toBeGreaterThan(prepareAt);
      expect(names).toContain("memory_skill_get");
      expect(names).toContain("memory_remember");
      const commit = calls.find((call) => call.name === "context_commit");
      expect(commit?.args.session_id).toBe("ses_remote");
      expect(drafts[0]?.readyToPost).toBe(false);

      const gate = await memory.requestExternalSendApproval(drafts[0]!);
      expect(gate.requested).toBe(true);
      expect(calls.some((call) => call.name === "request_gated_approval" && call.args.gate === "external_send")).toBe(true);
      expect(calls.some((call) => call.name === "review_decide" && call.args.decision === "accept")).toBe(false);

      await memory.declineReview("rev_1", "reject", "off voice");
      expect(calls.at(-1)?.args.decision).toBe("reject");
    } finally {
      memory.close();
    }
  });

  it("skips the external_send gate when no parent work item is configured", async () => {
    const { transport, calls } = memoryServer();
    const memory = new TeamSharedMemory(new LocalSqliteMemory({ filename: ":memory:" }), transport);
    try {
      const result = await memory.requestExternalSendApproval({
        id: "dft_1",
        brandId: "harbor",
        angle: "voice",
        kind: "post",
        posts: ["The rulebook sits next to the draft."],
        lint: { score: 100, passed: true, violations: [] },
        status: "pending",
        readyToPost: false,
        createdAt: "2026-12-08T00:00:00.000Z",
        updatedAt: "2026-12-08T00:00:00.000Z",
        rulebookVersion: 1,
      });
      expect(result.requested).toBe(false);
      expect(calls.some((call) => call.name === "request_gated_approval")).toBe(false);
    } finally {
      memory.close();
    }
  });
});

describe("MCP HTTP transport", () => {
  it("initializes a session and parses a JSON-RPC tool result", async () => {
    const seen: { method: string; session?: string; authorization: string; body: string }[] = [];
    const transport = new HttpMcpTransport({
      url: "https://mcp.example.test/mcp",
      apiKey: "ts-secret",
      fetchImpl: async (_url, init) => {
        const body = String(init?.body);
        const headers = init?.headers as Record<string, string>;
        const parsed = JSON.parse(body) as { method: string };
        seen.push({
          method: parsed.method,
          ...(headers["mcp-session-id"] ? { session: headers["mcp-session-id"] } : {}),
          authorization: headers.authorization ?? "",
          body,
        });
        if (parsed.method === "initialize") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "fake", version: "0" } },
            }),
            { status: 200, headers: { "content-type": "application/json", "mcp-session-id": "sess_1" } },
          );
        }
        if (parsed.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            result: { content: [{ type: "text", text: JSON.stringify({ additional_context: "voice", session_id: "ses_1" }) }] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const result = await transport.callTool("context_prepare", { prompt: "draft" });
    expect(result).toEqual({ additional_context: "voice", session_id: "ses_1" });
    expect(seen.map((call) => call.method)).toEqual(["initialize", "notifications/initialized", "tools/call"]);
    expect(seen[2]?.session).toBe("sess_1");
    expect(seen.every((call) => call.authorization === "Bearer ts-secret")).toBe(true);
    expect(seen.every((call) => !call.body.includes("ts-secret"))).toBe(true);
  });

  it("parses SSE payloads and tool errors", () => {
    const parsed = parseRpcBody(
      [
        "event: message",
        'data: {"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"{\\"ok\\":true}"}]}}',
        "",
      ].join("\n"),
    );
    expect(interpretToolResult(parsed)).toEqual({ ok: true });
    expect(() =>
      interpretToolResult({ content: [{ type: "text", text: "skill not found" }], isError: true }),
    ).toThrow(/skill not found/);
  });
});

describe("config", () => {
  it("defaults to local memory and ignores blank env values", () => {
    const config = loadConfig({
      MOTIFVOX_MEMORY: " local ",
      LLM_API_KEY: "  ",
      X_BEARER_TOKEN: "",
      MOTIFVOX_DATA_DIR: " data ",
    });
    expect(config.memory).toBe("local");
    expect(config.dataDir).toBe("data");
    expect(config.llm.apiKey).toBeUndefined();
    expect(config.xBearerToken).toBeUndefined();
    expect(config.llm.baseUrl).toBe("https://api.openai.com/v1");
  });

  it("rejects an unknown memory mode", () => {
    expect(() => loadConfig({ MOTIFVOX_MEMORY: "redis" })).toThrow(/local or teamshared/);
  });
});
