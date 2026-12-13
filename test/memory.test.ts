import { describe, expect, it } from "vitest";

import { loadConfig } from "../src/config.js";
import { generateDrafts } from "../src/draft/generate.js";
import { MotifvoxError } from "../src/errors.js";
import { HttpMcpTransport, interpretToolResult, parseRpcBody } from "../src/memory/mcp.js";
import { liveToolError } from "./fixtures/live-lookups.js";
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
      if (name === "memory_skill_get") throw new Error(`No active skill named '${String(args.name ?? "motifvox-voice")}'`);
      if (name === "memory_session_open") return { session_id: "ses_open" };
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
    const first = new TeamSharedMemory(transport, {
      agent: "motifvox",
      namespace: "project:motifvox",
    });
    const rulebook = compileRulebook({ brandId: "harbor", answers: sampleAnswers() });
    await first.saveRulebook(rulebook);
    first.close();

    const second = new TeamSharedMemory(transport);
    const loaded = await second.getRulebook("harbor");
    expect(loaded?.audience).toBe(rulebook.audience);
    expect(loaded?.version).toBe(1);
    second.close();

    const third = new TeamSharedMemory(transport);
    const listed = await third.listRulebooks("harbor");
    expect(listed.map((item) => item.version)).toEqual([1]);
    third.close();
  });

  it("prepares context before drafting and commits the remote session afterward", async () => {
    const { transport, calls } = memoryServer();
    const memory = new TeamSharedMemory(transport, {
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
    const memory = new TeamSharedMemory(transport);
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
          ...(headerValue(headers, "mcp-session-id") ? { session: headerValue(headers, "mcp-session-id") } : {}),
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
    try {
      interpretToolResult(liveToolError("bad_request", "bad_request: No active skill named 'motifvox-onboard'."));
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(MotifvoxError);
      expect((error as MotifvoxError).code).toBe("mcp_tool_error");
      expect((error as MotifvoxError).serverCode).toBe("bad_request");
    }
  });

  it("speaks the streamable HTTP handshake and opens a new session once when the old one is missing", async () => {
    const seen: { method: string; session: string; accept: string; authorization: string }[] = [];
    let sessions = 0;
    let toolPosts = 0;
    const transport = new HttpMcpTransport({
      url: "https://teamshared.com/mcp",
      apiKey: "tsk_test_secret",
      fetchImpl: async (_url, init) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const parsed = JSON.parse(String(init?.body)) as { method: string; params?: { protocolVersion?: string } };
        const session = headerValue(headers, "mcp-session-id");
        seen.push({
          method: parsed.method,
          session,
          accept: headerValue(headers, "accept"),
          authorization: headerValue(headers, "authorization"),
        });
        if (parsed.method !== "initialize" && !session) {
          return missingSession();
        }
        if (parsed.method === "initialize") {
          expect(parsed.params?.protocolVersion).toBe("2025-03-26");
          sessions += 1;
          return new Response(sse({ protocolVersion: "2025-03-26", capabilities: {} }), {
            status: 200,
            headers: { "content-type": "text/event-stream", "mcp-session-id": `sess_${sessions}` },
          });
        }
        if (parsed.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        toolPosts += 1;
        if (toolPosts === 1) return missingSession();
        return new Response(sse({ content: [{ type: "text", text: JSON.stringify({ ok: true }) }] }), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    const result = await transport.callTool("memory_recall", { query: "" });
    expect(result).toEqual({ ok: true });
    expect(seen.map((call) => call.method)).toEqual([
      "initialize",
      "notifications/initialized",
      "tools/call",
      "initialize",
      "notifications/initialized",
      "tools/call",
    ]);
    expect(seen[1]?.session).toBe("sess_1");
    expect(seen[2]?.session).toBe("sess_1");
    expect(seen[5]?.session).toBe("sess_2");
    expect(seen.every((call) => call.accept === "application/json, text/event-stream")).toBe(true);
    expect(seen.every((call) => call.authorization === "Bearer tsk_test_secret")).toBe(true);
    expect(seen[0]?.session).toBe("");

    await expect(transport.callTool("tools/list", {})).rejects.toThrow(/will not call/);
  });

  it("does not keep opening sessions when the new one is missing too", async () => {
    let posts = 0;
    const transport = new HttpMcpTransport({
      url: "https://teamshared.com/o/example/mcp",
      apiKey: "tsk_test_secret",
      fetchImpl: async (_url, init) => {
        posts += 1;
        const parsed = JSON.parse(String(init?.body)) as { method: string };
        if (parsed.method === "initialize") {
          return new Response(sse({ protocolVersion: "2025-03-26" }), {
            status: 200,
            headers: { "mcp-session-id": "sess_dead" },
          });
        }
        if (parsed.method === "notifications/initialized") return new Response(null, { status: 202 });
        return missingSession();
      },
    });
    try {
      await transport.callTool("memory_recall", { query: "" });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(/session/);
      expect((error as Error).message).not.toContain("tsk_test_secret");
    }
    expect(posts).toBe(6);
  });
});

function headerValue(headers: Record<string, string>, name: string): string {
  const found = Object.entries(headers).find(([key]) => key.toLowerCase() === name.toLowerCase());
  return found?.[1] ?? "";
}

function sse(result: unknown): string {
  return `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result })}\n\n`;
}

function missingSession(): Response {
  return new Response(JSON.stringify({ error: { code: -32600, message: "Bad Request: Missing session ID" } }), {
    status: 400,
    headers: { "content-type": "application/json" },
  });
}

describe("config", () => {
  it("ignores blank env values and treats local mode as removed", () => {
    const config = loadConfig({
      MOTIFVOX_MEMORY: " local ",
      LLM_API_KEY: "  ",
      X_BEARER_TOKEN: "",
    });
    expect(config.localModeRequested).toBe(true);
    expect(config.teamshared).toBeUndefined();
    expect(config.llm.apiKey).toBeUndefined();
    expect(config.xBearerToken).toBeUndefined();
    expect(config.llm.baseUrl).toBe("https://api.openai.com/v1");
  });

  it("rejects an unknown memory mode", () => {
    expect(() => loadConfig({ MOTIFVOX_MEMORY: "redis" })).toThrow(/requires TeamShared/);
  });
});
