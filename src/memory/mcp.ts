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
  "memory_get",
  "memory_skill_get",
  "memory_skill_set",
  "memory_playbook_get",
  "memory_playbook_set",
  "request_gated_approval",
  "review_decide",
  "agent_create",
  "agent_get",
  "agent_list",
  "agent_update",
  "agent_export",
  "agent_import",
  "agent_routine_list",
  "agent_routine_set",
  "secret_list",
  "work_create",
  "work_get",
  "work_list",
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
 * Streamable HTTP client for TeamShared.
 * POST initialize (protocol 2025-03-26) with the bearer token. The reply is
 * JSON or an SSE `event: message` frame, plus an mcp-session-id header.
 * notifications/initialized follows. Every later request sends that session
 * id. A missing or expired session is opened again once, then the call is
 * retried once. The bearer token stays out of error text.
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
      if (error instanceof MotifvoxError && error.code === "mcp_session_expired") throw error;
      throw new MotifvoxError(
        "teamshared_unreachable",
        "TeamShared can't be reached. Check TEAMSHARED_MCP_URL and TEAMSHARED_API_KEY. Nothing was written.",
        { cause: error },
      );
    }
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    assertMotifvoxTool(name);
    return this.invoke(name, args, true);
  }

  private async invoke(name: string, args: Record<string, unknown>, allowRetry: boolean): Promise<unknown> {
    await this.connect();
    try {
      const result = await this.rpc("tools/call", { name, arguments: args });
      return interpretToolResult(result);
    } catch (error) {
      if (allowRetry && error instanceof MotifvoxError && error.code === "mcp_session_expired") {
        this.initialized = false;
        this.sessionId = undefined;
        return this.invoke(name, args, false);
      }
      throw error;
    }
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
    if (!this.sessionId) {
      throw new MotifvoxError("mcp_session_expired", "TeamShared did not return an MCP session id.");
    }
    await this.notify("notifications/initialized");
    this.initialized = true;
  }

  private async rpc(
    method: string,
    params: unknown,
    options?: { sendSession?: boolean },
  ): Promise<unknown> {
    const id = this.nextId++;
    const response = await this.post(JSON.stringify({ jsonrpc: "2.0", id, method, params }), options?.sendSession !== false);
    const body = await response.text();
    this.noteSession(response);
    if (!response.ok) {
      if (isMissingSession(response.status, body)) {
        throw new MotifvoxError("mcp_session_expired", "TeamShared MCP session is missing or expired.");
      }
      throw new MotifvoxError("mcp_http_error", `TeamShared MCP ${method} failed (${response.status}).`);
    }
    try {
      return parseRpcBody(body);
    } catch (error) {
      if (error instanceof MotifvoxError && error.code === "mcp_rpc_error" && isMissingSession(200, error.message)) {
        throw new MotifvoxError("mcp_session_expired", "TeamShared MCP session is missing or expired.");
      }
      throw error;
    }
  }

  private async notify(method: string): Promise<void> {
    const response = await this.post(JSON.stringify({ jsonrpc: "2.0", method }), true);
    const body = await response.text();
    this.noteSession(response);
    if (response.ok || response.status === 202 || response.status === 204) return;
    if (isMissingSession(response.status, body)) {
      throw new MotifvoxError("mcp_session_expired", "TeamShared MCP session is missing or expired.");
    }
    throw new MotifvoxError("mcp_http_error", `TeamShared MCP ${method} failed (${response.status}).`);
  }

  private post(body: string, sendSession: boolean): Promise<Response> {
    return this.fetchImpl(this.options.url, {
      method: "POST",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: this.headers(sendSession),
      body,
    });
  }

  private noteSession(response: Response): void {
    const session = response.headers.get("mcp-session-id");
    if (session) this.sessionId = session;
  }

  private headers(sendSession: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${this.options.apiKey}`,
    };
    if (sendSession && this.sessionId) {
      headers["Mcp-Session-Id"] = this.sessionId;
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
    const serverCode = structuredErrorCode(record);
    throw new MotifvoxError("mcp_tool_error", text || "TeamShared tool returned an error.", serverCode ? { serverCode } : undefined);
  }
  if (!text) return raw;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

/** Code on the tool result's structured error. The text prefix is only a fallback. */
function structuredErrorCode(record: Record<string, unknown>): string | undefined {
  const structured = jsonRecord(record.structuredContent);
  const meta = jsonRecord(record._meta);
  const candidates = [record.error, structured, structured?.error, meta?.error, meta];
  for (const candidate of candidates) {
    const code = errorCode(candidate);
    if (code) return code;
  }
  return undefined;
}

function errorCode(value: unknown): string | undefined {
  if (typeof value === "string" && /^[a-z][a-z0-9_]*$/i.test(value)) return value;
  const record = jsonRecord(value);
  if (!record || typeof record.code !== "string" || !/^[a-z][a-z0-9_]*$/i.test(record.code)) return undefined;
  return record.code;
}

function isMissingSession(status: number, body: string): boolean {
  if (status !== 200 && status !== 400 && status !== 404) return false;
  return /missing session id|session expired|unknown session|session not found/i.test(body);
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
