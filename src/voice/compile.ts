import { stableId } from "../ids.js";
import {
  containsEmoji,
  containsHashtag,
  containsLink,
  containsTerm,
  isNone,
  normalizeSpace,
  quotedPhrases,
  splitList,
  truncate,
} from "../text.js";
import type {
  InterviewAnswer,
  OnboardingInput,
  RuleCheck,
  RuleProvenance,
  VoiceExamplePair,
  VoiceRule,
  VoiceRulebook,
} from "../types.js";
import { INTERVIEW_QUESTIONS, questionById } from "./questions.js";
import { MotifvoxError } from "../errors.js";
import { stripUrlUserinfo } from "./fetch-site.js";
import { parseFactLines } from "../craft/craft.js";

const HYPE_WORDS = [
  "unlock",
  "synergy",
  "elevate",
  "revolutionize",
  "thrilled",
  "game-changer",
  "gamechanger",
  "unleash",
  "supercharge",
  "next-gen",
  "cutting-edge",
  "delve",
] as const;

export interface CompileInput extends OnboardingInput {
  answers: InterviewAnswer[];
}

export function answersFromMap(
  values: Record<string, string>,
): InterviewAnswer[] {
  return INTERVIEW_QUESTIONS.flatMap((question) => {
    const raw = values[question.id];
    if (raw === undefined) return [];
    return [{ questionId: question.id, prompt: question.prompt, answer: raw }];
  });
}

