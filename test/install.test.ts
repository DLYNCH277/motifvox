import { describe, expect, it } from "vitest";

import { runCli } from "../src/cli/main.js";
import { draftWorkArgs, NEVER_POST, PERSONA_MD, SKILLS, TOOL_PATTERNS, assertSafeToolPatterns } from "../src/install/catalog.js";
import { installMotifvox, uninstallMotifvox } from "../src/install/install.js";
import { MotifvoxError } from "../src/errors.js";
import { interpretToolResult, type McpTransport } from "../src/memory/mcp.js";
import {
  AGENT_MISSING_TEXT,
  AGENT_VAULT_EMPTY,
  EMPTY_PLAYBOOK,
  ORG_VAULT_REFUSED_TEXT,
  liveToolError,
  missingSkillText,
} from "./fixtures/live-lookups.js";

/** Throws the same MotifvoxError the MCP connection throws for a live tool error. */
function throwLive(code: string, text: string): never {
  return interpretToolResult(liveToolError(code, text)) as never;
}

function installServer() {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const skills = new Map<string, { body: string; version: number }>();
  const playbooks = new Map<string, { recipe: string; version: number }>();
  let agent = false;
  const transport: McpTransport = {
    async callTool(name, args) {
      calls.push({ name, args });
      if (name === "agent_get") {
        if (!agent) throw new Error("agent not found");
        return { slug: "motifvox", display_name: "Motifvox" };
      }
      if (name === "memory_skill_get") {
        const found = skills.get(String(args.name));
        if (!found) throw new Error(`No active skill named '${String(args.name)}'`);
        return { body_md: found.body, version: found.version };
      }
      if (name === "memory_skill_set") {
        const version = (skills.get(String(args.name))?.version ?? 0) + 1;
        skills.set(String(args.name), { body: String(args.body_md), version });
        return { version };
      }
      if (name === "memory_playbook_get") {
        const found = playbooks.get(String(args.name));
        if (!found) throw new Error("playbook not found");
        return { tool_recipe: JSON.parse(found.recipe) as unknown, version: found.version };
      }
      if (name === "memory_playbook_set") {
        const recipe = JSON.stringify(args.tool_recipe);
        const version = (playbooks.get(String(args.name))?.version ?? 0) + 1;
        playbooks.set(String(args.name), { recipe, version });
        return { version };
      }
      if (name === "agent_import") {
        if (args.apply === true) agent = true;
        return { apply: args.apply, changes: agent ? ["update"] : ["create"] };
      }
      if (name === "agent_routine_set" || name === "agent_update") return { ok: true };
      if (name === "secret_list") return { secrets: [] };
      throw new Error(`unexpected tool ${name}`);
    },
  };
  return { transport, calls, skills };
}

