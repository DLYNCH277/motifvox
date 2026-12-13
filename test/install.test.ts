import { describe, expect, it } from "vitest";

import { runCli } from "../src/cli/main.js";
import { draftWorkArgs, SKILLS, TOOL_PATTERNS, assertSafeToolPatterns } from "../src/install/catalog.js";
import { installMotifvox, uninstallMotifvox } from "../src/install/install.js";
import type { McpTransport } from "../src/memory/mcp.js";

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
    expect(spec).not.toContain("github_");
    expect(spec).not.toContain("mailbox_send");
    expect(spec).not.toContain("memory_forget");
  });

  it("applies once and skips unchanged skills on the next run", async () => {
    const server = installServer();
    await installMotifvox(server.transport, { apply: true, routine: true, cron: "0 9 * * 1" });
    const writes = server.calls.filter((call) => call.name === "memory_skill_set");
    expect(writes).toHaveLength(SKILLS.length);
    expect(server.calls.some((call) => call.name === "agent_import" && call.args.apply === true)).toBe(true);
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
    expect(TOOL_PATTERNS.some((pattern) => pattern.includes("forget") || pattern.startsWith("github_"))).toBe(false);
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
});
