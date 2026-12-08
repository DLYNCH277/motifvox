import { stableId } from "../ids.js";
import { STOPWORDS, truncate, words } from "../text.js";
import type { ThemeCluster, XPost } from "../types.js";

const PAIN_PATTERNS: { label: string; pattern: RegExp }[] = [
  { label: "can't", pattern: /\b(can(?:not|'t|’t)|unable to)\b/i },
  { label: "frustrated", pattern: /\b(frustrat\w*|annoy\w*|stuck|painful|nightmare)\b/i },
  { label: "broken", pattern: /\b(broken|does(?:n't| not) work|bugs?|fail\w*)\b/i },
  { label: "hate", pattern: /\b(hate|hates|sucks|worst)\b/i },
  { label: "expensive", pattern: /\b(expensive|overpriced|too costly)\b/i },
  { label: "confusing", pattern: /\b(confus\w*|difficult)\b/i },
  { label: "wish", pattern: /\b(wish|if only)\b/i },
];

/** Lexical themes plus pain-point clusters. No embeddings in Phase 1. */
export function clusterPosts(posts: XPost[]): ThemeCluster[] {
  if (posts.length === 0) return [];
  const themes = themeClusters(posts);
  const pains = painClusters(posts);
  return [...themes, ...pains].sort(
    (a, b) => a.kind.localeCompare(b.kind) || a.label.localeCompare(b.label),
  );
}

function themeClusters(posts: XPost[]): ThemeCluster[] {
  const docs = posts.map((post) => ({ post, tokens: contentTokens(post.text) }));
  const df = new Map<string, number>();
  for (const doc of docs) {
    for (const token of new Set(doc.tokens)) {
      df.set(token, (df.get(token) ?? 0) + 1);
    }
  }
  const shared = new Set(
    [...df.entries()].filter(([, count]) => count >= 2).map(([token]) => token),
  );
  const groups = new Map<string, XPost[]>();
  for (const doc of docs) {
    const label = chooseLabel(doc.tokens, shared, df);
    const list = groups.get(label) ?? [];
    list.push(doc.post);
    groups.set(label, list);
  }
  return [...groups.entries()].map(([label, group]) => makeCluster("theme", label, group));
}

function painClusters(posts: XPost[]): ThemeCluster[] {
  const groups = new Map<string, XPost[]>();
  for (const post of posts) {
    for (const pain of PAIN_PATTERNS) {
      if (!pain.pattern.test(post.text)) continue;
      const list = groups.get(pain.label) ?? [];
      list.push(post);
      groups.set(pain.label, list);
    }
  }
  return [...groups.entries()].map(([label, group]) => makeCluster("pain", label, group));
}

function contentTokens(text: string): string[] {
  return words(text).filter((word) => word.length >= 4 && !STOPWORDS.has(word));
}

function chooseLabel(tokens: string[], shared: Set<string>, df: Map<string, number>): string {
  const tf = new Map<string, number>();
  for (const token of tokens) tf.set(token, (tf.get(token) ?? 0) + 1);
  const hasShared = tokens.some((token) => shared.has(token));
  const pool = [...tf.keys()].filter((token) => (hasShared ? shared.has(token) : true));
  if (pool.length === 0) return "general";
  pool.sort((a, b) => {
    const scoreA = (tf.get(a) ?? 0) / (df.get(a) ?? 1);
    const scoreB = (tf.get(b) ?? 0) / (df.get(b) ?? 1);
    return scoreB - scoreA || a.localeCompare(b);
  });
  return pool[0] ?? "general";
}

function makeCluster(kind: "theme" | "pain", label: string, group: XPost[]): ThemeCluster {
  const examples = group.slice(0, 3).map((post) => truncate(post.text, 160));
  const noun = group.length === 1 ? "post" : "posts";
  const summary =
    kind === "pain"
      ? `${group.length} ${noun} with pain "${label}".`
      : `${group.length} ${noun} mentioning ${label}.`;
  return {
    id: stableId(kind === "pain" ? "pain" : "thm", [kind, label, ...group.map((post) => post.id).sort()]),
    kind,
    label,
    summary,
    terms: [label],
    postIds: group.map((post) => post.id),
    examples,
  };
}
