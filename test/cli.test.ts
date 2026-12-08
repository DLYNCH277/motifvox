import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { runCli } from "../src/cli/main.js";

describe("CLI", () => {
  it("onboards from an answers file and shows the rulebook", async () => {
    const dir = mkdtempSync(join(tmpdir(), "motifvox-cli-"));
    const answers = join(dir, "answers.json");
    writeFileSync(answers, JSON.stringify({
      audience: "Operators who run a small support team.",
      offer: "Draft this week's posts from a voice rulebook.",
      sound: "Short and calm.",
      never: "unlock, synergy",
      on_voice: "Keep the rulebook next to the draft.",
      off_voice: "Unlock your potential!\nIt shouts.",
      habits: "No emoji. No exclamation marks.",
      claims: "Do not promise revenue.",
    }));
    const stdout: string[] = [];
    const stderr: string[] = [];
    const env = {
      MOTIFVOX_MEMORY: "local",
      MOTIFVOX_DATA_DIR: dir,
      MOTIFVOX_BRAND_ID: "harbor",
    };
    const io = {
      env,
      stdout: (chunk: string) => stdout.push(chunk),
      stderr: (chunk: string) => stderr.push(chunk),
    };
    const onboarded = await runCli(["onboard", "--answers", answers, "--samples", new URL("../examples/sample-posts.txt", import.meta.url).pathname], io);
    expect(onboarded).toBe(0);
    expect(stderr.join("")).toBe("");
    expect(stdout.join("")).toContain("Rulebook v1");

    stdout.length = 0;
    const shown = await runCli(["rulebook", "show", "--json"], io);
    expect(shown).toBe(0);
    const parsed = JSON.parse(stdout.join("")) as { version: number; bannedWords: string[] };
    expect(parsed.version).toBe(1);
    expect(parsed.bannedWords.map((word) => word.toLowerCase())).toContain("unlock");
  });

  it("reports which secrets are set without printing them", async () => {
    const stdout: string[] = [];
    const code = await runCli(["doctor"], {
      env: {
        MOTIFVOX_MEMORY: "local",
        LLM_API_KEY: "sk-test-secret-value",
        X_BEARER_TOKEN: "x-secret-token",
        TEAMSHARED_MCP_URL: "https://mcp.example.test/mcp",
        TEAMSHARED_API_KEY: "ts-secret",
      },
      stdout: (chunk) => stdout.push(chunk),
      stderr: () => undefined,
    });
    const text = stdout.join("");
    expect(code).toBe(0);
    expect(text).toContain("LLM_API_KEY: set");
    expect(text).toContain("X_BEARER_TOKEN: set");
    expect(text).toContain("TEAMSHARED_MCP_URL: set");
    expect(text).toContain("TEAMSHARED_API_KEY: set");
    expect(text).not.toContain("sk-test-secret-value");
    expect(text).not.toContain("x-secret-token");
    expect(text).not.toContain("ts-secret");
    expect(text).not.toContain("mcp.example.test");
    expect(text).toContain("Phase 1 does not post.");
  });
});
