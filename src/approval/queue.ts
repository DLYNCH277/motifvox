import { assertBrandId, MotifvoxError } from "../errors.js";
import { createId } from "../ids.js";
import type { ApprovalLogEntry, Draft, DraftStatus, MemoryAdapter, VoiceRulebook } from "../types.js";
import { learnFromEdit, learnFromRejection } from "../voice/learn.js";
import { lintPosts } from "../voice/linter.js";

/**
 * Human review for drafts.
 * Phase 1 has no publish method and no path that posts to X or anywhere else.
 * approve() marks the draft ready-to-post and appends a log entry.
 */
export class ApprovalQueue {
  constructor(
    private readonly memory: MemoryAdapter,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async list(brandId: string, status?: DraftStatus): Promise<Draft[]> {
    assertBrandId(brandId);
    return this.memory.listDrafts(brandId, status);
  }

  async approve(draftId: string, note?: string): Promise<Draft> {
    const draft = await this.requireDraft(draftId);
    if (draft.status === "rejected") {
      throw new MotifvoxError("invalid_transition", "A rejected draft cannot be approved.");
    }
    if (draft.status === "approved" && draft.readyToPost) return draft;

    const updated = this.stamp(draft, {
      status: "approved",
      readyToPost: true,
    });
    await this.memory.saveDraft(updated);
    await this.log(updated, "approve", { readyToPost: true, ...(note ? { note } : {}) });
    await this.memory.commit({
      brandId: updated.brandId,
      summary: `Approved draft ${updated.id} as ready-to-post. It was not posted.`,
      facts: [
        {
          kind: "event",
          subject: `motifvox approval ${updated.id}`,
          tags: ["motifvox", "approval", `brand:${updated.brandId}`],
          content: `Draft ${updated.id} for "${updated.angle}" is ready-to-post. Phase 1 does not publish it.`,
        },
      ],
    });
    return updated;
  }

  async edit(
    draftId: string,
    posts: string[],
    note?: string,
  ): Promise<{ draft: Draft; rulebook: VoiceRulebook }> {
    const draft = await this.requireDraft(draftId);
    if (draft.status !== "pending") {
      throw new MotifvoxError("invalid_transition", "Only a pending draft can be edited.");
    }
    const cleaned = posts.map((post) => post.trim()).filter((post) => post.length > 0);
    if (cleaned.length === 0) {
      throw new MotifvoxError("empty_edit", "An edit needs the replacement text.");
    }
    const current = await this.requireRulebook(draft.brandId);
    const learned = learnFromEdit(
      current,
      { draftId: draft.id, angle: draft.angle, before: draft.posts, after: cleaned },
      this.now(),
    );
    if (learned !== current) await this.memory.saveRulebook(learned);

    const updated = this.stamp(draft, {
      posts: cleaned,
      kind: cleaned.length > 1 ? "thread" : "post",
      lint: lintPosts(cleaned, learned),
      status: "pending",
      readyToPost: false,
      rulebookVersion: learned.version,
    });
    await this.memory.saveDraft(updated);
    await this.log(updated, "edit", {
      readyToPost: false,
      previousPosts: draft.posts,
      rulebookVersion: learned.version,
      ...(note ? { note } : {}),
    });
    await this.memory.commit({
      brandId: updated.brandId,
      summary: `Edited draft ${updated.id}. Voice rulebook is v${learned.version}. Not posted.`,
      facts: [
        {
          kind: "preference",
          subject: `motifvox voice ${updated.brandId}`,
          tags: ["motifvox", "voice", "edit", `brand:${updated.brandId}`],
          content: `Edit on ${updated.id} moved the rulebook to v${learned.version}.`,
        },
      ],
    });
    return { draft: updated, rulebook: learned };
  }

  async reject(draftId: string, reason: string): Promise<{ draft: Draft; rulebook: VoiceRulebook }> {
    const draft = await this.requireDraft(draftId);
    if (draft.status === "approved") {
      throw new MotifvoxError("invalid_transition", "An approved draft stays ready-to-post. Draft a replacement instead of rejecting it.");
    }
    if (draft.status === "rejected") {
      throw new MotifvoxError("invalid_transition", "This draft is already rejected.");
    }
    const current = await this.requireRulebook(draft.brandId);
    const learned = learnFromRejection(
      current,
      { draftId: draft.id, angle: draft.angle, reason },
      this.now(),
    );
    await this.memory.saveRulebook(learned);
    const updated = this.stamp(draft, {
      status: "rejected",
      readyToPost: false,
      rejectionReason: reason.trim(),
      rulebookVersion: learned.version,
    });
    await this.memory.saveDraft(updated);
    await this.log(updated, "reject", {
      readyToPost: false,
      note: reason.trim(),
      rulebookVersion: learned.version,
    });
    await this.memory.commit({
      brandId: updated.brandId,
      summary: `Rejected draft ${updated.id}. Voice rulebook is v${learned.version}. Not posted.`,
      facts: [
        {
          kind: "preference",
          subject: `motifvox voice ${updated.brandId}`,
          tags: ["motifvox", "voice", "rejection", `brand:${updated.brandId}`],
          content: `Rejection of ${updated.id}: ${reason.trim()}`,
        },
      ],
    });
    return { draft: updated, rulebook: learned };
  }

  private async requireDraft(draftId: string): Promise<Draft> {
    const draft = await this.memory.getDraft(draftId);
    if (!draft) throw new MotifvoxError("draft_not_found", `No draft with id ${draftId}.`);
    return draft;
  }

  private async requireRulebook(brandId: string): Promise<VoiceRulebook> {
    const rulebook = await this.memory.getRulebook(brandId);
    if (!rulebook) {
      throw new MotifvoxError("needs_onboarding", `Onboard ${brandId} before reviewing drafts.`);
    }
    return rulebook;
  }

  private stamp(draft: Draft, patch: Partial<Draft>): Draft {
    return { ...draft, ...patch, updatedAt: this.now().toISOString() };
  }

  private async log(
    draft: Draft,
    action: ApprovalLogEntry["action"],
    extra: Omit<ApprovalLogEntry, "id" | "brandId" | "draftId" | "action" | "at">,
  ): Promise<void> {
    await this.memory.appendLog({
      id: createId("log"),
      brandId: draft.brandId,
      draftId: draft.id,
      action,
      at: draft.updatedAt,
      ...extra,
    });
  }
}
