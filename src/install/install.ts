import { MotifvoxError } from "../errors.js";
import type { McpTransport } from "../memory/mcp.js";
import { jsonRecord } from "../text.js";
import {
  AGENT_DISPLAY_NAME,
  AGENT_RECORD_ID,
  AGENT_SLUG,
  DEFAULT_BUDGET_PERIOD,
  DEFAULT_BUDGET_USD,
  DEFAULT_CRON,
  DEFAULT_MODEL,
  DEFAULT_TIMEZONE,
  PLAYBOOK_DOCS,
  ROUTINE_NAME,
  SKILLS,
  TOOL_PATTERNS,
  agentSpec,
  assertSafeToolPatterns,
} from "./catalog.js";

export interface InstallOptions {
  apply: boolean;
  budgetUsd?: string;
  model?: string;
  /** When true, the weekly routine is enabled. Default false. */
  routine?: boolean;
  cron?: string;
  timezone?: string;
}

export interface InstallResult {
  text: string;
  applied: boolean;
}

/**
 * Create or update the Motifvox agent, skills, and playbooks.
 * Dry run unless apply is true. A second run skips a skill whose body is unchanged.
 */
export async function installMotifvox(mcp: McpTransport, options: InstallOptions): Promise<InstallResult> {
  assertSafeToolPatterns(TOOL_PATTERNS);
  const budgetUsd = options.budgetUsd ?? DEFAULT_BUDGET_USD;
  const model = options.model ?? DEFAULT_MODEL;
  const cron = options.cron ?? DEFAULT_CRON;
  const timezone = options.timezone ?? DEFAULT_TIMEZONE;
  const routineEnabled = options.routine === true;
  const created: string[] = [];
  const lines: string[] = [];
  lines.push(options.apply ? "Applying Motifvox to this TeamShared org." : "Dry run. Nothing will be written. Re-run with --apply to install.");
  lines.push(`Agent: ${AGENT_DISPLAY_NAME} (${AGENT_SLUG}). Model ${model}.`);
  lines.push(`Tools: ${TOOL_PATTERNS.join(", ")}.`);
  lines.push("Not granted: github_*, mailbox_send, memory_forget, shell, or any tool that posts outside TeamShared.");
  lines.push(
    `Spend cap $${budgetUsd} per ${DEFAULT_BUDGET_PERIOD} is set with agent_update after the agent exists. The import spec cannot carry the cap.`,
  );

  const spec = agentSpec({ model });
  const validation = await callTeamShared(mcp, "agent_import", { spec, apply: false }, created);
  lines.push(`TeamShared checked the agent spec: ${validationSummary(validation)}`);
  lines.push(modelNote(validation, model));

  const existing = await readAgent(mcp);
  lines.push(existing ? "Agent record: update the fields that differ." : "Agent record: create it.");

  const skillPlans: { skill: (typeof SKILLS)[number]; current: { body: string; version?: number } | null }[] = [];
  for (const skill of SKILLS) {
    const current = await readBody(mcp, "memory_skill_get", skill.name);
    skillPlans.push({ skill, current });
    lines.push(
      current?.body === skill.body
        ? `Skill ${skill.name}: unchanged (version ${current.version ?? "?"}).`
        : `Skill ${skill.name}: ${current ? "new version" : "create"}.`,
    );
  }

  for (const playbook of PLAYBOOK_DOCS) {
    const current = await readBody(mcp, "memory_playbook_get", playbook.name);
    const recipe = JSON.stringify({ skills: [...playbook.skills] });
    lines.push(
      current?.body === recipe
        ? `Playbook ${playbook.name}: unchanged.`
        : `Playbook ${playbook.name}: ${current ? "new version" : "create"}. Launch run will show it on the Playbooks page.`,
    );
  }

  lines.push(
    routineEnabled
      ? `Weekly routine ${ROUTINE_NAME}: enable (${cron} ${timezone}).`
      : `Weekly routine ${ROUTINE_NAME}: leave off (${cron} ${timezone}). Turn it on with motifvox install --apply --routine.`,
  );
  lines.push(await vaultReport(mcp));
  lines.push("A $0 spend cap blocks every run. This install uses a cap above zero.");
  if (!options.apply) return { text: lines.join("\n"), applied: false };

  try {
    await callTeamShared(mcp, "agent_import", { spec, apply: true }, created);
    created.push("agent Motifvox");
    await callTeamShared(
      mcp,
      "agent_update",
      { slug: AGENT_RECORD_ID, budget_usd: budgetUsd, budget_period: DEFAULT_BUDGET_PERIOD },
      created,
    );
    created.push(`spend cap $${budgetUsd}/${DEFAULT_BUDGET_PERIOD}`);

    for (const plan of skillPlans) {
      if (plan.current?.body === plan.skill.body) continue;
      await callTeamShared(
        mcp,
        "memory_skill_set",
        {
          name: plan.skill.name,
          body_md: plan.skill.body,
          description: plan.skill.description,
          tags: ["motifvox"],
          ...(plan.current?.version !== undefined ? { expected_version: plan.current.version } : {}),
        },
        created,
      );
      created.push(`skill ${plan.skill.name}`);
    }

    for (const playbook of PLAYBOOK_DOCS) {
      const current = await readBody(mcp, "memory_playbook_get", playbook.name);
      const recipe = JSON.stringify({ skills: [...playbook.skills] });
      if (current?.body === recipe) continue;
      await callTeamShared(
        mcp,
        "memory_playbook_set",
        {
          name: playbook.name,
          description: playbook.description,
          steps_md: playbook.steps,
          tool_recipe: { skills: [...playbook.skills] },
          tags: ["motifvox"],
          ...(current?.version !== undefined ? { expected_version: current.version } : {}),
        },
        created,
      );
      created.push(`playbook ${playbook.name}`);
    }

    await callTeamShared(
      mcp,
      "agent_routine_set",
      {
        agent_slug: AGENT_RECORD_ID,
        name: ROUTINE_NAME,
        cron,
        timezone,
        enabled: routineEnabled,
        prompt: "Run the motifvox-weekly-drafts playbook. Draft posts for approval. Do not post them.",
      },
      created,
    );
    created.push(routineEnabled ? "weekly routine enabled" : "weekly routine saved and left off");
  } catch (error) {
    if (error instanceof MotifvoxError && error.code === "teamshared_rejected") throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw partialFailure(message, created);
  }

  lines.push("Install finished. Nothing was posted.");
  return { text: lines.join("\n"), applied: true };
}

