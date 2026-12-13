export const STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "but", "if", "so", "to", "of", "in", "on", "for",
  "with", "at", "by", "from", "into", "about", "as", "is", "are", "was", "were",
  "be", "been", "being", "it", "this", "that", "these", "those", "i", "me", "my",
  "we", "our", "you", "your", "they", "their", "them", "he", "she", "his", "her",
  "not", "no", "yes", "just", "than", "then", "too", "very", "can", "will", "do",
  "does", "did", "doing", "have", "has", "had", "what", "when", "where", "who",
  "how", "why", "which", "its", "it's", "im", "i'm", "dont", "don't", "cant",
  "across", "every", "via", "per", "out", "up", "down", "over", "under", "again",
  "also", "there", "here", "all", "any", "some", "more", "most", "other", "such",
  "only", "own", "same", "new", "now", "get", "got", "make", "made", "like",
]);

const EMOJI = /\p{Extended_Pictographic}/u;
const HASHTAG = /(^|\s)#[A-Za-z0-9_]+/;
const LINK = /\b(?:https?:\/\/|www\.)\S+/i;

export function words(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9][a-z0-9'-]*/g) ?? [];
}

export function normalizeSpace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function truncate(text: string, max: number): string {
  const clean = normalizeSpace(text);
  if (clean.length <= max) return clean;
  return `${clean.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

export function stripQuotes(text: string): string {
  return text.replace(/^["'“”]+|["'“”]+$/g, "").trim();
}

export function isNone(value: string): boolean {
  return /^(none|n\/a|na|no|nothing|nope|nil|null|-|—)$/i.test(value.trim());
}

export function containsEmoji(text: string): boolean {
  return EMOJI.test(text);
}

export function containsHashtag(text: string): boolean {
  return HASHTAG.test(text);
}

export function containsLink(text: string): boolean {
  return LINK.test(text);
}

export function containsTerm(text: string, term: string): boolean {
  const needle = term.trim().toLowerCase();
  if (!needle) return false;
  if (/\s/.test(needle)) {
    return text.toLowerCase().includes(needle);
  }
  const pattern = new RegExp(
    `(^|[^a-z0-9])${escapeRegExp(needle)}([^a-z0-9]|$)`,
    "i",
  );
  return pattern.test(text);
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function decodeCodePoint(code: number): string {
  if (!Number.isFinite(code) || code < 1 || code > 0x10ffff) return "";
  return String.fromCodePoint(code);
}

export function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#x([0-9a-f]+);/gi, (_match, hex: string) => decodeCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_match, digits: string) => decodeCodePoint(Number(digits)))
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#39;|&apos;|&rsquo;|&lsquo;/gi, "'")
    .replace(/&quot;|&rdquo;|&ldquo;/gi, '"')
    .replace(/&ndash;|&mdash;/gi, "-")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim();
}

export function firstSentence(text: string, max = 220): string {
  const clean = normalizeSpace(text);
  const match = clean.match(/^.{1,220}?[.!?]/);
  return truncate(match?.[0] ?? clean, max);
}

export function splitList(raw: string): string[] {
  return raw
    .split(/[\n,;]+/)
    .map((part) => stripQuotes(part))
    .map((part) => part.replace(/[.]+$/g, "").trim())
    .filter((part) => part.length > 0 && !isNone(part));
}

export function quotedPhrases(text: string): string[] {
  const found: string[] = [];
  const pattern = /["“']([^"”']{2,80})["”']/g;
  for (const match of text.matchAll(pattern)) {
    const phrase = match[1]?.trim();
    if (phrase) found.push(phrase);
  }
  return found;
}

export function extractJson(text: string): unknown {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const raw = (fenced?.[1] ?? trimmed).trim();
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end < start) {
    throw new Error("Response did not contain a JSON object.");
  }
  return JSON.parse(raw.slice(start, end + 1)) as unknown;
}

export function jsonRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}
