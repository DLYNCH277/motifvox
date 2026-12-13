import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { runCli } from "../src/cli/main.js";
import { fakeTeamShared } from "./fake-memory.js";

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
    const fake = fakeTeamShared();
    const env = {
      TEAMSHARED_MCP_URL: "https://mcp.example.test/mcp",
      TEAMSHARED_API_KEY: "ts-test-secret",
      MOTIFVOX_BRAND_ID: "harbor",
    };
    const io = {
      env,
      transport: fake.transport,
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

  it("refuses to onboard when TeamShared is not configured", async () => {
    const fake = fakeTeamShared();
    const stderr: string[] = [];
    const code = await runCli(["onboard", "--brand", "harbor", "--answers", "/tmp/does-not-matter.json"], {
      env: {},
      transport: fake.transport,
      stdout: () => undefined,
      stderr: (chunk) => stderr.push(chunk),
    });
    expect(code).toBe(1);
    expect(stderr.join("")).toMatch(/TeamShared is required/);
    expect(stderr.join("")).toMatch(/Nothing was written/);
    expect(fake.calls).toEqual([]);
  });

  it("stops before writing when TeamShared cannot be reached", async () => {
    const fake = fakeTeamShared({ failConnect: true });
    const stderr: string[] = [];
    const code = await runCli(["rulebook", "show", "--brand", "harbor"], {
      env: {
        TEAMSHARED_MCP_URL: "https://mcp.example.test/mcp",
        TEAMSHARED_API_KEY: "ts-test-secret",
      },
      transport: fake.transport,
      stdout: () => undefined,
      stderr: (chunk) => stderr.push(chunk),
    });
    expect(code).toBe(1);
    expect(stderr.join("")).toMatch(/can't be reached/);
    expect(stderr.join("")).toMatch(/Nothing was written/);
    expect(fake.calls).toEqual([]);
  });

  it("reports which secrets are set without printing them", async () => {
    const stdout: string[] = [];
    const code = await runCli(["doctor"], {
      env: {
        LLM_API_KEY: "sk-test-secret-value",
        X_BEARER_TOKEN: "x-secret-token",
        TEAMSHARED_MCP_URL: "https://mcp.example.test/mcp",
        TEAMSHARED_API_KEY: "ts-secret",
      },
      transport: fakeTeamShared().transport,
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