/** Pause the agent and disable the routine. Skills, playbooks, memories, and Work items stay. */
export async function uninstallMotifvox(mcp: McpTransport, apply: boolean): Promise<InstallResult> {
  const lines = [
    apply ? "Pausing Motifvox in this TeamShared org." : "Dry run. Nothing will be changed. Re-run with --apply to pause.",
    `Routine ${ROUTINE_NAME}: disable. The schedule stays, turned off.`,
    `Agent ${AGENT_DISPLAY_NAME}: set status to paused, so it starts no runs.`,
    "Cannot delete from here: skills, playbooks, memories, Work items, and Vault secrets. They remain until an admin removes them in TeamShared.",
  ];
  if (apply) {
    const created = ["routine schedule", "agent record"];
    await callTeamShared(
      mcp,
      "agent_routine_set",
      {
        agent_slug: AGENT_RECORD_ID,
        name: ROUTINE_NAME,
        cron: DEFAULT_CRON,
        timezone: DEFAULT_TIMEZONE,
        enabled: false,
        prompt: "Run the motifvox-weekly-drafts playbook. Draft posts for approval. Do not post them.",
      },
      created,
    );
    await callTeamShared(mcp, "agent_update", { slug: AGENT_RECORD_ID, status: "paused" }, created);
  }
  return { text: lines.join("\n"), applied: apply };
}

async function callTeamShared(
  mcp: McpTransport,
  name: string,
  args: Record<string, unknown>,
  created: string[],
): Promise<unknown> {
  let result: unknown;
  try {
    result = await mcp.callTool(name, args);
  } catch (error) {
    if (isLookup(name) && isAbsent(error)) return null;
    const message = error instanceof Error ? error.message : String(error);
    throw partialFailure(message, created, error);
  }
  if (isLookup(name) && isAbsent(result)) return null;
  const failure = teamSharedFailure(result);
  if (failure) throw partialFailure(failure, created, result);
  return result;
}

/** A TeamShared tool reply that means the call did not succeed. */
export function teamSharedFailure(result: unknown): string | null {
  const record = jsonRecord(result);
  if (!record) return null;
  const status = typeof record.status === "string" ? record.status.toLowerCase() : "";
  const errorField = record.error;
  const code = teamSharedStatusCode(record);
  const failed =
    record.ok === false ||
    record.isError === true ||
    status === "invalid_spec" ||
    status === "error" ||
    status === "conflict" ||
    code === "invalid_spec" ||
    errorField !== undefined;
  if (!failed) return null;
  const messages = errorMessages(record);
  return messages.join(" ") || "TeamShared rejected the request.";
}

