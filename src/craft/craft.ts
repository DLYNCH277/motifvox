import type { VoiceRulebook } from "../types.js";

/** X is the only platform for now. A later adapter can change the limit and the ending. */
export interface PlatformAdapter {
  id: "x";
  limit: number;
}

export const X_PLATFORM: PlatformAdapter = { id: "x", limit: 280 };

export type DraftJob = "reach" | "trust" | "convert";
export type AngleName = "scene" | "cost" | "contrarian" | "show" | "question";
export type FormatName =
  | "mistake-fix"
  | "before-after"
  | "price-covers"
  | "myth-fact"
  | "checklist"
  | "behind-scenes"
  | "customer-story"
  | "common-question"
  | "seasonal"
  | "comparison";
export type HookName = "timeline" | "confession" | "claim-proof" | "customer-question";
export type LengthName = "one-liner" | "mid" | "list";
export type RejectionTag = "generic" | "off-voice" | "untrue" | "wrong-angle" | "too-long";

export const REJECTION_TAGS: readonly RejectionTag[] = [
  "generic",
  "off-voice",
  "untrue",
  "wrong-angle",
  "too-long",
];

export interface FactLine {
  id: string;
  text: string;
  usedCount: number;
}

export interface PostLogEntry {
  angle: AngleName;
  format: FormatName;
  job: DraftJob;
  hook: HookName;
  opening: string;
  factIds: string[];
  mentionProduct: boolean;
}

export interface DraftSlot {
  job: DraftJob;
  angle: AngleName;
  format: FormatName;
  hook: HookName;
  length: LengthName;
  mentionProduct: boolean;
  factId?: string;
}

export interface GateCheck {
  name: string;
  pass: boolean;
  note: string;
}

export interface GateResult {
  passed: boolean;
  checks: GateCheck[];
}

export const AI_TELLS: readonly { phrase: string; instead: string }[] = [
  { phrase: "ensure", instead: "Name the specific step or result." },
  { phrase: "seamless", instead: "Say what the customer no longer has to do." },
  { phrase: "leverage", instead: "Say the tool or action they actually use." },
  { phrase: "solve this issue", instead: "Name the issue and the fix." },
  { phrase: "crucial", instead: "Say what breaks if they skip it." },
  { phrase: "important", instead: "Say the consequence in plain words." },
  { phrase: "you need", instead: "Tell them the next concrete step." },
  { phrase: "this leads to", instead: "State the outcome itself." },
  { phrase: "it's not just", instead: "Say the one thing it is." },
  { phrase: "enter ", instead: "Start with the reader's situation." },
];

export const ANGLES: readonly AngleName[] = ["scene", "cost", "contrarian", "show", "question"];
export const FORMATS: readonly FormatName[] = [
  "mistake-fix",
  "before-after",
  "price-covers",
  "myth-fact",
  "checklist",
  "behind-scenes",
  "customer-story",
  "common-question",
  "seasonal",
  "comparison",
];
export const HOOKS: readonly HookName[] = ["timeline", "confession", "claim-proof", "customer-question"];
export const LENGTHS: readonly LengthName[] = ["one-liner", "mid", "list"];

export const FORMAT_SLOTS: Record<FormatName, string> = {
  "mistake-fix": "The usual move is ____. The fix is ____.",
  "before-after": "Before: ____. After: ____.",
  "price-covers": "The price covers ____, ____, and not ____.",
  "myth-fact": "People say ____. What actually happens is ____.",
  checklist: "Do these, in order: 1 ____ 2 ____ 3 ____.",
  "behind-scenes": "What you don't see: ____.",
  "customer-story": "____ happened. They did ____. The result was ____. Use a fact, not a made-up customer.",
  "common-question": "They ask: ____. The answer is ____.",
  seasonal: "This week, ____ because ____.",
  comparison: "____ versus ____: the difference is ____.",
};

