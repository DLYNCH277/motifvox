import { assertBrandId, MotifvoxError } from "../errors.js";
import { truncate } from "../text.js";
import type { InterviewAnswer, MemoryAdapter, OnboardingInput, VoiceRulebook } from "../types.js";
import { compileRulebook } from "./compile.js";
import { fetchWebsiteText } from "./fetch-site.js";

export { fetchWebsiteText };

export async function onboard(options: {
  input: OnboardingInput;
  answers: InterviewAnswer[];
  memory: MemoryAdapter;
  now?: () => Date;
  /** When false, a website URL is stored but not fetched. Default true. */
  fetchSite?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<VoiceRulebook> {
  const now = options.now ?? (() => new Date());
  assertBrandId(options.input.brandId);
  const prepared = await options.memory.prepare({
    brandId: options.input.brandId,
    purpose: "onboard",
    prompt: `Onboard ${options.input.brandId}`,
  });

  let websiteText = options.input.websiteText;
  const fetchNotes: string[] = [];
  if (!websiteText && options.input.websiteUrl && options.fetchSite !== false) {
    try {
      websiteText = await fetchWebsiteText(options.input.websiteUrl, options.fetchImpl ?? fetch);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      fetchNotes.push(`Website fetch skipped: ${message}`);
    }
  }

  const prior = [options.input.priorMemory, prepared.additionalContext, fetchNotes.join("\n")]
    .filter((part) => part && part.trim())
    .join("\n\n");

  const compiled = compileRulebook(
    {
      ...options.input,
      ...(websiteText ? { websiteText } : {}),
      ...(prior ? { priorMemory: prior } : {}),
      answers: options.answers,
    },
    now(),
  );
  const rulebook = await saveOnboardingRulebook(options.memory, compiled);
  const summary = voiceSummary(rulebook);
  await options.memory.remember({
    brandId: rulebook.brandId,
    kind: "preference",
    subject: `motifvox voice ${rulebook.brandId}`,
    tags: ["motifvox", "voice", `brand:${rulebook.brandId}`],
    content: summary,
  });
  await options.memory.commit({
    brandId: rulebook.brandId,
    sessionId: prepared.sessionId,
    summary: `Onboarded ${rulebook.brandId}. Voice rulebook v${rulebook.version}. Audience: ${truncate(rulebook.audience, 160)}`,
    facts: [
      {
        kind: "event",
        subject: `motifvox onboard ${rulebook.brandId}`,
        tags: ["motifvox", "onboard", `brand:${rulebook.brandId}`],
        content: `Created voice rulebook v${rulebook.version} with ${rulebook.rules.length} rules.`,
      },
    ],
  });
  return rulebook;
}

async function saveOnboardingRulebook(
  memory: MemoryAdapter,
  compiled: VoiceRulebook,
): Promise<VoiceRulebook> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const known = await memory.storedRulebookVersions(compiled.brandId);
    const current = await memory.getRulebook(compiled.brandId);
    const highest = known.reduce((max, version) => Math.max(max, version), current?.version ?? 0);
    const version = highest + 1;
    const rulebook: VoiceRulebook = {
      ...compiled,
      version,
      previousVersion: current?.version ?? null,
      id: `rb_${compiled.brandId}_v${version}`,
      createdAt: current?.createdAt ?? compiled.createdAt,
    };
    try {
      await memory.saveRulebook(rulebook);
      return rulebook;
    } catch (error) {
      if (!(error instanceof MotifvoxError) || error.code !== "version_conflict" || attempt === 2) {
        throw error;
      }
    }
  }
  throw new MotifvoxError("version_conflict", "Could not save the onboarding rulebook.");
}

export function voiceSummary(rulebook: VoiceRulebook): string {
  const dos = rulebook.rules.filter((rule) => rule.active && rule.kind === "do").map((rule) => rule.statement);
  const donts = rulebook.rules.filter((rule) => rule.active && rule.kind === "dont").map((rule) => rule.statement);
  const banned = [...rulebook.bannedWords, ...rulebook.bannedPhrases];
  return [
    `Motifvox voice for ${rulebook.brandId} version ${rulebook.version}.`,
    `Audience: ${rulebook.audience}`,
    `Offer: ${rulebook.offer}`,
    `Banned: ${banned.join(", ") || "none"}`,
    `Do: ${dos.join(" | ")}`,
    `Don't: ${donts.join(" | ")}`,
  ].join("\n");
}