function errorMessages(record: Record<string, unknown>): string[] {
  const messages: string[] = [];
  const push = (value: unknown) => {
    if (typeof value === "string" && value.trim()) messages.push(value.trim());
  };
  push(record.message);
  if (Array.isArray(record.errors)) for (const item of record.errors) push(item);
  const nested = jsonRecord(record.error);
  if (typeof record.error === "string") push(record.error);
  if (nested) {
    push(nested.message);
    if (Array.isArray(nested.errors)) for (const item of nested.errors) push(item);
  }
  return messages;
}

function partialFailure(message: string, created: string[], source?: unknown): MotifvoxError {
  const done = created.length > 0 ? `Already created: ${created.join("; ")}.` : "Nothing was written.";
  const undo =
    created.length > 0
      ? " If something was created, run motifvox uninstall --apply to pause the agent and turn the routine off."
      : "";
  const hint =
    source !== undefined && teamSharedStatusCode(source) === "forbidden"
      ? " A tsk_ key is an agent seat and cannot install. The dry run still works. A real install needs an org admin, for example through the TeamShared connector as the org owner."
      : "";
  return new MotifvoxError("teamshared_rejected", `TeamShared said: ${message} ${done}${undo}${hint}`);
}

function validationSummary(result: unknown): string {
  const record = jsonRecord(result);
  if (!record) return "accepted.";
  if (Array.isArray(record.changes) && record.changes.length > 0) {
    return `accepted. Planned changes: ${record.changes.map(String).join(", ")}.`;
  }
  if (typeof record.message === "string" && record.message.trim()) return record.message.trim();
  return "accepted.";
}

function modelNote(result: unknown, model: string): string {
  const text = JSON.stringify(result ?? "");
  if (!text.toLowerCase().includes(model.toLowerCase())) {
    return `Model ${model}: this check did not say whether TeamShared accepts it.`;
  }
  if (/reject|unknown model|invalid model|unsupported/i.test(text)) {
    return `Model ${model}: TeamShared's reply mentions it and looks like a rejection.`;
  }
  return `Model ${model}: TeamShared's reply mentions it and did not reject it.`;
}

async function readAgent(mcp: McpTransport): Promise<boolean> {
  const result = await callTeamShared(mcp, "agent_get", { slug: AGENT_RECORD_ID }, []);
  const record = jsonRecord(result);
  return Boolean(record && (record.slug || record.display_name || record.agent));
}

async function readBody(
  mcp: McpTransport,
  tool: "memory_skill_get" | "memory_playbook_get",
  name: string,
): Promise<{ body: string; version?: number } | null> {
  const result = await callTeamShared(mcp, tool, { name }, []);
  const record = jsonRecord(result);
  if (!record) return null;
  const body =
    stringField(record, ["body_md", "body", "steps_md"]) ??
    (record.tool_recipe ? JSON.stringify(record.tool_recipe) : undefined);
  if (!body) return null;
  const version = typeof record.version === "number" ? record.version : undefined;
  return { body, ...(version !== undefined ? { version } : {}) };
}

const ORG_VAULT_NOTE =
  "Couldn't check the org vault from an API key. If you want X listening, add X_BEARER_TOKEN in Settings > Security > Vault.";

async function vaultReport(mcp: McpTransport): Promise<string> {
  const agent = await secretNames(mcp, "agent");
  const org = await secretNames(mcp, "org");
  const lines = [
    vaultLine("agent", agent),
    vaultLine("org", org),
    "Only secret names were checked. Values were not read.",
  ];
  if (!agent.found && !org.found && !org.note) {
    lines.push("Listening stays unavailable until an admin adds X_BEARER_TOKEN under Settings > Security > Vault and grants it to the Motifvox agent.");
  }
  return lines.join(" ");
}

function vaultLine(kind: "agent" | "org", result: { found: boolean; error?: string; note?: string }): string {
  if (result.note) return result.note;
  if (result.found) return `Found X_BEARER_TOKEN in the ${kind} vault.`;
  if (result.error) return `Could not check the ${kind} vault: ${result.error}`;
  return `X_BEARER_TOKEN is not in the ${kind} vault.`;
}