export const CRAFT_GUIDE = [
  "Craft, for any business. Examples of the shape, not of one industry: a plumber's after-hours leak, a bakery's 6 a.m. oven, a CPA's April stack, a scheduling tool's missed handoff.",
  "The rulebook rejects off-voice lines. Drafts are driven by real examples plus the fact sheet.",
  "Fact sheet: one true claim per line. A draft may only state those facts. A stronger claim goes on a 'to make this true' list, never into the post. Prefer the least-used fact.",
  "Positioning, set once: who it is for, what it replaces, why now.",
  "Each draft has one job: reach (no hard sell), trust, or convert (one next step: call, book, visit, or reply).",
  "The first line is about the reader, not the business. No openers like 'AI agents often' or 'When your'.",
  "Angles: scene, cost of the problem, contrarian, show the work, or a question in the customer's words. The question angle is rare, never the default.",
  "Formats: mistake and fix, before and after, what the price covers, myth vs fact, checklist, behind the scenes, three-beat story using facts only, a common question, a timely tip, a comparison.",
  "Hooks: a concrete timeline, a specific confession, a blunt claim plus proof, or the customer's own question.",
  "Write 2 or 3 drafts. Each must use a different angle and a different format. Not five.",
  "Two steps, never write cold. First name the job, angle, format, one concrete detail, and the fact ids. Then write that post.",
  "Then a separate low-temperature check: a fact from the sheet, a first line about the reader, one idea, no banned phrases, sounds like the examples, under the character limit. Rewrite once if it is only too long. Drop a failed draft. Show every check next to the draft.",
  "Draft near temperature 0.8. Run the check near temperature 0.2.",
  "Banned tells, say the specific thing instead: ensure, seamless, leverage, solve this issue, crucial, important, you need, this leads to, 'It's not just X, it's Y', 'Enter [product]', a question you immediately answer, and a rule-of-three list.",
  "Before drafting, read the last 10 to 15 posts. The new one must differ in angle, format, and opening. Vary length: one short line, one middle post, one list. Mention the product name in at most half the batch. Reuse a proven post with a new hook before inventing a weak topic.",
  "Each week, ask for one real thing that happened (a job, a comment, a price, a mistake). If there is no answer, use the least-used facts. One real source can become several posts.",
  "On reject, tag it once: generic, off-voice, untrue, wrong angle, or too long. The third time a tag appears, add one plain rule with an example. Retire a rule that never matches.",
  "X only for now. One idea can later be adapted per platform. Do not write other platforms yet.",
].join("\n");

const STRONG_CLAIMS = ["only", "guaranteed", "guarantee", "best", "always", "#1", "cheapest", "number one"];

export function parseFactLines(raw: string | undefined): FactLine[] {
  if (!raw?.trim()) return [];
  return raw
    .split(/\n+/)
    .map((line) => line.replace(/^[-*\d.)\s]+/, "").trim())
    .filter((line) => line.length > 0 && !/^none$/i.test(line))
    .slice(0, 40)
    .map((text, index) => ({ id: `f${index + 1}`, text, usedCount: 0 }));
}

export function leastUsedFacts(facts: FactLine[], log: PostLogEntry[]): FactLine[] {
  const used = new Map<string, number>();
  for (const fact of facts) used.set(fact.id, fact.usedCount);
  for (const entry of log) {
    for (const id of entry.factIds) used.set(id, (used.get(id) ?? 0) + 1);
  }
  return [...facts].sort((a, b) => (used.get(a.id) ?? 0) - (used.get(b.id) ?? 0) || a.id.localeCompare(b.id));
}

export function pickSlots(count: number, log: PostLogEntry[], facts: FactLine[] = []): DraftSlot[] {
  const wanted = Math.max(1, Math.min(3, count));
  const recent = log.slice(-15);
  const ranked = leastUsedFacts(facts, recent);
  const slots: DraftSlot[] = [];
  let questionUsed = recent.some((entry) => entry.angle === "question");
  for (let index = 0; index < ANGLES.length * FORMATS.length && slots.length < wanted; index += 1) {
    const angle = ANGLES[index % ANGLES.length] ?? "scene";
    const format = FORMATS[(index * 3 + slots.length) % FORMATS.length] ?? "mistake-fix";
    const hook = HOOKS[index % HOOKS.length] ?? "timeline";
    if (angle === "question" && (questionUsed || slots.length === 0)) continue;
    if (slots.some((slot) => slot.angle === angle || slot.format === format)) continue;
    if (recent.some((entry) => entry.angle === angle && entry.format === format)) continue;
    if (angle === "question") questionUsed = true;
    const fact = ranked[slots.length % Math.max(1, ranked.length)];
    slots.push({
      job: (["reach", "trust", "convert"] as const)[slots.length % 3] ?? "reach",
      angle,
      format,
      hook,
      length: LENGTHS[slots.length % LENGTHS.length] ?? "mid",
      mentionProduct: slots.length % 2 === 1,
      ...(fact ? { factId: fact.id } : {}),
    });
  }
  return slots;
}

export function gatePost(
  post: string,
  rulebook: Pick<VoiceRulebook, "bannedWords" | "bannedPhrases" | "facts" | "examples"> & { productName?: string },
  platform: PlatformAdapter = X_PLATFORM,
): GateResult {
  const text = post.trim();
  const facts = rulebook.facts ?? [];
  const checks: GateCheck[] = [
    factCheck(text, facts),
    readerCheck(text, rulebook.productName),
    oneIdeaCheck(text),
    bannedCheck(text, rulebook.bannedWords ?? [], rulebook.bannedPhrases ?? []),
    voiceCheck(text, rulebook.examples ?? []),
    lengthCheck(text, platform.limit),
  ];
  return { passed: checks.every((check) => check.pass), checks };
}

export function renderPostLog(entries: PostLogEntry[]): string {
  return ["POSTLOG", ...entries.slice(-15).map((entry) => JSON.stringify(entry))].join("\n");
}

