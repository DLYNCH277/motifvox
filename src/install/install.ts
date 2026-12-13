import type { McpTransport } from "../memory/mcp.js";
import { jsonRecord } from "../text.js";
import {
  AGENT_DISPLAY_NAME,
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
  const lines: string[] = [];
  lines.push(options.apply ? "Applying Motifvox to this TeamShared org." : "Dry run. Nothing will be written. Re-run with --apply to install.");
  lines.push(`Agent: ${AGENT_DISPLAY_NAME} (${AGENT_SLUG}). Model ${model}. Spend cap $${budgetUsd} per ${DEFAULT_BUDGET_PERIOD}.`);
  lines.push(`Tools: ${TOOL_PATTERNS.join(", ")}.`);
  lines.push("Not granted: github_*, mailbox_send, memory_forget, shell, or any tool that posts outside TeamShared.");

  const existing = await readAgent(mcp);
  lines.push(existing ? "Agent record: update the fields that differ." : "Agent record: create it.");

  for (const skill of SKILLS) {
    const current = await readBody(mcp, "memory_skill_get", skill.name);
    if (current?.body === skill.body) {
      lines.push(`Skill ${skill.name}: unchanged (version ${current.version ?? "?"}).`);
      continue;
    }
    lines.push(`Skill ${skill.name}: ${current ? "new version" : "create"}.`);
    if (options.apply) {
      await mcp.callTool("memory_skill_set", {
        name: skill.name,
        body_md: skill.body,
        description: skill.description,
        tags: ["motifvox"],
        ...(current?.version !== undefined ? { expected_version: current.version } : {}),
      });
    }
  }

  for (const playbook of PLAYBOOK_DOCS) {
    const current = await readBody(mcp, "memory_playbook_get", playbook.name);
    const recipe = JSON.stringify({ skills: [...playbook.skills] });
    if (current?.body === recipe) {
      lines.push(`Playbook ${playbook.name}: unchanged.`);
      continue;
    }
    lines.push(`Playbook ${playbook.name}: ${current ? "new version" : "create"}. Launch run will show it on the Playbooks page.`);
    if (options.apply) {
      await mcp.callTool("memory_playbook_set", {
        name: playbook.name,
        description: playbook.description,
        steps_md: playbook.steps,
        tool_recipe: { skills: [...playbook.skills] },
        tags: ["motifvox"],
        ...(current?.version !== undefined ? { expected_version: current.version } : {}),
      });
    }
  }

  const spec = agentSpec({ model, budgetUsd, budgetPeriod: DEFAULT_BUDGET_PERIOD });
  lines.push(options.apply ? "Agent spec: apply." : "Agent spec: would send to agent_import.");
  if (options.apply) {
    await mcp.callTool("agent_import", { spec, apply: true });
  } else {
    await mcp.callTool("agent_import", { spec, apply: false });
  }

  lines.push(
    routineEnabled
      ? `Weekly routine ${ROUTINE_NAME}: enable (${cron} ${timezone}).`
      : `Weekly routine ${ROUTINE_NAME}: leave off (${cron} ${timezone}). Turn it on with motifvox install --apply --routine.`,
  );
  if (options.apply) {
    await mcp.callTool("agent_routine_set", {
      agent_slug: AGENT_SLUG,
      name: ROUTINE_NAME,
      cron,
      timezone,
      enabled: routineEnabled,
      prompt: "Run the motifvox-weekly-drafts playbook. Draft posts for approval. Do not post them.",
    });
  }

  const vault = await vaultHasXToken(mcp);
  lines.push(
    vault
      ? "Vault: X_BEARER_TOKEN is present. Listening can run after it is granted to the Motifvox agent."
      : "Vault: no X_BEARER_TOKEN found. Listening stays unavailable until an admin adds it under Settings > Security > Vault and grants it to the Motifvox agent.",
  );
  lines.push("A $0 spend cap blocks every run. This install uses a cap above zero.");
  return { text: lines.join("\n"), applied: options.apply };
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
    await mcp.callTool("agent_routine_set", {
      agent_slug: AGENT_SLUG,
      name: ROUTINE_NAME,
      cron: DEFAULT_CRON,
      timezone: DEFAULT_TIMEZONE,
      enabled: false,
      prompt: "Run the motifvox-weekly-drafts playbook. Draft posts for approval. Do not post them.",
    });
    await mcp.callTool("agent_update", { slug: AGENT_SLUG, status: "paused" });
  }
  return { text: lines.join("\n"), applied: apply };
}

async function readAgent(mcp: McpTransport): Promise<boolean> {
  try {
    const result = await mcp.callTool("agent_get", { slug: AGENT_SLUG });
    const record = jsonRecord(result);
    return Boolean(record && (record.slug || record.display_name || record.agent));
  } catch {
    return false;
  }
}

async function readBody(
  mcp: McpTransport,
  tool: "memory_skill_get" | "memory_playbook_get",
  name: string,
): Promise<{ body: string; version?: number } | null> {
  try {
    const result = await mcp.callTool(tool, { name });
    const record = jsonRecord(result);
    if (!record) return null;
    const body =
      stringField(record, ["body_md", "body", "steps_md"]) ??
      (record.tool_recipe ? JSON.stringify(record.tool_recipe) : undefined);
    if (!body) return null;
    const version = typeof record.version === "number" ? record.version : undefined;
    return { body, ...(version !== undefined ? { version } : {}) };
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

async function vaultHasXToken(mcp: McpTransport): Promise<boolean> {
  try {
    const result = await mcp.callTool("secret_list", { kind: "agent" });
    return JSON.stringify(result).includes("X_BEARER_TOKEN");
  } catch {
    return false;
  }
}

function stringField(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

function isMissing(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /not found|unknown|no active|404/i.test(message);
}
