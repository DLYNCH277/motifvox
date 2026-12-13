import { MotifvoxError } from "../errors.js";
import { createId } from "../ids.js";
import type { AngleSummary, MemoryAdapter, PostOutcome } from "../types.js";

export interface OutcomeInput {
  draftId: string;
  signups?: number | null;
  leads?: number | null;
  likes?: number | null;
  notes?: string;
}

/**
 * Records what happened after a human posted a draft.
 * Phase 1 stores the numbers and can show them back at draft time.
 * It does not yet change the voice rules from outcomes.
 */
export async function recordOutcome(
  memory: MemoryAdapter,
  input: OutcomeInput,
  now: () => Date = () => new Date(),
): Promise<PostOutcome> {
  const draft = await memory.getDraft(input.draftId);
  if (!draft) throw new MotifvoxError("draft_not_found", `No draft with id ${input.draftId}.`);
  const signups = metric(input.signups, "signups");
  const leads = metric(input.leads, "leads");
  const likes = metric(input.likes, "likes");
  if (signups === null && leads === null && likes === null) {
    throw new MotifvoxError("outcome_required", "Record at least one of signups, leads, or likes.");
  }
  const outcome: PostOutcome = {
    id: createId("out"),
    brandId: draft.brandId,
    draftId: draft.id,
    angle: draft.angle,
    signups,
    leads,
    likes,
    recordedAt: now().toISOString(),
    ...(input.notes?.trim() ? { notes: input.notes.trim() } : {}),
  };
  await memory.saveOutcome(outcome);
  await memory.remember({
    brandId: outcome.brandId,
    kind: "event",
    subject: `motifvox outcome ${outcome.draftId}`,
    tags: ["motifvox", "outcome", `brand:${outcome.brandId}`],
    content: `Angle "${outcome.angle}": signups ${metricLabel(outcome.signups)}, leads ${metricLabel(outcome.leads)}, likes ${metricLabel(outcome.likes)}.`,
  });
  await memory.commit({
    brandId: outcome.brandId,
    summary: `Recorded results for draft ${outcome.draftId} (${outcome.angle}).`,
    facts: [
      {
        kind: "event",
        subject: `motifvox outcome ${outcome.angle}`,
        tags: ["motifvox", "outcome", `brand:${outcome.brandId}`],
        content: `signups=${metricLabel(outcome.signups)} leads=${metricLabel(outcome.leads)} likes=${metricLabel(outcome.likes)}`,
      },
    ],
  });
  return outcome;
}

export async function summarizeOutcomes(memory: MemoryAdapter, brandId: string): Promise<AngleSummary[]> {
  return summarizeByAngle(await memory.listOutcomes(brandId));
}

/** Signups, then leads, then likes. A missing metric stays null and sorts below a recorded zero. */
export function summarizeByAngle(outcomes: PostOutcome[]): AngleSummary[] {
  const grouped = new Map<string, { angle: string; posts: number; signups: number[]; leads: number[]; likes: number[] }>();
  for (const outcome of outcomes) {
    const current = grouped.get(outcome.angle) ?? {
      angle: outcome.angle,
      posts: 0,
      signups: [],
      leads: [],
      likes: [],
    };
    current.posts += 1;
    if (outcome.signups !== null) current.signups.push(outcome.signups);
    if (outcome.leads !== null) current.leads.push(outcome.leads);
    if (outcome.likes !== null) current.likes.push(outcome.likes);
    grouped.set(outcome.angle, current);
  }
  const sum = (values: number[]): number | null =>
    values.length === 0 ? null : values.reduce((total, value) => total + value, 0);
  return [...grouped.values()]
    .map((row) => ({
      angle: row.angle,
      posts: row.posts,
      signups: sum(row.signups),
      leads: sum(row.leads),
      likes: sum(row.likes),
    }))
    .sort(
      (a, b) =>
        compareRecorded(a.signups, b.signups) ||
        compareRecorded(a.leads, b.leads) ||
        compareRecorded(a.likes, b.likes) ||
        a.angle.localeCompare(b.angle),
    );
}

function compareRecorded(left: number | null, right: number | null): number {
  if (left === null && right === null) return 0;
  if (left === null) return 1;
  if (right === null) return -1;
  return right - left;
}

function metricLabel(value: number | null): string {
  return value === null ? "not recorded" : String(value);
}

function metric(value: number | null | undefined, name: string): number | null {
  if (value === undefined || value === null) return null;
  if (!Number.isInteger(value) || value < 0) {
    throw new MotifvoxError("invalid_metric", `${name} must be a non-negative integer.`);
  }
  return value;
}