export function parsePostLog(content: string): PostLogEntry[] {
  const entries: PostLogEntry[] = [];
  for (const line of content.split("\n")) {
    if (!line.trim().startsWith("{")) continue;
    try {
      const row = JSON.parse(line) as Partial<PostLogEntry>;
      if (!row.angle || !row.format || !row.job || !row.hook) continue;
      entries.push({
        angle: row.angle,
        format: row.format,
        job: row.job,
        hook: row.hook,
        opening: row.opening ?? "",
        factIds: Array.isArray(row.factIds) ? row.factIds.map(String) : [],
        mentionProduct: row.mentionProduct === true,
      });
    } catch {
      continue;
    }
  }
  return entries.slice(-15);
}

export function openingWords(post: string): string {
  return post.trim().toLowerCase().split(/\s+/).slice(0, 4).join(" ");
}

export function tagRuleStatement(tag: RejectionTag): string {
  const lines: Record<RejectionTag, string> = {
    generic: "Do not publish a draft that could fit any business. Include one concrete detail from this brand.",
    "off-voice": "Do not use wording the brand's examples would not say.",
    untrue: "Do not state anything that is not on the fact sheet.",
    "wrong-angle": "Do not reuse an angle the reader just rejected.",
    "too-long": "Do not run past the character limit. Cut to one idea.",
  };
  return lines[tag];
}

function factCheck(post: string, facts: FactLine[]): GateCheck {
  if (facts.length === 0) {
    return { name: "fact", pass: true, note: "No fact sheet yet, so this check is skipped." };
  }
  const sheet = facts.map((fact) => fact.text.toLowerCase()).join("\n");
  const numbers = post.match(/\d[\d,]*/g) ?? [];
  const missingNumber = numbers.find((value) => !sheet.includes(value.replace(/,/g, "")));
  if (missingNumber) {
    return { name: "fact", pass: false, note: `"${missingNumber}" is not on the fact sheet.` };
  }
  const strong = STRONG_CLAIMS.find((word) => new RegExp(`\\b${word}\\b`, "i").test(post) && !sheet.includes(word));
  if (strong) {
    return { name: "fact", pass: false, note: `"${strong}" is a stronger claim than the fact sheet.` };
  }
  return { name: "fact", pass: true, note: "Numbers and strong claims stay on the sheet." };
}

function readerCheck(post: string, productName?: string): GateCheck {
  const first = (post.split(/[.!?\n]/)[0] ?? post).trim();
  const lower = first.toLowerCase();
  if (/^(we|our company|i)\b/.test(lower) || /^(ai agents often|when your|introducing)\b/.test(lower)) {
    return { name: "reader", pass: false, note: "The first line is about the business, not the reader." };
  }
  if (productName && lower.startsWith(productName.toLowerCase())) {
    return { name: "reader", pass: false, note: "The first line starts with the product name." };
  }
  return { name: "reader", pass: true, note: "The first line is about the reader." };
}

function oneIdeaCheck(post: string): GateCheck {
  const sentences = post.split(/[.!?]+/).map((part) => part.trim()).filter(Boolean);
  if (sentences.length > 4) {
    return { name: "one-idea", pass: false, note: "More than one idea. Cut to a single point." };
  }
  return { name: "one-idea", pass: true, note: "One idea." };
}

function bannedCheck(post: string, words: string[], phrases: string[]): GateCheck {
  const lower = post.toLowerCase();
  const tell = AI_TELLS.find((item) => lower.includes(item.phrase));
  if (tell) return { name: "banned", pass: false, note: `Drop "${tell.phrase}". ${tell.instead}` };
  if (/it'?s not just .{3,40}, it'?s/i.test(post)) {
    return { name: "banned", pass: false, note: "Drop the 'It's not just X, it's Y' pattern. Say the one thing." };
  }
  const brand = [...words, ...phrases].find((term) => term && lower.includes(term.toLowerCase()));
  if (brand) return { name: "banned", pass: false, note: `Brand ban: "${brand}".` };
  return { name: "banned", pass: true, note: "No banned tells or brand bans." };
}

function voiceCheck(post: string, examples: { offVoice?: string }[]): GateCheck {
  const lower = post.toLowerCase();
  const copied = examples.find((example) => (example.offVoice ?? "").trim().length > 20 && lower.includes(example.offVoice!.trim().toLowerCase()));
  if (copied) return { name: "voice", pass: false, note: "It repeats an off-voice example." };
  return { name: "voice", pass: true, note: "It does not copy an off-voice example." };
}

function lengthCheck(post: string, limit: number): GateCheck {
  if (post.length > limit) {
    return { name: "length", pass: false, note: `${post.length} characters. Limit is ${limit}. Rewrite once, shorter.` };
  }
  return { name: "length", pass: true, note: `${post.length} characters.` };
}
