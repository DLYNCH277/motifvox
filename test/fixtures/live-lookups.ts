/**
 * Shapes captured from a live dry run. HTTP 200, isError true, and a structured error
 * beside the prefixed message. Playbook and agent-vault replies do not throw.
 */

export const AGENT_MISSING_TEXT =
  "unknown_agent: no agent record 'agent-motifvox' in this org; list them with agent_list";

export function missingSkillText(name: string): string {
  return `bad_request: No active skill named '${name}'. This is not an empty skill. If you have memory_skills_list, check the name there; if you have memory_skill_set, you can create it. Otherwise, do not retry: note the missing skill on the work item and continue without it.`;
}

export const ORG_VAULT_REFUSED_TEXT =
  "agent_seat_refused: an agent seat can read only its own vault and its user's; another vault or the org vault needs a person with secret:manage";

export const EMPTY_PLAYBOOK: Record<string, never> = {};

export const AGENT_VAULT_EMPTY = { kind: "agent", owner_id: "owner_test", count: 0 };

/** Tool result the MCP connection turns into MotifvoxError code mcp_tool_error plus serverCode. */
export function liveToolError(code: string, text: string): {
  isError: true;
  content: [{ type: "text"; text: string }];
  error: { code: string; message: string };
} {
  const message = text.replace(/^[a-z][a-z0-9_]+:\s*/i, "");
  return {
    isError: true,
    content: [{ type: "text", text }],
    error: { code, message },
  };
}
