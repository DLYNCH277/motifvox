import {
  containsEmoji,
  containsHashtag,
  containsLink,
  containsTerm,
} from "../text.js";
import type { LintResult, LintViolation, VoiceRule, VoiceRulebook } from "../types.js";

const PLATFORM_LIMIT = 280;

const PENALTY: Record<string, number> = {
  banned_word: 15,
  banned_phrase: 20,
  regex: 15,
  emoji: 10,
  hashtag: 10,
  link: 10,
  max_chars: 25,
  min_chars: 10,
  platform_length: 25,
  empty: 40,
  off_voice_example: 30,
  required_term: 8,
};

export function lintText(text: string, rulebook: VoiceRulebook): LintResult {
  return lintPosts([text], rulebook);
}

export function lintPosts(posts: string[], rulebook: VoiceRulebook): LintResult {
  const violations: LintViolation[] = [];
  posts.forEach((post, postIndex) => {
    lintOne(post, postIndex, posts.length, rulebook, violations);
  });
  const penalty = violations.reduce((sum, violation) => sum + (PENALTY[violation.code] ?? 10), 0);
  return {
    score: Math.max(0, 100 - penalty),
    passed: violations.every((violation) => violation.severity !== "error"),
    violations,
  };
}

function lintOne(
  post: string,
  postIndex: number,
  total: number,
  rulebook: VoiceRulebook,
  violations: LintViolation[],
): void {
  if (!post.trim()) {
    violations.push(violation("empty", "error", postIndex, total, "Post is empty."));
    return;
  }
  if (post.length > PLATFORM_LIMIT) {
    violations.push(
      violation(
        "platform_length",
        "error",
        postIndex,
        total,
        `Post is ${post.length} characters. X posts must be ${PLATFORM_LIMIT} or fewer.`,
      ),
    );
  }

  const seen = new Set<string>();
  for (const word of rulebook.bannedWords) {
    if (!containsTerm(post, word)) continue;
    seen.add(word.toLowerCase());
    violations.push(
      violation("banned_word", "error", postIndex, total, `Banned word "${word}".`, { excerpt: word }),
    );
  }
  for (const phrase of rulebook.bannedPhrases) {
    if (!containsTerm(post, phrase)) continue;
    seen.add(phrase.toLowerCase());
    violations.push(
      violation("banned_phrase", "error", postIndex, total, `Banned phrase "${phrase}".`, { excerpt: phrase }),
    );
  }

  for (const rule of rulebook.rules) {
    if (!rule.active || !rule.check) continue;
    const found = evaluateRule(rule, post, seen);
    if (!found) continue;
    rule.fireCount = (rule.fireCount ?? 0) + 1;
    violations.push(
      violation(found.code, found.severity, postIndex, total, found.message, {
        excerpt: found.excerpt,
        ruleId: rule.id,
      }),
    );
  }

  for (const example of rulebook.examples) {
    const off = example.offVoice.trim();
    if (off.length < 20) continue;
    if (!post.toLowerCase().includes(off.toLowerCase())) continue;
    violations.push(
      violation(
        "off_voice_example",
        "error",
        postIndex,
        total,
        "Draft repeats an off-voice example.",
        { excerpt: off.slice(0, 80), ruleId: example.id },
      ),
    );
  }
}

function evaluateRule(
  rule: VoiceRule,
  post: string,
  seen: Set<string>,
): { code: string; severity: "error" | "warn"; message: string; excerpt?: string } | null {
  const check = rule.check;
  if (!check) return null;
  switch (check.type) {
    case "banned_term": {
      const key = check.term.toLowerCase();
      if (seen.has(key) || !containsTerm(post, check.term)) return null;
      seen.add(key);
      const code = /\s/.test(check.term) ? "banned_phrase" : "banned_word";
      return { code, severity: "error", message: rule.statement, excerpt: check.term };
    }
    case "required_term": {
      if (containsTerm(post, check.term)) return null;
      return {
        code: "required_term",
        severity: "warn",
        message: `Missing required term "${check.term}".`,
        excerpt: check.term,
      };
    }
    case "regex": {
      let pattern: RegExp;
      try {
        pattern = new RegExp(check.source, check.flags ?? "");
      } catch {
        return null;
      }
      if (!pattern.test(post)) return null;
      return { code: "regex", severity: "error", message: rule.statement, excerpt: check.source };
    }
    case "max_chars": {
      if (post.length <= check.limit) return null;
      return {
        code: "max_chars",
        severity: "error",
        message: `${rule.statement} This post is ${post.length}.`,
      };
    }
    case "min_chars": {
      if (post.length >= check.limit) return null;
      return {
        code: "min_chars",
        severity: "error",
        message: `${rule.statement} This post is ${post.length}.`,
      };
    }
    case "emoji": {
      if (check.allow || !containsEmoji(post)) return null;
      return { code: "emoji", severity: "error", message: rule.statement };
    }
    case "hashtag": {
      if (check.allow || !containsHashtag(post)) return null;
      return { code: "hashtag", severity: "error", message: rule.statement };
    }
    case "link": {
      if (check.allow || !containsLink(post)) return null;
      return { code: "link", severity: "error", message: rule.statement };
    }
    default:
      return null;
  }
}

function violation(
  code: string,
  severity: "error" | "warn",
  postIndex: number,
  total: number,
  message: string,
  extra?: { excerpt?: string; ruleId?: string },
): LintViolation {
  const prefix = total > 1 ? `Post ${postIndex + 1}: ` : "";
  return {
    code,
    severity,
    message: `${prefix}${message}`,
    postIndex,
    ...(extra?.excerpt ? { excerpt: extra.excerpt } : {}),
    ...(extra?.ruleId ? { ruleId: extra.ruleId } : {}),
  };
}
