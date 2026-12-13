import { MotifvoxError } from "../errors.js";
import { jsonRecord } from "../text.js";

const REQUEST_TIMEOUT_MS = 20_000;

/** Tools Motifvox is allowed to call. Anything that sends or posts is refused. */
const ALLOWED_TOOLS = new Set([
  "context_prepare",
  "context_commit",
  "context_retrieve",
  "memory_session_open",
  "memory_remember",
  "memory_recall",
  "memory_skill_get",
  "request_gated_approval",
  "review_decide",
  "agent_create",
]);

export function assertMotifvoxTool(name: string): void {
  const lowered = name.toLowerCase();
  if (
    lowered.includes("send") ||
    lowered.includes("post") ||
    lowered.includes("publish") ||
    lowered.includes("tweet")
  ) {
    throw new MotifvoxError("tool_refused", `Motifvox will not call "${name}". Phase 1 does not send or post.`);
  }
  if (!ALLOWED_TOOLS.has(name)) {
    throw new MotifvoxError("tool_refused", `Motifvox will not call "${name}".`);
  }
}

export interface McpTransport {
  /** Open the MCP session. Must not write brand data. */
  connect?: () => Promise<void>;
  callTool(name: string, args: Record<string, unknown>): Promise<unknown>;
}

export interface HttpMcpOptions {
  url: string;
  apiKey: string;
  fetchImpl?: typeof fetch;
  clientName?: string;
}

/**
 * Minimal MCP Streamable HTTP client.
 * Sends JSON-RPC initialize, then tools/call. The bearer token stays in the
 * Authorization header and is never written into errors.
 */
export class HttpMcpTransport implements McpTransport {
  private sessionId: string | undefined;
  private initialized = false;
  private nextId = 1;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: HttpMcpOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async connect(): Promise<void> {
    try {
      await this.ensureSession();
    } catch (error) {
      throw new MotifvoxError(
        "teamshared_unreachable",
        "TeamShared can't be reached. Check TEAMSHARED_MCP_URL and TEAMSHARED_API_KEY. Nothing was written.",
        { cause: error },
      );
    }
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    assertMotifvoxTool(name);
    await this.connect();
    const result = await this.rpc("tools/call", { name, arguments: args });
    return interpretToolResult(result);
  }

  private async ensureSession(): Promise<void> {
    if (this.initialized) return;
    await this.rpc(
      "initialize",
      {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: this.options.clientName ?? "motifvox", version: "0.1.0" },
      },
      { sendSession: false },
    );
    await this.notify("notifications/initialized");
    this.initialized = true;
  }

  private async rpc(
    method: string,
    params: unknown,
    options?: { sendSession?: boolean },
  ): Promise<unknown> {
    const id = this.nextId++;
    const response = await this.fetchImpl(this.options.url, {
      method: "POST",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: this.headers(options?.sendSession !== false),
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    const session = response.headers.get("mcp-session-id");
    if (session) this.sessionId = session;
    const body = await response.text();
    if (!response.ok) {
      throw new MotifvoxError("mcp_http_error", `TeamShared MCP ${method} failed (${response.status}).`);
    }
    return parseRpcBody(body);
  }

  private async notify(method: string): Promise<void> {
    const response = await this.fetchImpl(this.options.url, {
      method: "POST",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: this.headers(true),
      body: JSON.stringify({ jsonrpc: "2.0", method }),
    });
    if (!response.ok && response.status !== 202 && response.status !== 204) {
      throw new MotifvoxError("mcp_http_error", `TeamShared MCP ${method} failed (${response.status}).`);
    }
  }

  private headers(sendSession: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${this.options.apiKey}`,
    };
    if (sendSession && this.sessionId) {
      headers["mcp-session-id"] = this.sessionId;
      headers["mcp-protocol-version"] = "2025-03-26";
    }
    return headers;
  }
}

export function parseRpcBody(body: string): unknown {
  const trimmed = body.trim();
  if (!trimmed) return {};
  const json = trimmed.startsWith("{") ? trimmed : lastSseData(trimmed);
  let parsed: unknown;
  try {
    parsed = JSON.parse(json) as unknown;
  } catch (error) {
    throw new MotifvoxError("mcp_rpc_error", "TeamShared MCP returned a body that was not JSON.", {
      cause: error,
    });
  }
  const record = jsonRecord(parsed);
  if (!record) return parsed;
  if (record.error) {
    const err = jsonRecord(record.error);
    const message = err && typeof err.message === "string" ? err.message : "TeamShared MCP request failed.";
    throw new MotifvoxError("mcp_rpc_error", message);
  }
  if ("result" in record) return record.result;
  return parsed;
}

export function interpretToolResult(raw: unknown): unknown {
  const record = jsonRecord(raw);
  if (!record || !Array.isArray(record.content)) return raw;
  const text = record.content
    .map((item) => {
      const row = jsonRecord(item);
      return row && typeof row.text === "string" ? row.text : "";
    })
    .filter((part) => part.length > 0)
    .join("\n");
  if (record.isError === true) {
    throw new MotifvoxError("mcp_tool_error", text || "TeamShared tool returned an error.");
  }
  if (!text) return raw;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function lastSseData(body: string): string {
  let last = "";
  for (const line of body.split(/\r?\n/)) {
    if (line.startsWith("data:")) last = line.slice(5).trim();
  }
  if (!last) {
    throw new MotifvoxError("mcp_rpc_error", "TeamShared MCP returned an empty event stream.");
  }
  return last;
}
