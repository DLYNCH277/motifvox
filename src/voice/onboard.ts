import { assertBrandId, MotifvoxError } from "../errors.js";
import { htmlToText, truncate } from "../text.js";
import type { InterviewAnswer, MemoryAdapter, OnboardingInput, VoiceRulebook } from "../types.js";
import { compileRulebook } from "./compile.js";

export async function fetchWebsiteText(
  url: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new MotifvoxError("invalid_url", `Website URL is not valid: ${url}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new MotifvoxError("invalid_url", "Website URL must be http or https.");
  }
  const response = await fetchImpl(parsed, {
    method: "GET",
    headers: {
      accept: "text/html, text/plain;q=0.9",
      "user-agent": "Motifvox/0.1 (+https://github.com/DLYNCH277/motifvox)",
    },
    redirect: "follow",
  });
  if (!response.ok) {
    throw new MotifvoxError("website_fetch_failed", `Website fetch failed (${response.status}).`);
  }
  const body = await response.text();
  return htmlToText(body).slice(0, 8000);
}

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

  const rulebook = compileRulebook(
    {
      ...options.input,
      ...(websiteText ? { websiteText } : {}),
      ...(prior ? { priorMemory: prior } : {}),
      answers: options.answers,
    },
    now(),
  );

  await options.memory.saveRulebook(rulebook);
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