async function secretNames(
  mcp: McpTransport,
  kind: "agent" | "org",
): Promise<{ found: boolean; error?: string; note?: string }> {
  try {
    const result = await mcp.callTool("secret_list", { kind });
    if (kind === "org" && teamSharedStatusCode(result) === "agent_seat_refused") return { found: false, note: ORG_VAULT_NOTE };
    const failure = teamSharedFailure(result);
    if (failure) return { found: false, error: failure };
    return { found: listedSecretNames(result).includes("X_BEARER_TOKEN") };
  } catch (error) {
    if (kind === "org" && teamSharedStatusCode(error) === "agent_seat_refused") return { found: false, note: ORG_VAULT_NOTE };
    return { found: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Names from a secrets/names array. A reply with no array, such as {count:0}, lists nothing. */
function listedSecretNames(value: unknown): string[] {
  const record = jsonRecord(value);
  if (!record) return [];
  const list = record.secrets ?? record.names ?? record.items;
  if (!Array.isArray(list)) return [];
  const names: string[] = [];
  for (const item of list) {
    if (typeof item === "string" && item.length > 0) names.push(item);
    const row = jsonRecord(item);
    if (row && typeof row.name === "string" && row.name.length > 0) names.push(row.name);
  }
  return names;
}

function stringField(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

const ABSENT_CODES = new Set([
  "unknown_agent",
  "unknown_skill",
  "unknown_playbook",
  "unknown_procedure",
  "unknown_routine",
  "not_found",
  "skill_not_found",
  "playbook_not_found",
]);

const LOOKUP_TOOLS = new Set([
  "agent_get",
  "memory_skill_get",
  "memory_playbook_get",
  "memory_procedure_get",
  "agent_routine_get",
  "agent_routine_list",
]);

function isLookup(name: string): boolean {
  return LOOKUP_TOOLS.has(name);
}

/** Missing agent, skill, playbook, procedure, or routine. */
function isAbsent(value: unknown): boolean {
  if (isEmptyRecord(value)) return true;
  const message = detailText(value);
  if (/no active skill named/i.test(message)) return true;
  const code = teamSharedStatusCode(value);
  if (ABSENT_CODES.has(code)) return true;
  if (code === "bad_request") return false;
  if (code && !isWrapperCode(code)) return false;
  return /no agent record|no active playbook|no active procedure|no active routine|routine not found|not found|unknown skill|unknown playbook|unknown procedure|unknown routine/i.test(
    message,
  );
}

/**
 * Status code for a TeamShared reply or thrown tool error.
 * The structured server code wins. A wrapper such as mcp_tool_error then uses the message prefix.
 */
function teamSharedStatusCode(value: unknown): string {
  if (value instanceof MotifvoxError && value.serverCode && !isWrapperCode(value.serverCode.toLowerCase())) {
    return value.serverCode.toLowerCase();
  }
  const outer = outerCode(value);
  if (isWrapperCode(outer)) return leadingCode(messageOf(value)) || outer;
  if (outer) return outer;
  return leadingCode(messageOf(value));
}

function isEmptyRecord(value: unknown): boolean {
  if (value instanceof Error || !value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.keys(value).length === 0;
}

function detailText(value: unknown): string {
  if (value instanceof Error) return value.message;
  if (typeof value === "string") return value;
  const record = jsonRecord(value);
  if (!record) return "";
  const nested = typeof record.error === "string" ? record.error : "";
  return [messageOf(value), nested].filter((part) => part.length > 0).join(" ") || JSON.stringify(record);
}

function isWrapperCode(code: string): boolean {
  return code === "error" || code.startsWith("mcp_");
}

function outerCode(value: unknown): string {
  if (value instanceof MotifvoxError) return value.code.toLowerCase();
  const record = jsonRecord(value);
  const nested = record ? jsonRecord(record.error) : null;
  const coded = stringField(record ?? {}, ["code"]) || stringField(nested ?? {}, ["code"]);
  if (coded && /^[a-z][a-z0-9_]*$/i.test(coded)) return coded.toLowerCase();
  return "";
}

function messageOf(value: unknown): string {
  if (value instanceof Error) return value.message;
  const record = jsonRecord(value);
  if (typeof record?.message === "string") return record.message;
  const nested = record ? jsonRecord(record.error) : null;
  if (typeof nested?.message === "string") return nested.message;
  return typeof value === "string" ? value : "";
}

function leadingCode(message: string): string {
  const prefixed = message.match(/^([a-z][a-z0-9_]*)\s*:/i);
  return prefixed?.[1]?.toLowerCase() ?? "";
}
