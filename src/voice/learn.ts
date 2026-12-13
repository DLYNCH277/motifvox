import { STOPWORDS, normalizeSpace, quotedPhrases, words } from "../text.js";
import type { VoiceRulebook } from "../types.js";
import { banTerm, uniqueTerms, upsertRule } from "./compile.js";
import { MotifvoxError } from "../errors.js";
import { tagRuleStatement, type RejectionTag } from "../craft/craft.js";

export interface EditLearning {
  draftId: string;
  angle: string;
  before: string[];
  after: string[];
}

export interface RejectionLearning {
  draftId: string;
  angle: string;
  reason: string;
}

/**
 * Turn a human edit into rulebook changes.
 * Removed phrases become don't-rules. The edited wording becomes a do-rule.
 * Returns the same rulebook object when the text did not change.
 */
export function learnFromEdit(
  rulebook: VoiceRulebook,
  edit: EditLearning,
  now = new Date(),
): VoiceRulebook {
  const before = edit.before.map((post) => post.trim()).join("\n\n");
  const after = edit.after.map((post) => post.trim()).join("\n\n");
  if (normalizeSpace(before) === normalizeSpace(after)) return rulebook;

  const onVoice = rulebook.examples.map((example) => example.onVoice).join("\n");
  const phrases = removedPhrases(before, after).filter(
    (phrase) => !onVoice.toLowerCase().includes(phrase),
  );

  return nextVersion(rulebook, now, (draft) => {
    const provenance = {
      origin: "edit" as const,
      detail: `Edit on draft ${edit.draftId} (${edit.angle}). Before: ${clip(before)} After: ${clip(after)}`,
      draftId: edit.draftId,
      at: draft.updatedAt,
    };
    for (const phrase of phrases) {
      banTerm(draft.rules, draft.bannedWords, draft.bannedPhrases, phrase, provenance);
    }
    draft.bannedWords = uniqueTerms(draft.bannedWords);
    draft.bannedPhrases = uniqueTerms(draft.bannedPhrases);
    upsertRule(draft.rules, {
      kind: "do",
      statement: `When a similar draft comes up, prefer wording closer to: "${clip(after, 180)}"`,
      provenance,
    });
  });
}

/** A rejection records a don't-rule and any phrase the reviewer explicitly banned. */
export function learnFromRejection(
  rulebook: VoiceRulebook,
  rejection: RejectionLearning & { tag?: RejectionTag },
  now = new Date(),
): VoiceRulebook {
  const reason = rejection.reason.trim();
  if (!reason) {
    throw new MotifvoxError("rejection_reason_required", "A rejection needs a reason so the rulebook can learn from it.");
  }
  const extracted = extractBannedTerms(reason);
  return nextVersion(rulebook, now, (draft) => {
    const provenance = {
      origin: "rejection" as const,
      detail: `Rejected draft ${rejection.draftId} (${rejection.angle}): ${reason}`,
      draftId: rejection.draftId,
      at: draft.updatedAt,
    };
    for (const term of extracted) {
      banTerm(draft.rules, draft.bannedWords, draft.bannedPhrases, term, provenance);
    }
    draft.bannedWords = uniqueTerms(draft.bannedWords);
    draft.bannedPhrases = uniqueTerms(draft.bannedPhrases);
    if (rejection.tag) {
      const counts = { ...(draft.rejectionCounts ?? {}) };
      counts[rejection.tag] = (counts[rejection.tag] ?? 0) + 1;
      draft.rejectionCounts = counts;
      if (counts[rejection.tag] === 3) {
        upsertRule(draft.rules, {
          kind: "dont",
          statement: `${tagRuleStatement(rejection.tag)} For example, "The sink was still wet at dinner" instead of "We ensure a seamless experience".`,
          provenance,
        });
      }
    }
    upsertRule(draft.rules, {
      kind: "dont",
      statement: `Do not repeat this rejected approach (${rejection.angle}): ${reason}`,
      provenance,
    });
  });
}

export function removedPhrases(original: string, edited: string): string[] {
  const editedLc = edited.toLowerCase();
  const originalWords = words(original);
  const candidates: { phrase: string; start: number; end: number; content: number }[] = [];
  for (const size of [4, 3]) {
    for (let index = 0; index + size <= originalWords.length; index += 1) {
      const slice = originalWords.slice(index, index + size);
      const phrase = slice.join(" ");
      if (editedLc.includes(phrase)) continue;
      const stops = slice.filter((word) => STOPWORDS.has(word)).length;
      if (stops / slice.length >= 0.75) continue;
      if (!slice.some((word) => word.length >= 5 && !STOPWORDS.has(word))) continue;
      const content = slice.filter((word) => !STOPWORDS.has(word) && word.length >= 4).length;
      candidates.push({ phrase, start: index, end: index + size, content });
    }
  }
  candidates.sort(
    (a, b) => b.end - b.start - (a.end - a.start) || b.content - a.content || a.start - b.start,
  );
  const chosen: typeof candidates = [];
  for (const candidate of candidates) {
    const overlaps = chosen.some(
      (item) => candidate.start < item.end && item.start < candidate.end,
    );
    if (overlaps) continue;
    chosen.push(candidate);
  }
  return chosen.slice(0, 3).map((item) => item.phrase);
}

function extractBannedTerms(reason: string): string[] {
  const terms: string[] = [];
  const say = /(?:don't|dont|do not|never|stop)\s+(?:saying|say|using|use|writing|write|posting|post)\s+["“']?([^"”'\n.]{2,80})["”']?/gi;
  for (const match of reason.matchAll(say)) {
    const term = match[1]?.trim();
    if (term) terms.push(term);
  }
  terms.push(...quotedPhrases(reason));
  return uniqueTerms(terms);
}

/** Turn off learned rules that have never matched a draft. Interview rules stay. */
export function retireQuietRules(rulebook: VoiceRulebook): VoiceRulebook {
  let changed = false;
  const rules = rulebook.rules.map((rule) => {
    if (!rule.active || rule.provenance.origin === "interview") return rule;
    if ((rule.fireCount ?? 0) > 0) return rule;
    changed = true;
    return { ...rule, active: false };
  });
  return changed ? { ...rulebook, rules } : rulebook;
}

function nextVersion(
  rulebook: VoiceRulebook,
  now: Date,
  mutate: (draft: VoiceRulebook) => void,
): VoiceRulebook {
  const draft = structuredClone(rulebook);
  draft.version += 1;
  draft.previousVersion = rulebook.version;
  draft.id = `rb_${draft.brandId}_v${draft.version}`;
  draft.updatedAt = now.toISOString();
  mutate(draft);
  return draft;
}

function clip(text: string, max = 240): string {
  const clean = normalizeSpace(text);
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1).trimEnd()}…`;
}
