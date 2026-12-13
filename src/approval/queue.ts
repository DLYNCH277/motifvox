import { assertBrandId, MotifvoxError } from "../errors.js";
import { createId } from "../ids.js";
import type { ApprovalLogEntry, Draft, DraftStatus, MemoryAdapter, VoiceRulebook } from "../types.js";
import type { RejectionTag } from "../craft/craft.js";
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
    if (draft.status === "approved" && draft.readyToPost) {
      if (await this.hasLog(draft, "approve")) return draft;
      await this.log(draft, "approve", { readyToPost: true, ...(note ? { note } : {}) });
      await this.commitApproval(draft, `Approved draft ${draft.id} as ready-to-post. It was not posted.`);
      return draft;
    }

    const readAt = draft.updatedAt;
    const updated = this.stamp(draft, {
      status: "approved",
      readyToPost: true,
    });
    await this.memory.saveDraft(updated, { ifUpdatedAt: readAt });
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
    const learned = await this.saveLearned(await this.requireRulebook(draft.brandId), (current) =>
      learnFromEdit(
        current,
        { draftId: draft.id, angle: draft.angle, before: draft.posts, after: cleaned },
        this.now(),
      ),
    );

    const readAt = draft.updatedAt;
    const updated = this.stamp(draft, {
      posts: cleaned,
      kind: cleaned.length > 1 ? "thread" : "post",
      lint: lintPosts(cleaned, learned),
      status: "pending",
      readyToPost: false,
      rulebookVersion: learned.version,
    });
    await this.memory.saveDraft(updated, { ifUpdatedAt: readAt });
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
          kind: "note",
          subject: `motifvox voice ${updated.brandId}`,
          tags: ["motifvox", "voice", "edit", `brand:${updated.brandId}`],
          content: `Edit on ${updated.id} moved the rulebook to v${learned.version}.`,
        },
      ],
    });
    return { draft: updated, rulebook: learned };
  }

  async reject(draftId: string, reason: string, tag?: RejectionTag): Promise<{ draft: Draft; rulebook: VoiceRulebook }> {
    const draft = await this.requireDraft(draftId);
    if (draft.status === "approved") {
      throw new MotifvoxError("invalid_transition", "An approved draft stays ready-to-post. Draft a replacement instead of rejecting it.");
    }
    if (draft.status === "rejected") {
      throw new MotifvoxError("invalid_transition", "This draft is already rejected.");
    }
    const learned = await this.saveLearned(await this.requireRulebook(draft.brandId), (current) =>
      learnFromRejection(current, { draftId: draft.id, angle: draft.angle, reason, ...(tag ? { tag } : {}) }, this.now()),
    );
    const readAt = draft.updatedAt;
    const updated = this.stamp(draft, {
      status: "rejected",
      readyToPost: false,
      rejectionReason: reason.trim(),
      rulebookVersion: learned.version,
    });
    await this.memory.saveDraft(updated, { ifUpdatedAt: readAt });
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
          kind: "note",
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

  private async saveLearned(
    current: VoiceRulebook,
    apply: (rulebook: VoiceRulebook) => VoiceRulebook,
  ): Promise<VoiceRulebook> {
    let base = current;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const learned = apply(base);
      if (learned === base) return base;
      try {
        await this.memory.saveRulebook(learned);
        return learned;
      } catch (error) {
        if (!(error instanceof MotifvoxError) || error.code !== "version_conflict" || attempt === 2) {
          throw error;
        }
        base = await this.requireRulebook(base.brandId);
      }
    }
    throw new MotifvoxError("version_conflict", "Could not save the rulebook.");
  }

  private async hasLog(draft: Draft, action: ApprovalLogEntry["action"]): Promise<boolean> {
    const entries = await this.memory.listLog(draft.brandId);
    return entries.some((entry) => entry.draftId === draft.id && entry.action === action);
  }

  private async commitApproval(draft: Draft, summary: string): Promise<void> {
    await this.memory.commit({
      brandId: draft.brandId,
      summary,
      facts: [
        {
          kind: "event",
          subject: `motifvox approval ${draft.id}`,
          tags: ["motifvox", "approval", `brand:${draft.brandId}`],
          content: `Draft ${draft.id} for "${draft.angle}" is ready-to-post. Phase 1 does not publish it.`,
        },
      ],
    });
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
