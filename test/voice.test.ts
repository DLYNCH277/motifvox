import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { LocalSqliteMemory } from "../src/memory/local-sqlite.js";
import { compileRulebook } from "../src/voice/compile.js";
import { learnFromEdit, learnFromRejection } from "../src/voice/learn.js";
import { lintText } from "../src/voice/linter.js";
import { fetchWebsiteText, onboard } from "../src/voice/onboard.js";
import { INTERVIEW_QUESTIONS } from "../src/voice/questions.js";
import { sampleAnswers } from "./helpers.js";

const clean =
  "Your last three posts drifted. The rulebook sits next to the draft, so the voice holds.";

describe("interview and rulebook", () => {
  it("asks ten questions and compiles a versioned, falsifiable rulebook", () => {
    expect(INTERVIEW_QUESTIONS).toHaveLength(10);
    expect(INTERVIEW_QUESTIONS.filter((question) => question.required)).toHaveLength(8);

    const rulebook = compileRulebook({
      brandId: "harbor",
      websiteUrl: "https://example.com",
      xHandle: "@Harbor",
      samplePosts: ["We kept the last edit."],
      websiteText: "Harbor sells calm tools for operators. The product remembers what you already said.",
      answers: sampleAnswers(),
    });

    expect(rulebook.version).toBe(1);
    expect(rulebook.previousVersion).toBeNull();
    expect(rulebook.id).toBe("rb_harbor_v1");
    expect(rulebook.xHandle).toBe("Harbor");
    expect(rulebook.audience).toContain("support team");
    expect(rulebook.offer).toContain("voice rulebook");
    expect(rulebook.rules.some((rule) => rule.kind === "do")).toBe(true);
    expect(rulebook.rules.some((rule) => rule.kind === "dont")).toBe(true);
    expect(rulebook.bannedWords.map((word) => word.toLowerCase())).toEqual(
      expect.arrayContaining(["unlock", "synergy", "game-changer"]),
    );
    expect(rulebook.bannedPhrases.map((phrase) => phrase.toLowerCase())).toContain("we guarantee signups");
    expect(rulebook.examples).toHaveLength(1);
    expect(rulebook.examples[0]?.onVoice).toContain("rulebook");
    expect(rulebook.examples[0]?.offVoice.toLowerCase()).toContain("unlock");
    expect(rulebook.rules.some((rule) => rule.check?.type === "emoji" && rule.check.allow === false)).toBe(true);
    expect(rulebook.rules.some((rule) => rule.check?.type === "max_chars" && rule.check.limit === 220)).toBe(true);
    expect(rulebook.rules.every((rule) => rule.statement.length > 0 && rule.provenance.origin)).toBe(true);
    expect(rulebook.notes).toContain("Harbor sells calm tools");
  });

  it("rejects an unfinished interview and a bad handle", () => {
    expect(() =>
      compileRulebook({ brandId: "harbor", answers: sampleAnswers().slice(0, 2) }),
    ).toThrow(/missing answers/i);
    expect(() =>
      compileRulebook({
        brandId: "harbor",
        xHandle: "not a handle",
        answers: sampleAnswers(),
      }),
    ).toThrow(/handle/i);
  });
});

describe("linter", () => {
  const rulebook = compileRulebook({ brandId: "harbor", answers: sampleAnswers() });

  it("passes a short on-voice post and flags banned words, emoji, and length", () => {
    const good = lintText(clean, rulebook);
    expect(good.passed).toBe(true);
    expect(good.score).toBe(100);

    const banned = lintText("Unlock a calmer workflow for the team this week.", rulebook);
    expect(banned.passed).toBe(false);
    expect(banned.score).toBeLessThan(100);
    expect(banned.violations.some((violation) => violation.code === "banned_word")).toBe(true);

    const shout = lintText("The rulebook sits next to the draft!", rulebook);
    expect(shout.violations.some((violation) => violation.code === "regex")).toBe(true);

    const emoji = lintText("The rulebook sits next to the draft 😀", rulebook);
    expect(emoji.violations.some((violation) => violation.code === "emoji")).toBe(true);

    const long = lintText(`${"word ".repeat(50)}rulebook`, rulebook);
    expect(long.violations.some((violation) => violation.code === "max_chars" || violation.code === "platform_length")).toBe(true);

    const copied = lintText(rulebook.examples[0]?.offVoice ?? "", rulebook);
    expect(copied.violations.some((violation) => violation.code === "off_voice_example" || violation.code === "banned_word")).toBe(true);
  });
});