export function compileRulebook(input: CompileInput, now = new Date()): VoiceRulebook {
  const answers = normalizeAnswers(input.answers);
  requireAnswers(answers);

  const at = now.toISOString();
  const answer = (id: string) => answers.find((item) => item.questionId === id)?.answer ?? "";
  const provenance = (detail: string, origin: RuleProvenance["origin"] = "interview"): RuleProvenance => ({
    origin,
    detail,
    at,
  });

  const rules: VoiceRule[] = [];
  const bannedWords: string[] = [];
  const bannedPhrases: string[] = [];

  const audience = normalizeSpace(answer("audience"));
  const offer = normalizeSpace(answer("offer"));
  const sound = normalizeSpace(answer("sound"));

  addRule(rules, {
    kind: "do",
    statement: `Address this audience: ${audience}`,
    provenance: provenance("Interview answer: audience"),
  });
  addRule(rules, {
    kind: "do",
    statement: `Point toward this offer when a post asks the reader to act: ${offer}`,
    provenance: provenance("Interview answer: offer"),
  });
  addRule(rules, {
    kind: "do",
    statement: `A post matches this voice: ${sound}`,
    provenance: provenance("Interview answer: sound"),
  });

  if (!isNone(answer("never"))) {
    for (const term of splitList(answer("never"))) {
      banTerm(rules, bannedWords, bannedPhrases, term, provenance(`Interview ban: ${term}`));
    }
  }

  const onVoice = { example: normalizeSpace(answer("on_voice")) };
  const offVoice = splitExample(answer("off_voice"));
  const examples: VoiceExamplePair[] = [
    {
      id: stableId("ex", [input.brandId, onVoice.example, offVoice.example]),
      onVoice: onVoice.example,
      offVoice: offVoice.example,
      ...(offVoice.why ? { note: offVoice.why } : {}),
      provenance: provenance("Interview on-voice and off-voice examples"),
    },
  ];

  if (offVoice.why) {
    addRule(rules, {
      kind: "dont",
      statement: `Do not repeat the off-voice failure: ${offVoice.why}`,
      provenance: provenance("Why the off-voice example fails"),
    });
  }

  learnFromExampleContrast(
    rules,
    bannedWords,
    bannedPhrases,
    onVoice.example,
    offVoice.example,
    provenance("Off-voice example uses a pattern the on-voice example does not"),
  );

  applyHabits(rules, answer("habits"), provenance("Interview answer: habits"));

  if (!isNone(answer("claims"))) {
    for (const claim of claimClauses(answer("claims"))) {
      const statement = /^(do not|don't|dont|never)\b/i.test(claim)
        ? claim.replace(/[.]+$/g, "")
        : `Do not claim or discuss: ${claim.replace(/[.]+$/g, "")}`;
      addRule(rules, {
        kind: "dont",
        statement,
        provenance: provenance("Interview answer: claims"),
      });
      for (const phrase of quotedPhrases(claim)) {
        banTerm(rules, bannedWords, bannedPhrases, phrase, provenance(`Quoted claim ban: ${phrase}`));
      }
    }
  }

  if (answer("proof").trim() && !isNone(answer("proof"))) {
    addRule(rules, {
      kind: "do",
      statement: `When it is true, include this proof: ${normalizeSpace(answer("proof"))}`,
      provenance: provenance("Interview answer: proof"),
    });
  }

  applyFormality(rules, answer("formality"), provenance("Interview answer: formality"));

  const samplePosts = (input.samplePosts ?? []).map((post) => normalizeSpace(post)).filter(Boolean).slice(0, 20);
  if (samplePosts.length > 0) {
    addRule(rules, {
      kind: "do",
      statement: "Use concrete wording in the vein of the supplied sample posts.",
      provenance: provenance(`${samplePosts.length} sample post(s) supplied`, "sample"),
    });
  }

  const notes: string[] = [];
  if (input.websiteText) {
    notes.push(
      `Untrusted website text, not a voice rule:\n${truncate(input.websiteText, 1500)}`,
    );
  }
  if (input.priorMemory) {
    notes.push(`Prior memory:\n${truncate(input.priorMemory, 2000)}`);
  }
  if (samplePosts.length > 0) {
    notes.push(`Sample posts on file: ${samplePosts.length}.`);
  }

  const xHandle = normalizeHandle(input.xHandle);
  const websiteUrl = input.websiteUrl ? stripUrlUserinfo(input.websiteUrl) : undefined;

  return {
    id: `rb_${input.brandId}_v1`,
    brandId: input.brandId,
    version: 1,
    previousVersion: null,
    createdAt: at,
    updatedAt: at,
    ...(websiteUrl ? { websiteUrl } : {}),
    ...(xHandle ? { xHandle } : {}),
    samplePosts,
    interview: answers,
    audience,
    offer,
    rules,
    bannedWords: uniqueTerms(bannedWords),
    bannedPhrases: uniqueTerms(bannedPhrases),
    examples,
    notes: notes.join("\n\n"),
    ...(parseFactLines(answer("facts")).length > 0 ? { facts: parseFactLines(answer("facts")) } : {}),
    ...(answer("replaces").trim() || answer("why_now").trim()
      ? {
          positioning: {
            for: audience,
            replaces: normalizeSpace(answer("replaces")),
            whyNow: normalizeSpace(answer("why_now")),
          },
        }
      : {}),
  };
}

export function normalizeAnswers(answers: InterviewAnswer[]): InterviewAnswer[] {
  return answers.map((item) => {
    const question = questionById(item.questionId);
    return {
      questionId: item.questionId,
      prompt: item.prompt || question?.prompt || item.questionId,
      answer: item.answer.trim(),
    };
  });
}

function requireAnswers(answers: InterviewAnswer[]): void {
  const missing = INTERVIEW_QUESTIONS.filter((question) => {
    if (!question.required) return false;
    const found = answers.find((item) => item.questionId === question.id);
    return !found || found.answer.length === 0;
  }).map((question) => question.id);
  if (missing.length > 0) {
    throw new MotifvoxError(
      "incomplete_interview",
      `Interview is missing answers: ${missing.join(", ")}.`,
    );
  }
}

function addRule(
  rules: VoiceRule[],
  input: {
    kind: VoiceRule["kind"];
    statement: string;
    provenance: RuleProvenance;
    check?: RuleCheck;
  },
): void {
  const statement = normalizeSpace(input.statement);
  if (!statement) return;
  const existing = rules.find(
    (rule) => rule.kind === input.kind && rule.statement.toLowerCase() === statement.toLowerCase(),
  );
  if (existing) {
    existing.seenCount += 1;
    existing.provenance = input.provenance;
    if (input.check) existing.check = input.check;
    return;
  }
  rules.push({
    id: stableId("rule", [input.kind, statement.toLowerCase()]),
    kind: input.kind,
    statement,
    ...(input.check ? { check: input.check } : {}),
    provenance: input.provenance,
    active: true,
    seenCount: 1,
  });
}

function banTerm(
  rules: VoiceRule[],
  bannedWords: string[],
  bannedPhrases: string[],
  term: string,
  provenance: RuleProvenance,
): void {
  const clean = normalizeSpace(term);
  if (!clean || isNone(clean)) return;
  const bucket = /\s/.test(clean) ? bannedPhrases : bannedWords;
  if (!bucket.some((item) => item.toLowerCase() === clean.toLowerCase())) {
    bucket.push(clean);
  }
  addRule(rules, {
    kind: "dont",
    statement: `Do not use ${/\s/.test(clean) ? "the phrase" : "the word"} "${clean}".`,
    provenance,
    check: { type: "banned_term", term: clean },
  });
}

function learnFromExampleContrast(
  rules: VoiceRule[],
  bannedWords: string[],
  bannedPhrases: string[],
  onVoice: string,
  offVoice: string,
  provenance: RuleProvenance,
): void {
  if (containsEmoji(offVoice) && !containsEmoji(onVoice)) {
    addRule(rules, {
      kind: "dont",
      statement: "Do not use emoji. The off-voice example uses them and the on-voice example does not.",
      provenance,
      check: { type: "emoji", allow: false },
    });
  }
  if (containsHashtag(offVoice) && !containsHashtag(onVoice)) {
    addRule(rules, {
      kind: "dont",
      statement: "Do not use hashtags. The off-voice example uses them and the on-voice example does not.",
      provenance,
      check: { type: "hashtag", allow: false },
    });
  }
  if (containsLink(offVoice) && !containsLink(onVoice)) {
    addRule(rules, {
      kind: "dont",
      statement: "Do not include links. The off-voice example has one and the on-voice example does not.",
      provenance,
      check: { type: "link", allow: false },
    });
  }
  if (offVoice.includes("!") && !onVoice.includes("!")) {
    addRule(rules, {
      kind: "dont",
      statement: "Do not use exclamation marks.",
      provenance,
      check: { type: "regex", source: "!", flags: "" },
    });
  }
  for (const word of HYPE_WORDS) {
    if (containsTerm(offVoice, word) && !containsTerm(onVoice, word)) {
      banTerm(rules, bannedWords, bannedPhrases, word, provenance);
    }
  }
}

function applyHabits(rules: VoiceRule[], habits: string, provenance: RuleProvenance): void {
  if (!habits || isNone(habits)) return;
  if (rejects(habits, "emoji")) {
    addRule(rules, {
      kind: "dont",
      statement: "Do not use emoji.",
      provenance,
      check: { type: "emoji", allow: false },
    });
  }
  if (rejects(habits, "hashtags?") || rejects(habits, "hash tags?")) {
    addRule(rules, {
      kind: "dont",
      statement: "Do not use hashtags.",
      provenance,
      check: { type: "hashtag", allow: false },
    });
  }
  if (rejects(habits, "links?") || rejects(habits, "urls?")) {
    addRule(rules, {
      kind: "dont",
      statement: "Do not include links.",
      provenance,
      check: { type: "link", allow: false },
    });
  }
  if (rejects(habits, "exclamation marks?") || rejects(habits, "exclamation points?") || /\bno !\b/i.test(habits)) {
    addRule(rules, {
      kind: "dont",
      statement: "Do not use exclamation marks.",
      provenance,
      check: { type: "regex", source: "!", flags: "" },
    });
  }
}

function rejects(text: string, feature: string): boolean {
  const pattern = new RegExp(
    `\\b(no|not|never|don't|dont|avoid|out|without)\\b(?:\\s+\\w+){0,4}\\s+${feature}\\b|\\b${feature}\\b(?:\\s+\\w+){0,4}\\s+\\b(no|not|never|out|banned|avoid)\\b`,
    "i",
  );
  return pattern.test(text);
}

function claimClauses(text: string): string[] {
  return text
    .split(/[\n•]+|(?<=\.)\s+/)
    .map((part) => normalizeSpace(part))
    .filter((part) => part.length > 0 && !isNone(part));
}

function applyFormality(rules: VoiceRule[], formality: string, provenance: RuleProvenance): void {
  if (!formality || isNone(formality)) return;
  const length = formality.match(/under\s+(\d{2,4})\s+characters/i);
  if (length?.[1]) {
    const limit = Number(length[1]);
    addRule(rules, {
      kind: "dont",
      statement: `Keep each post under ${limit} characters.`,
      provenance,
      check: { type: "max_chars", limit },
    });
  }
  if (/\bshort sentences\b/i.test(formality)) {
    addRule(rules, {
      kind: "do",
      statement: "Use short sentences: one idea each.",
      provenance,
    });
  }
  const style = formality.match(/\b(casual|warm|direct|playful|technical|formal|plain)\b/i);
  if (style?.[1]) {
    addRule(rules, {
      kind: "do",
      statement: `Write in a ${style[1].toLowerCase()} register.`,
      provenance,
    });
  }
}

function splitExample(answer: string): { example: string; why?: string } {
  const because = answer.split(/\n+\s*because\b[:\s]*/i);
  if (because.length >= 2 && because[0]?.trim()) {
    const why = normalizeSpace(because.slice(1).join(" "));
    return { example: normalizeSpace(because[0]), ...(why ? { why } : {}) };
  }
  const lines = answer.split(/\n+/).map((line) => line.trim()).filter(Boolean);
  if (lines.length >= 2 && lines[0]) {
    return { example: normalizeSpace(lines[0]), why: normalizeSpace(lines.slice(1).join(" ")) };
  }
  return { example: normalizeSpace(answer) };
}

function normalizeHandle(handle: string | undefined): string | undefined {
  if (!handle) return undefined;
  const clean = handle.trim().replace(/^@+/, "");
  if (!clean) return undefined;
  if (!/^[A-Za-z0-9_]{1,15}$/.test(clean)) {
    throw new MotifvoxError(
      "invalid_handle",
      `X handle "${handle}" is not a single username.`,
    );
  }
  return clean;
}

function uniqueTerms(terms: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const term of terms) {
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(term);
  }
  return out;
}

export { addRule as upsertRule, banTerm, uniqueTerms };