describe("TeamShared installer", () => {
  it("prints a dry run and does not write skills", async () => {
    const server = installServer();
    const result = await installMotifvox(server.transport, { apply: false });
    expect(result.text).toMatch(/Dry run/);
    expect(result.text).toContain("Motifvox");
    expect(result.text).toContain("motifvox-onboard");
    expect(result.text).toContain("motifvox-weekly-drafts");
    expect(result.text).toMatch(/leave off/);
    expect(server.calls.some((call) => call.name === "memory_skill_set")).toBe(false);
    expect(server.calls.some((call) => call.name === "agent_import" && call.args.apply === true)).toBe(false);
    expect(server.calls.some((call) => call.name === "agent_import" && call.args.apply === false)).toBe(true);
    const spec = String(server.calls.find((call) => call.name === "agent_import")?.args.spec);
    expect(spec).toContain('"version": 1');
    expect(spec).not.toContain("budget_usd");
    expect(spec).not.toContain("budget_period");
    expect(spec).not.toContain("github_");
    expect(spec).not.toContain("mailbox_send");
    expect(spec).not.toContain("memory_forget");
    expect(result.text).toMatch(/did not say whether TeamShared accepts it/);
    const names = server.calls.map((call) => call.name);
    expect(names.indexOf("agent_import")).toBeLessThan(names.indexOf("memory_skill_get"));
  });

  it("applies once and skips unchanged skills on the next run", async () => {
    const server = installServer();
    await installMotifvox(server.transport, { apply: true, routine: true, cron: "0 9 * * 1" });
    const writes = server.calls.filter((call) => call.name === "memory_skill_set");
    expect(writes).toHaveLength(SKILLS.length);
    expect(server.calls.some((call) => call.name === "agent_import" && call.args.apply === true)).toBe(true);
    const applyNames = server.calls.map((call) =>
      call.name === "agent_import" ? `agent_import:${String(call.args.apply)}` : call.name,
    );
    const created = applyNames.indexOf("agent_import:true");
    const budget = server.calls.findIndex((call) => call.name === "agent_update" && call.args.budget_usd === "5");
    const skillWrite = applyNames.indexOf("memory_skill_set");
    expect(applyNames.indexOf("agent_import:false")).toBeLessThan(created);
    expect(created).toBeLessThan(budget);
    expect(budget).toBeLessThan(skillWrite);
    const routine = server.calls.find((call) => call.name === "agent_routine_set");
    expect(routine?.args.enabled).toBe(true);
    server.calls.length = 0;
    const again = await installMotifvox(server.transport, { apply: true });
    expect(server.calls.some((call) => call.name === "memory_skill_set")).toBe(false);
    expect(again.text).toMatch(/unchanged/);
  });

  it("uninstall pauses the agent and does not pretend skills are deleted", async () => {
    const server = installServer();
    const dry = await uninstallMotifvox(server.transport, false);
    expect(dry.text).toMatch(/Dry run/);
    expect(dry.text).toMatch(/Cannot delete/);
    expect(server.calls.some((call) => call.name === "agent_update")).toBe(false);
    await uninstallMotifvox(server.transport, true);
    expect(server.calls.some((call) => call.name === "agent_update" && call.args.status === "paused")).toBe(true);
    expect(server.calls.some((call) => call.name === "agent_routine_set" && call.args.enabled === false)).toBe(true);
  });

  it("refuses destructive tool patterns", () => {
    expect(() => assertSafeToolPatterns(["memory_forget"])).toThrow(/Refusing/);
    expect(() => assertSafeToolPatterns(["github_*"])).toThrow(/Refusing/);
    expect(() => assertSafeToolPatterns(["mailbox_send"])).toThrow(/Refusing/);
    expect(TOOL_PATTERNS).toContain("message_send");
    expect(TOOL_PATTERNS).toContain("memory_skill_feedback");
    expect(TOOL_PATTERNS.some((pattern) => pattern.includes("forget") || pattern.startsWith("github_"))).toBe(false);
  });

  it("keeps the safety rules and adds the fast path, approval items, and skill proposals", () => {
    expect(PERSONA_MD).toContain(NEVER_POST);
    expect(PERSONA_MD).toContain("Never use the org soul, or context_prepare additional_context, as the brand voice or as draft copy.");
    expect(PERSONA_MD).toContain("Fast path.");
    expect(PERSONA_MD).toContain("Fetch each thing once.");
    expect(PERSONA_MD).toContain("At most one heads-up per run.");
    expect(PERSONA_MD.length).toBeLessThanOrEqual(4000);
    expect(PERSONA_MD).not.toContain("Improving skills:");
    expect(PERSONA_MD).not.toContain("Read the rulebook once per turn, then write.");
    const draft = SKILLS.find((skill) => skill.name === "motifvox-draft");
    const review = SKILLS.find((skill) => skill.name === "motifvox-review");
    expect(draft?.body).toContain(NEVER_POST);
    expect(draft?.body).toContain('A short reply such as "1", "yes", or an acknowledgement does not need it.');
    expect(draft?.body).toContain("Always item_type approval, never task.");
    expect(draft?.body).toContain("Do not mention posting schedules or cadences that are not in the motifvox skills.");
    expect(draft?.body).toContain("Do not call any external send.");
    expect(review?.body).toContain("Never rewrite a skill directly.");
    expect(review?.body).toContain("Do not post it.");
  });

  it("puts the no-post rule in every skill and opens an approval work item for a draft", () => {
    for (const skill of SKILLS) {
      expect(skill.body).toMatch(/Never post/);
      expect(skill.body).toMatch(/soul/);
    }
    const work = draftWorkArgs({
      id: "dft_1",
      brandId: "harbor",
      angle: "voice drift",
      posts: ["The rulebook sits next to the draft."],
      lintScore: 90,
    });
    expect(work.item_type).toBe("approval");
    expect(work.tags).toEqual(["motifvox", "brand:harbor", "draft", "dft_1"]);
    expect(String(work.description_md)).toContain("The rulebook sits next to the draft.");
    expect(String(work.description_md)).toMatch(/does not post/i);
    expect(JSON.stringify(work)).not.toContain("/2/tweets");
  });

  it("prints the dry run from the CLI", async () => {
    const server = installServer();
    const stdout: string[] = [];
    const code = await runCli(["install"], {
      env: {
        TEAMSHARED_MCP_URL: "https://mcp.example.test/mcp",
        TEAMSHARED_API_KEY: "tsk_test",
      },
      transport: server.transport,
      stdout: (chunk) => stdout.push(chunk),
      stderr: () => undefined,
    });
    expect(code).toBe(0);
    expect(stdout.join("")).toMatch(/Dry run/);
  });

  it("fails the dry run when TeamShared rejects the spec", async () => {
    const calls: { name: string }[] = [];
    const transport: McpTransport = {
      async callTool(name) {
        calls.push({ name });
        if (name === "agent_import") {
          return {
            status: "invalid_spec",
            errors: ["unknown field(s): budget_period, budget_usd", "version must be 1"],
          };
        }
        return { ok: true };
      },
    };
    const stderr: string[] = [];
    const code = await runCli(["install"], {
      env: { TEAMSHARED_MCP_URL: "https://mcp.example.test/mcp", TEAMSHARED_API_KEY: "tsk_test" },
      transport,
      stdout: () => undefined,
      stderr: (chunk) => stderr.push(chunk),
    });
    expect(code).toBe(1);
    const text = stderr.join("");
    expect(text).toMatch(/unknown field\(s\): budget_period, budget_usd/);
    expect(text).toMatch(/version must be 1/);
    expect(text).toMatch(/Nothing was written/);
    expect(text).not.toMatch(/uninstall/);
    expect(calls.some((call) => call.name === "memory_skill_set")).toBe(false);
  });

  it("finishes a dry run from the live lookup shapes and does not mention uninstall", async () => {
    const names: string[] = [];
    const transport: McpTransport = {
      async callTool(name, args) {
        names.push(name);
        if (name === "agent_import") return { ok: true, applied: false, action: "create" };
        if (name === "agent_get") {
          expect(args.slug).toBe("agent-motifvox");
          throwLive("unknown_agent", AGENT_MISSING_TEXT);
        }
        if (name === "memory_skill_get") throwLive("bad_request", missingSkillText(String(args.name)));
        if (name === "memory_playbook_get") return EMPTY_PLAYBOOK;
        if (name === "secret_list" && args.kind === "agent") return AGENT_VAULT_EMPTY;
        if (name === "secret_list" && args.kind === "org") throwLive("agent_seat_refused", ORG_VAULT_REFUSED_TEXT);
        throw new Error(`unexpected ${name}`);
      },
    };
    const result = await installMotifvox(transport, { apply: false });
    expect(result.applied).toBe(false);
    expect(result.text).toMatch(/Agent record: create it/);
    expect(result.text).toMatch(/Skill motifvox-onboard: create/);
    expect(result.text).toMatch(/Playbook motifvox-onboard-brand: create/);
    expect(result.text).toMatch(/X_BEARER_TOKEN is not in the agent vault/);
    expect(result.text).toContain(
      "Couldn't check the org vault from an API key. If you want X listening, add X_BEARER_TOKEN in Settings > Security > Vault.",
    );
    expect(result.text).not.toMatch(/agent_seat_refused/);
    expect(result.text).not.toMatch(/uninstall/);
    expect(names).not.toContain("agent_routine_get");
    expect(names).not.toContain("agent_routine_list");
    expect(names).not.toContain("memory_procedure_get");
  });

  it("explains forbidden when install --apply is refused", async () => {
    const transport: McpTransport = {
      async callTool(name, args) {
        if (name === "agent_import" && args.apply === true) throwLive("forbidden", "forbidden: org admin required");
        if (name === "agent_import") return { ok: true, applied: false, action: "create" };
        if (name === "agent_get") throwLive("unknown_agent", AGENT_MISSING_TEXT);
        if (name === "memory_skill_get") throwLive("bad_request", missingSkillText(String(args.name)));
        if (name === "memory_playbook_get") return EMPTY_PLAYBOOK;
        if (name === "secret_list" && args.kind === "org") throwLive("agent_seat_refused", ORG_VAULT_REFUSED_TEXT);
        if (name === "secret_list") return AGENT_VAULT_EMPTY;
        if (name === "agent_update" || name === "agent_routine_set") return { ok: true };
        throw new Error(`unexpected ${name}`);
      },
    };
    const stderr: string[] = [];
    const code = await runCli(["install", "--apply"], {
      env: { TEAMSHARED_MCP_URL: "https://mcp.example.test/mcp", TEAMSHARED_API_KEY: "tsk_test" },
      transport,
      stdout: () => undefined,
      stderr: (chunk) => stderr.push(chunk),
    });
    expect(code).toBe(1);
    const text = stderr.join("");
    expect(text).toMatch(/forbidden/);
    expect(text).toMatch(/agent seat/);
    expect(text).toMatch(/dry run still works/i);
    expect(text).toMatch(/org admin/);
  });

  it("does not treat a general bad_request as a missing skill", async () => {
    const transport: McpTransport = {
      async callTool(name) {
        if (name === "agent_import") return { ok: true, applied: false, action: "create" };
        if (name === "agent_get") throwLive("unknown_agent", AGENT_MISSING_TEXT);
        if (name === "memory_skill_get") throwLive("bad_request", "bad_request: name must be a string");
        return {};
      },
    };
    await expect(installMotifvox(transport, { apply: false })).rejects.toThrow(/name must be a string/);
    await expect(installMotifvox(transport, { apply: false })).rejects.toThrow(/Nothing was written/);
    await expect(installMotifvox(transport, { apply: false })).rejects.not.toThrow(/uninstall/);
  });

  it("prefers the structured server code over the message prefix", async () => {
    let thrown: MotifvoxError | undefined;
    try {
      throwLive("bad_request", AGENT_MISSING_TEXT);
    } catch (error) {
      thrown = error as MotifvoxError;
    }
    expect(thrown?.code).toBe("mcp_tool_error");
    expect(thrown?.serverCode).toBe("bad_request");
    const transport: McpTransport = {
      async callTool(name) {
        if (name === "agent_import") return { ok: true, applied: false, action: "create" };
        if (name === "agent_get") throw thrown;
        return { ok: true };
      },
    };
    await expect(installMotifvox(transport, { apply: false })).rejects.toThrow(/no agent record/);
  });

  it("creates an empty playbook and sends expected_version only when the skill has one", async () => {
    const skillWrites: Record<string, unknown>[] = [];
    const playbookWrites: string[] = [];
    const transport: McpTransport = {
      async callTool(name, args) {
        if (name === "agent_import") return { ok: true, applied: true, action: "create" };
        if (name === "agent_get") throwLive("unknown_agent", AGENT_MISSING_TEXT);
        if (name === "memory_skill_get" && args.name === "motifvox-draft") return { body_md: "stale draft", version: 4 };
        if (name === "memory_skill_get" && args.name === "motifvox-review") return { body_md: "stale review" };
        if (name === "memory_skill_get") throwLive("bad_request", missingSkillText(String(args.name)));
        if (name === "memory_playbook_get") return EMPTY_PLAYBOOK;
        if (name === "memory_skill_set") {
          skillWrites.push(args);
          return { version: 1 };
        }
        if (name === "memory_playbook_set") {
          playbookWrites.push(String(args.name));
          return { ok: true };
        }
        if (name === "agent_update" || name === "agent_routine_set") return { ok: true };
        if (name === "secret_list" && args.kind === "org") throwLive("agent_seat_refused", ORG_VAULT_REFUSED_TEXT);
        if (name === "secret_list") return AGENT_VAULT_EMPTY;
        throw new Error(`unexpected ${name}`);
      },
    };
    const result = await installMotifvox(transport, { apply: true });
    expect(result.applied).toBe(true);
    expect(playbookWrites).toEqual(["motifvox-onboard-brand", "motifvox-weekly-drafts"]);
    const draft = skillWrites.find((args) => args.name === "motifvox-draft");
    const review = skillWrites.find((args) => args.name === "motifvox-review");
    expect(draft?.expected_version).toBe(4);
    expect(review).toBeDefined();
    expect(review).not.toHaveProperty("expected_version");
  });

  it("reports a partial apply and how to undo it", async () => {
    const server = installServer();
    const original = server.transport.callTool.bind(server.transport);
    let skillWrites = 0;
    server.transport.callTool = async (name, args) => {
      if (name === "memory_skill_set") {
        skillWrites += 1;
        if (skillWrites === 2) throw new Error("skill store full");
      }
      return original(name, args);
    };
    await expect(installMotifvox(server.transport, { apply: true })).rejects.toThrow(
      /skill store full[\s\S]*agent Motifvox[\s\S]*motifvox uninstall --apply/,
    );
  });

  it("checks the agent vault and the org vault without reading secret values", async () => {
    const server = installServer();
    const original = server.transport.callTool.bind(server.transport);
    server.transport.callTool = async (name, args) => {
      if (name === "secret_list" && args.kind === "org") {
        return { secrets: [{ name: "X_BEARER_TOKEN", fingerprint: "hidden-value" }] };
      }
      if (name === "secret_list") return { secrets: [{ name: "OTHER_SECRET", fingerprint: "also-hidden" }] };
      return original(name, args);
    };
    const result = await installMotifvox(server.transport, { apply: false });
    expect(result.text).toMatch(/not in the agent vault/i);
    expect(result.text).toMatch(/org vault/);
    expect(result.text).not.toContain("hidden-value");
    expect(result.text).not.toContain("also-hidden");
  });

  it("treats a missing-skill reply as absent instead of a crash", async () => {
    const server = installServer();
    const original = server.transport.callTool.bind(server.transport);
    server.transport.callTool = async (name, args) => {
      if (name === "memory_skill_get") return { error: `No active skill named '${String(args.name)}'` };
      return original(name, args);
    };
    const result = await installMotifvox(server.transport, { apply: false });
    expect(result.text).toMatch(/Skill motifvox-onboard: create/);
  });
});
