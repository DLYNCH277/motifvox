import { describe, expect, it } from "vitest";

import { gatePost, parseFactLines, pickSlots, tagRuleStatement } from "../src/craft/craft.js";
import { learnFromRejection as learn, retireQuietRules as retire } from "../src/voice/learn.js";
import { compileRulebook } from "../src/voice/compile.js";
import type { VoiceRulebook } from "../src/types.js";
import { sampleAnswers } from "./helpers.js";

const plumberFacts = parseFactLines("A water-heater swap is one visit.\nThe after-hours rate starts at 6 p.m.");
const bakeryFacts = parseFactLines("Loaves come out at 7 a.m.\nA custom cake needs two days.");
const saasFacts = parseFactLines("The handoff log keeps the last 30 days.\nSetup takes one afternoon.");

function book(facts = plumberFacts): VoiceRulebook {
  const compiled = compileRulebook({ brandId: "harbor", answers: sampleAnswers() });
  return { ...compiled, facts, productName: "Harbor" };
}

describe("content craft", () => {
  it("keeps three industries on the same fact and gate rules", () => {
    expect(plumberFacts.map((fact) => fact.text)[0]).toMatch(/water-heater/);
    expect(bakeryFacts.map((fact) => fact.text)[0]).toMatch(/7 a.m/);
    expect(saasFacts.map((fact) => fact.text)[0]).toMatch(/30 days/);
    const bakery = gatePost("Your Saturday cake order needs two days, not one.", { ...book(bakeryFacts), productName: "Oven" });
    expect(bakery.passed).toBe(true);
    const saas = gatePost("We are the only tool that guarantees a seamless handoff.", book(saasFacts));
    expect(saas.passed).toBe(false);
    expect(saas.checks.find((check) => check.name === "fact")?.pass).toBe(false);
  });

  it("fails an off-sheet claim and a banned tell", () => {
    const offSheet = gatePost("Your leak is real, and we arrive in 15 minutes.", book());
    expect(offSheet.passed).toBe(false);
    expect(offSheet.checks.find((check) => check.name === "fact")?.note).toMatch(/15/);
    const tell = gatePost("Your sink can wait until morning if you ensure the valve is shut.", book());
    expect(tell.checks.find((check) => check.name === "banned")?.pass).toBe(false);
    expect(tell.checks.find((check) => check.name === "banned")?.note).toMatch(/ensure/);
  });

  it("rejects a repeated angle and format", () => {
    const first = pickSlots(2, []);
    expect(new Set(first.map((slot) => slot.angle)).size).toBe(2);
    expect(new Set(first.map((slot) => slot.format)).size).toBe(2);
    const again = pickSlots(2, [
      {
        angle: first[0]!.angle,
        format: first[0]!.format,
        job: first[0]!.job,
        hook: first[0]!.hook,
        opening: "your kitchen",
        factIds: [],
        mentionProduct: false,
      },
      {
        angle: first[1]!.angle,
        format: first[1]!.format,
        job: first[1]!.job,
        hook: first[1]!.hook,
        opening: "your invoice",
        factIds: [],
        mentionProduct: false,
      },
    ]);
    expect(again.some((slot) => slot.angle === first[0]!.angle && slot.format === first[0]!.format)).toBe(false);
    expect(again.filter((slot) => slot.angle === "question")).toHaveLength(0);
  });

  it("adds one rule after the same rejection tag three times", () => {
    let rulebook = book();
    rulebook = learn(rulebook, { draftId: "d1", angle: "cost", reason: "Too vague.", tag: "generic" });
    rulebook = learn(rulebook, { draftId: "d2", angle: "cost", reason: "Still vague.", tag: "generic" });
    expect(rulebook.rules.some((rule) => rule.statement.includes(tagRuleStatement("generic")))).toBe(false);
    rulebook = learn(rulebook, { draftId: "d3", angle: "cost", reason: "Vague again.", tag: "generic" });
    expect(rulebook.rejectionCounts?.generic).toBe(3);
    expect(rulebook.rules.some((rule) => rule.statement.includes("could fit any business"))).toBe(true);
  });

  it("retires a learned rule that never fired and keeps an old rulebook usable", () => {
    const older = book();
    older.rules.push({
      id: "rule_quiet",
      kind: "dont",
      statement: "Do not say seamless.",
      provenance: { origin: "rejection", detail: "test", at: older.updatedAt },
      active: true,
      seenCount: 0,
      fireCount: 0,
    });
    const retired = retire(older);
    expect(retired.rules.find((rule) => rule.id === "rule_quiet")?.active).toBe(false);
    expect(retired.rules.some((rule) => rule.provenance.origin === "interview" && rule.active)).toBe(true);
    const legacy = compileRulebook({ brandId: "harbor", answers: sampleAnswers() });
    expect(legacy.facts).toBeUndefined();
    expect(gatePost("Your last invoice sat unpaid until Friday.", legacy).checks.find((check) => check.name === "fact")?.pass).toBe(
      true,
    );
  });
});
