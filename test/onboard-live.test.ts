import { describe, expect, it } from "vitest";

import { buildDraftMessages } from "../src/draft/generate.js";
import { loadConfig } from "../src/config.js";
import { htmlToText } from "../src/text.js";
import { compileRulebook } from "../src/voice/compile.js";
import { onboard } from "../src/voice/onboard.js";
import { fakeTeamShared } from "./fake-memory.js";
import { sampleAnswers } from "./helpers.js";

describe("live onboard failures", () => {
  it("rejects k above 50 and warns when a recall returns exactly 50", async () => {
    const fake = fakeTeamShared();
    try {
      await expect(fake.transport.callTool("memory_recall", { query: "", k: 51, filters: {} })).rejects.toThrow(
        /less than or equal to 50/,
      );
      const warnings: string[] = [];
      const original = console.warn;
      console.warn = (message?: unknown) => {
        warnings.push(String(message));
      };
      try {
        for (let index = 1; index <= 50; index += 1) {
          fake.plant({
            subject: `motifvox:note:harbor:${index}`,
            content: `note ${index} with enough text to stay recognizable after a short cap`,
            tags: ["motifvox", "brand:harbor", "note"],
          });
        }
        await fake.memory.recall({ brandId: "harbor", query: "note" });
      } finally {
        console.warn = original;
      }
      expect(warnings.some((warning) => /50 records/.test(warning))).toBe(true);
    } finally {
      fake.memory.close();
    }
  });

  it("keeps version 1 when :latest is only a pointer, and does not reuse a merged version", async () => {
    const fake = fakeTeamShared();
    try {
      const first = compileRulebook({ brandId: "harbor", answers: sampleAnswers() });
      await fake.memory.saveRulebook(first);
      const versionRow = fake.rows.find((row) => row.subject.endsWith(":v1"));
      const latestRow = fake.rows.find((row) => row.subject.endsWith(":latest"));
      expect(versionRow?.status).toBe("active");
      expect(latestRow?.content).toContain("latestVersion");
      expect(latestRow?.content).not.toBe(versionRow?.content);
      expect((await fake.memory.getRulebook("harbor"))?.version).toBe(1);

      fake.plant({
        subject: "motifvox:rulebook:harbor:v2",
        content: `subject: motifvox:rulebook:harbor:v2\nkind: preference\n${JSON.stringify({ ...first, version: 2 })}`,
        tags: ["motifvox", "brand:harbor", "rulebook"],
        status: "merged",
        supersededBy: "mem_missing",
      });
      expect(await fake.memory.storedRulebookVersions("harbor")).toEqual(expect.arrayContaining([1, 2]));
      const second = await onboard({
        input: { brandId: "harbor" },
        answers: sampleAnswers(),
        memory: fake.memory,
        fetchSite: false,
      });
      expect(second.version).toBe(3);
    } finally {
      fake.memory.close();
    }
  });

  it("merges identical content across subjects and follows the replacement", async () => {
    const fake = fakeTeamShared();
    try {
      await fake.memory.remember({
        brandId: "harbor",
        subject: "motifvox:note:harbor:a",
        tags: ["motifvox", "brand:harbor", "note"],
        content: "same body",
      });
      await fake.memory.remember({
        brandId: "harbor",
        subject: "motifvox:note:harbor:b",
        tags: ["motifvox", "brand:harbor", "note"],
        content: "same body",
      });
      const older = fake.rows.find((row) => row.subject === "motifvox:note:harbor:a");
      const newer = fake.rows.find((row) => row.subject === "motifvox:note:harbor:b");
      expect(older?.status).toBe("merged");
      expect(older?.supersededBy).toBe(newer?.id);
      const hits = await fake.memory.recall({ brandId: "harbor", query: "same body" });
      expect(hits.map((hit) => hit.subject)).toEqual(["motifvox:note:harbor:b"]);
    } finally {
      fake.memory.close();
    }
  });

  it("treats 'No active skill named' as a missing skill", async () => {
    const fake = fakeTeamShared();
    try {
      await expect(
        fake.memory.prepare({ brandId: "harbor", purpose: "onboard", prompt: "Onboard harbor" }),
      ).resolves.toMatchObject({ rulebook: null });
    } finally {
      fake.memory.close();
    }
  });

  it("does not write brand records when the agent does not own the session", async () => {
    const fake = fakeTeamShared({ team: { agent: "motifvox" } });
    try {
      await expect(fake.memory.saveRulebook(compileRulebook({ brandId: "harbor", answers: sampleAnswers() }))).rejects.toThrow(
        /permission_denied[\s\S]*before any brand record|before any brand record[\s\S]*permission_denied/,
      );
      expect(fake.calls.some((call) => call.name === "memory_remember")).toBe(false);
    } finally {
      fake.memory.close();
    }
  });

  it("omits the agent unless MOTIFVOX_AGENT is set", () => {
    expect(loadConfig({}).agent).toBeUndefined();
    expect(loadConfig({ MOTIFVOX_AGENT: "Motifvox" }).agent).toBe("Motifvox");
  });

  it("does not put context_prepare org notes into the draft prompt", async () => {
    const fake = fakeTeamShared();
    try {
      const rulebook = compileRulebook({ brandId: "harbor", answers: sampleAnswers() });
      await fake.memory.saveRulebook(rulebook);
      const prepared = await fake.memory.prepare({ brandId: "harbor", purpose: "draft", prompt: "voice drift" });
      expect(prepared.additionalContext).not.toContain("ORG SOUL");
      const prompt = buildDraftMessages(rulebook, prepared, "voice drift", 3)
        .map((message) => message.content)
        .join("\n");
      expect(prompt).not.toContain("ORG SOUL");
      expect(prompt).not.toContain("unrelated private notes");
      expect(prompt).toContain("single posts");
      expect(prompt).not.toContain("at least one thread");
      const threaded = buildDraftMessages(rulebook, prepared, "voice drift", 3, true)
        .map((message) => message.content)
        .join("\n");
      expect(threaded).toContain("at least one thread");
    } finally {
      fake.memory.close();
    }
  });

  it("decodes numeric HTML entities in fetched page text", () => {
    expect(htmlToText("<p>Harbor&#8217;s tools</p>")).toBe("Harbor\u2019s tools");
  });
});