describe("learning from edits and rejections", () => {
  it("records a new rulebook version and where the rule came from", () => {
    const original = compileRulebook({ brandId: "harbor", answers: sampleAnswers() });
    const edited = learnFromEdit(
      original,
      {
        draftId: "dft_1",
        angle: "voice drift",
        before: ["Unlock your potential with a quick win today."],
        after: ["The draft stays next to the rulebook."],
      },
      new Date("2026-12-08T00:00:00.000Z"),
    );

    expect(edited).not.toBe(original);
    expect(original.version).toBe(1);
    expect(edited.version).toBe(2);
    expect(edited.previousVersion).toBe(1);
    expect(edited.rules.some((rule) => rule.provenance.origin === "edit" && rule.provenance.draftId === "dft_1")).toBe(true);
    expect(
      edited.bannedPhrases.some((phrase) => phrase.includes("unlock your potential")) ||
        edited.rules.some((rule) => rule.provenance.origin === "edit" && rule.statement.includes("prefer wording")),
    ).toBe(true);

    const unchanged = learnFromEdit(edited, {
      draftId: "dft_1",
      angle: "voice drift",
      before: ["Same text"],
      after: ["Same text"],
    });
    expect(unchanged).toBe(edited);

    const rejected = learnFromRejection(edited, {
      draftId: "dft_2",
      angle: "voice drift",
      reason: "Too salesy. Don't say \"magic bullet\".",
    });
    expect(rejected.version).toBe(3);
    expect(rejected.bannedPhrases.map((phrase) => phrase.toLowerCase())).toContain("magic bullet");
    expect(rejected.rules.some((rule) => rule.provenance.origin === "rejection")).toBe(true);

    const again = learnFromRejection(rejected, {
      draftId: "dft_3",
      angle: "voice drift",
      reason: "Too salesy. Don't say \"magic bullet\".",
    });
    const bulletRules = again.rules.filter((rule) => rule.statement.toLowerCase().includes("magic bullet"));
    expect(bulletRules.some((rule) => rule.seenCount >= 2)).toBe(true);
    expect(again.rules.filter((rule) => rule.statement === bulletRules[0]?.statement)).toHaveLength(1);
  });

  it("requires a rejection reason", () => {
    const original = compileRulebook({ brandId: "harbor", answers: sampleAnswers() });
    expect(() => learnFromRejection(original, { draftId: "dft_1", angle: "x", reason: "  " })).toThrow(/reason/i);
  });
});

describe("onboarding", () => {
  it("stores the rulebook through the local adapter and keeps a JSON snapshot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "motifvox-"));
    const memory = new LocalSqliteMemory({
      filename: join(dir, "motifvox.sqlite"),
      snapshotDir: dir,
    });
    try {
      const rulebook = await onboard({
        input: { brandId: "harbor", websiteUrl: "https://example.com/about" },
        answers: sampleAnswers(),
        memory,
        fetchImpl: async () =>
          new Response("<html><body><h1>Harbor</h1><p>Calm tools for operators.</p></body></html>", {
            status: 200,
          }),
      });
      expect(rulebook.notes).toContain("Calm tools for operators");
      const loaded = await memory.getRulebook("harbor");
      expect(loaded?.version).toBe(1);
      const versions = await memory.listRulebooks("harbor");
      expect(versions.map((item) => item.version)).toEqual([1]);
      expect(existsSync(join(dir, "brands", "harbor", "rulebook-v1.json"))).toBe(true);
      const remembered = await memory.recall({ brandId: "harbor", query: "audience" });
      expect(remembered.length).toBeGreaterThan(0);
    } finally {
      memory.close();
    }
  });

  it("continues when the website fetch fails", async () => {
    const memory = new LocalSqliteMemory({ filename: ":memory:" });
    try {
      const rulebook = await onboard({
        input: { brandId: "harbor", websiteUrl: "https://example.com/missing" },
        answers: sampleAnswers(),
        memory,
        fetchImpl: async () => new Response("nope", { status: 404 }),
      });
      expect(rulebook.websiteUrl).toBe("https://example.com/missing");
      expect(rulebook.notes).toMatch(/fetch skipped/i);
    } finally {
      memory.close();
    }
  });

  it("strips HTML when fetching a site", async () => {
    const text = await fetchWebsiteText("https://example.com", async () => new Response("<p>Hello <b>there</b></p>", { status: 200 }));
    expect(text).toBe("Hello there");
  });
});
