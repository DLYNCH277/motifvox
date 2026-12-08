import { assertBrandId, assertRulebookVersion, MotifvoxError } from "../errors.js";
import { jsonRecord } from "../text.js";
import type {
  ApprovalLogEntry,
  CommitInput,
  Draft,
  DraftStatus,
  ListenSnapshot,
  MemoryAdapter,
  PostOutcome,
  PrepareInput,
  PreparedContext,
  RememberInput,
  StoredMemory,
  VoiceRulebook,
} from "../types.js";
import type { McpTransport } from "./mcp.js";

export interface TeamSharedOptions {
  namespace?: string;
  github?: string;
  repo?: string;
  agent?: string;
  /** When set, approving a draft can open an external_send gate. The gate does not post. */
  workParentId?: string;
}

interface BrandIndex {
  brandId: string;
  rulebookVersions: number[];
  draftIds: string[];
  outcomeIds: string[];
  logIds: string[];
  listenIds: string[];
}

/**
 * TeamShared MCP implementation of the memory adapter.
 *
 * Structured records are written with memory_remember and read back with
 * memory_recall. A local adapter is the working copy so drafts and rulebook
 * versions stay addressable between calls. context_prepare runs before a
 * turn and context_commit runs after it.
 *
 * This adapter never posts. requestExternalSendApproval only opens a gate.
 * declineReview can reject or skip a TeamShared review. It cannot accept one,
 * because accepting a held action can perform that action.
 */
export class TeamSharedMemory implements MemoryAdapter {
  private readonly indexes = new Map<string, BrandIndex>();
  private remoteSessionId: string | undefined;

  constructor(
    private readonly local: MemoryAdapter,
    private readonly mcp: McpTransport,
    private readonly options: TeamSharedOptions = {},
  ) {}

  async prepare(input: PrepareInput): Promise<PreparedContext> {
    await this.getRulebook(input.brandId);
    const local = await this.local.prepare(input);
    const remote = await this.mcp.callTool("context_prepare", {
      prompt: input.prompt,
      enrich: true,
      append_session: true,
      ...(input.tokenBudget ? { token_budget: input.tokenBudget } : {}),
      ...(this.options.repo ? { repo: this.options.repo } : {}),
      ...(this.options.github ? { github: this.options.github } : {}),
    });
    const sessionId = stringField(remote, ["session_id", "sessionId"]);
    if (sessionId) this.remoteSessionId = sessionId;
    const remoteContext = stringField(remote, ["additional_context", "additionalContext"]) ?? "";
    const skills = await this.loadSkills(input.brandId);
    const additionalContext = [remoteContext, skills.join("\n\n"), local.additionalContext]
      .filter((part) => part.trim().length > 0)
      .join("\n\n");
    return { ...local, additionalContext };
  }

  async commit(input: CommitInput): Promise<void> {
    await this.mcp.callTool("context_commit", {
      summary: input.summary,
      close: false,
      ...(this.remoteSessionId ? { session_id: this.remoteSessionId } : {}),
      ...(input.facts && input.facts.length > 0 ? { facts: input.facts } : {}),
      ...this.scope(),
    });
    await this.local.commit(input);
  }

  async remember(input: RememberInput): Promise<void> {
    assertBrandId(input.brandId);
    await this.mcp.callTool("memory_remember", {
      content: input.content,
      kind: input.kind ?? "note",
      ...(input.subject ? { subject: input.subject } : {}),
      tags: input.tags ?? ["motifvox", `brand:${input.brandId}`],
      ...this.scope(),
    });
    await this.local.remember(input);
  }

  async recall(input: { brandId: string; query?: string; limit?: number }): Promise<StoredMemory[]> {
    return this.local.recall(input);
  }

  async saveRulebook(rulebook: VoiceRulebook): Promise<void> {
    assertRulebookVersion(rulebook.version);
    await this.local.saveRulebook(rulebook);
    try {
      await this.mirrorRulebook(rulebook);
    } catch (error) {
      await this.local.deleteRulebook(rulebook.brandId, rulebook.version);
      throw error;
    }
  }

  async deleteRulebook(brandId: string, version: number): Promise<void> {
    await this.local.deleteRulebook(brandId, version);
  }

  async getRulebook(brandId: string, version?: number): Promise<VoiceRulebook | null> {
    assertBrandId(brandId);
    if (version !== undefined) assertRulebookVersion(version);
    const cached = await this.local.getRulebook(brandId, version);
    const subject =
      version === undefined
        ? `motifvox:rulebook:${brandId}:latest`
        : `motifvox:rulebook:${brandId}:v${version}`;
    const remote = asRulebook(await this.pullJson<unknown>(subject), brandId, version);
    if (version !== undefined) {
      if (cached) return cached;
      if (!remote) return null;
      await this.local.saveRulebook(remote);
      return remote;
    }
    if (remote && (!cached || remote.version > cached.version)) {
      try {
        await this.local.saveRulebook(remote);
      } catch (error) {
        if (!(error instanceof MotifvoxError) || error.code !== "version_conflict") throw error;
      }
      return remote;
    }
    return cached;
  }

  async listRulebooks(brandId: string): Promise<VoiceRulebook[]> {
    const local = [...(await this.local.listRulebooks(brandId))];
    const known = new Set(local.map((rulebook) => rulebook.version));
    const index = await this.readIndex(brandId, true);
    for (const version of index.rulebookVersions) {
      if (!Number.isSafeInteger(version) || known.has(version)) continue;
      const rulebook = await this.getRulebook(brandId, version);
      if (rulebook) {
        local.push(rulebook);
        known.add(rulebook.version);
      }
    }
    return local.sort((a, b) => a.version - b.version);
  }

  async saveDraft(draft: Draft, options?: { ifUpdatedAt?: string }): Promise<void> {
    const previous = await this.local.getDraft(draft.id);
    await this.local.saveDraft(draft, options);
    try {
      await this.rememberRecord(
        draft.brandId,
        `motifvox:draft:${draft.id}`,
        `Motifvox draft ${draft.id} (${draft.status}, not posted)`,
        draft,
      );
      await this.updateIndex(draft.brandId, (index) => {
        if (!index.draftIds.includes(draft.id)) index.draftIds.push(draft.id);
      });
    } catch (error) {
      await this.local.deleteDraft(draft.id);
      if (previous) await this.local.saveDraft(previous);
      throw error;
    }
  }

  async deleteDraft(id: string): Promise<void> {
    await this.local.deleteDraft(id);
  }

  async getDraft(id: string): Promise<Draft | null> {
    const cached = await this.local.getDraft(id);
    if (cached) return cached;
    const draft = await this.pullJson<Draft>(`motifvox:draft:${id}`);
    if (!draft || draft.id !== id || !Array.isArray(draft.posts)) return null;
    await this.local.saveDraft(draft);
    return draft;
  }

  async listDrafts(brandId: string, status?: DraftStatus): Promise<Draft[]> {
    const index = await this.readIndex(brandId, true);
    for (const id of index.draftIds) {
      if (typeof id !== "string" || !id) continue;
      if (await this.local.getDraft(id)) continue;
      await this.getDraft(id);
    }
    return this.local.listDrafts(brandId, status);
  }

  async saveListen(snapshot: ListenSnapshot): Promise<void> {
    await this.local.saveListen(snapshot);
    await this.rememberRecord(
      snapshot.brandId,
      `motifvox:listen:${snapshot.id}`,
      `Motifvox listen ${snapshot.id}`,
      snapshot,
    );
    await this.updateIndex(snapshot.brandId, (index) => {
      if (!index.listenIds.includes(snapshot.id)) index.listenIds.push(snapshot.id);
    });
  }

  async getLatestListen(brandId: string): Promise<ListenSnapshot | null> {
    const cached = await this.local.getLatestListen(brandId);
    if (cached) return cached;
    const index = await this.readIndex(brandId);
    const id = index.listenIds[index.listenIds.length - 1];
    if (!id) return null;
    const snapshot = await this.pullJson<ListenSnapshot>(`motifvox:listen:${id}`);
    if (snapshot) await this.local.saveListen(snapshot);
    return snapshot;
  }

  async appendLog(entry: ApprovalLogEntry): Promise<void> {
    await this.local.appendLog(entry);
    await this.rememberRecord(entry.brandId, `motifvox:log:${entry.id}`, `Motifvox review ${entry.action}`, entry);
    await this.updateIndex(entry.brandId, (index) => {
      if (!index.logIds.includes(entry.id)) index.logIds.push(entry.id);
    });
  }

  async listLog(brandId: string): Promise<ApprovalLogEntry[]> {
    const cached = await this.local.listLog(brandId);
    if (cached.length > 0) return cached;
    const index = await this.readIndex(brandId);
    const entries: ApprovalLogEntry[] = [];
    for (const id of index.logIds) {
      const entry = await this.pullJson<ApprovalLogEntry>(`motifvox:log:${id}`);
      if (entry) {
        await this.local.appendLog(entry);
        entries.push(entry);
      }
    }
    return entries;
  }

  async saveOutcome(outcome: PostOutcome): Promise<void> {
    await this.local.saveOutcome(outcome);
    await this.rememberRecord(
      outcome.brandId,
      `motifvox:outcome:${outcome.id}`,
      `Motifvox outcome for ${outcome.angle}`,
      outcome,
    );
    await this.updateIndex(outcome.brandId, (index) => {
      if (!index.outcomeIds.includes(outcome.id)) index.outcomeIds.push(outcome.id);
    });
  }

  async listOutcomes(brandId: string): Promise<PostOutcome[]> {
    const cached = await this.local.listOutcomes(brandId);
    if (cached.length > 0) return cached;
    const index = await this.readIndex(brandId);
    const outcomes: PostOutcome[] = [];
    for (const id of index.outcomeIds) {
      const outcome = await this.pullJson<PostOutcome>(`motifvox:outcome:${id}`);
      if (outcome) {
        await this.local.saveOutcome(outcome);
        outcomes.push(outcome);
      }
    }
    return outcomes;
  }

  close(): void {
    this.local.close();
  }

  /** Opens a human gate. Does not send, publish, or post. */
  async requestExternalSendApproval(draft: Draft): Promise<{ requested: boolean; reason?: string }> {
    if (!this.options.workParentId) {
      return {
        requested: false,
        reason: "MOTIFVOX_WORK_PARENT_ID is unset, so no TeamShared gate was opened.",
      };
    }
    await this.mcp.callTool("request_gated_approval", {
      parent_id: this.options.workParentId,
      gate: "external_send",
      title: `Ready to post: ${draft.angle}`,
      description_md: [
        "Motifvox marked this draft ready-to-post.",
        "Phase 1 does not post it. A person posts by hand if they still want to.",
        "",
        draft.posts.map((post, index) => `${index + 1}. ${post}`).join("\n\n"),
      ].join("\n"),
      ...this.agentOnly(),
    });
    return { requested: true };
  }

  /**
   * Reject or skip a TeamShared review. Accept is intentionally unsupported:
   * accepting a gated action can run the held tool call.
   */
  async declineReview(reviewId: string, decision: string, note?: string): Promise<unknown> {
    if (decision !== "reject" && decision !== "skip") {
      throw new MotifvoxError(
        "no_auto_publish",
        "Phase 1 does not accept TeamShared reviews, because accept can run a held action.",
      );
    }
    return this.mcp.callTool("review_decide", {
      review_id: reviewId,
      decision,
      ...(note ? { note } : {}),
    });
  }

  async registerAgent(input?: { slug?: string; displayName?: string; personaMd?: string }): Promise<unknown> {
    return this.mcp.callTool("agent_create", {
      slug: input?.slug ?? "motifvox",
      display_name: input?.displayName ?? "Motifvox",
      kind: "specialist",
      persona_md:
        input?.personaMd ??
        "Voice-first marketing assistant. Keep the voice rulebook, draft posts, and never publish. A human marks drafts ready-to-post.",
      tool_patterns: ["memory_*", "context_*", "review_list"],
      ...this.agentOnly(),
    });
  }

  async getSkill(name: string): Promise<unknown> {
    return this.mcp.callTool("memory_skill_get", { name });
  }

  private async loadSkills(brandId: string): Promise<string[]> {
    const names = [`motifvox-voice-${brandId}`, "motifvox-voice"];
    const texts: string[] = [];
    for (const name of names) {
      try {
        const skill = await this.getSkill(name);
        const text = skillText(skill);
        if (text) texts.push(text);
      } catch (error) {
        if (!isMissingSkill(error)) throw error;
      }
    }
    return texts;
  }

  private async rememberRecord(
    brandId: string,
    subject: string,
    title: string,
    value: unknown,
    kind: RememberInput["kind"] = "note",
  ): Promise<void> {
    await this.remember({
      brandId,
      kind,
      subject,
      tags: ["motifvox", `brand:${brandId}`, subject.split(":")[1] ?? "record"],
      content: `${title}\n${JSON.stringify(value)}`,
    });
  }

  private async mirrorRulebook(rulebook: VoiceRulebook): Promise<void> {
    const title = `Motifvox voice rulebook ${rulebook.brandId} v${rulebook.version}`;
    await this.rememberRecord(
      rulebook.brandId,
      `motifvox:rulebook:${rulebook.brandId}:v${rulebook.version}`,
      title,
      rulebook,
      "preference",
    );
    const highest = await this.local.getRulebook(rulebook.brandId);
    if (highest && highest.version === rulebook.version) {
      await this.rememberRecord(
        rulebook.brandId,
        `motifvox:rulebook:${rulebook.brandId}:latest`,
        title,
        rulebook,
        "preference",
      );
    }
    await this.updateIndex(rulebook.brandId, (index) => {
      if (!index.rulebookVersions.includes(rulebook.version)) index.rulebookVersions.push(rulebook.version);
    });
  }

  private async readIndex(brandId: string, refresh = false): Promise<BrandIndex> {
    if (!refresh) {
      const cached = this.indexes.get(brandId);
      if (cached) return cached;
    }
    const pulled = await this.pullJson<BrandIndex>(`motifvox:index:${brandId}`);
    const index = unionIndex(emptyIndex(brandId), this.indexes.get(brandId), pulled);
    this.indexes.set(brandId, index);
    return index;
  }

  private async updateIndex(brandId: string, mutate: (index: BrandIndex) => void): Promise<void> {
    const current = await this.readIndex(brandId, true);
    mutate(current);
    const again = await this.pullJson<BrandIndex>(`motifvox:index:${brandId}`);
    const merged = unionIndex(current, again);
    this.indexes.set(brandId, merged);
    await this.rememberRecord(brandId, `motifvox:index:${brandId}`, `Motifvox index for ${brandId}`, merged);
  }

  private async pullJson<T>(subject: string): Promise<T | null> {
    const result = await this.mcp.callTool("memory_recall", {
      query: subject,
      k: 5,
      detail: "full",
      filters: { subject },
      ...(this.options.repo ? { repo: this.options.repo } : {}),
      ...(this.options.github ? { github: this.options.github } : {}),
    });
    const records = extractRecords(result);
    const match = records.find((record) => record.subject === subject);
    if (!match?.content) return null;
    return parseStoredJson<T>(match.content);
  }

  private scope(): Record<string, string> {
    return {
      ...(this.options.namespace ? { namespace: this.options.namespace } : {}),
      ...(this.options.github ? { github: this.options.github } : {}),
      ...(this.options.repo ? { repo: this.options.repo } : {}),
      ...(this.options.agent ? { agent: this.options.agent } : {}),
    };
  }

  private agentOnly(): Record<string, string> {
    return this.options.agent ? { agent: this.options.agent } : {};
  }
}

export function isTeamSharedMemory(memory: MemoryAdapter): memory is TeamSharedMemory {
  return memory instanceof TeamSharedMemory;
}

function asRulebook(value: unknown, brandId: string, version?: number): VoiceRulebook | null {
  if (!value || typeof value !== "object") return null;
  const rulebook = value as VoiceRulebook;
  if (rulebook.brandId !== brandId || typeof rulebook.audience !== "string" || !Array.isArray(rulebook.rules)) {
    return null;
  }
  if (!Number.isSafeInteger(rulebook.version) || rulebook.version < 1) return null;
  if (version !== undefined && rulebook.version !== version) return null;
  return rulebook;
}

function unionIndex(...parts: (BrandIndex | null | undefined)[]): BrandIndex {
  const brandId = parts.find((part) => part?.brandId)?.brandId ?? "";
  const versions = new Set<number>();
  const draftIds = new Set<string>();
  const outcomeIds = new Set<string>();
  const logIds = new Set<string>();
  const listenIds = new Set<string>();
  for (const part of parts) {
    if (!part) continue;
    for (const version of part.rulebookVersions ?? []) {
      if (Number.isSafeInteger(version) && version >= 1) versions.add(version);
    }
    for (const id of part.draftIds ?? []) if (typeof id === "string" && id) draftIds.add(id);
    for (const id of part.outcomeIds ?? []) if (typeof id === "string" && id) outcomeIds.add(id);
    for (const id of part.logIds ?? []) if (typeof id === "string" && id) logIds.add(id);
    for (const id of part.listenIds ?? []) if (typeof id === "string" && id) listenIds.add(id);
  }
  return {
    brandId,
    rulebookVersions: [...versions].sort((a, b) => a - b),
    draftIds: [...draftIds],
    outcomeIds: [...outcomeIds],
    logIds: [...logIds],
    listenIds: [...listenIds],
  };
}

function emptyIndex(brandId: string): BrandIndex {
  return {
    brandId,
    rulebookVersions: [],
    draftIds: [],
    outcomeIds: [],
    logIds: [],
    listenIds: [],
  };
}

function stringField(value: unknown, keys: string[]): string | undefined {
  const record = jsonRecord(value);
  if (!record) return undefined;
  for (const key of keys) {
    const found = record[key];
    if (typeof found === "string" && found.length > 0) return found;
  }
  return undefined;
}

function skillText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  const record = jsonRecord(value);
  if (!record) return undefined;
  for (const key of ["body", "content", "instructions", "markdown", "text", "skill_md"]) {
    if (typeof record[key] === "string") return record[key];
  }
  if (record.skill) return skillText(record.skill);
  return undefined;
}

function isMissingSkill(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /not found|unknown skill|no such skill|404/i.test(message);
}

function extractRecords(result: unknown): { subject?: string; content?: string }[] {
  const record = jsonRecord(result);
  if (!record) return [];
  const records = record.records ?? record.results ?? record.hits;
  if (!Array.isArray(records)) {
    if (typeof record.content === "string") {
      return [
        {
          ...(typeof record.subject === "string" ? { subject: record.subject } : {}),
          content: record.content,
        },
      ];
    }
    return [];
  }
  return records.flatMap((item) => {
    const row = jsonRecord(item);
    if (!row) return [];
    const content = typeof row.content === "string" ? row.content : undefined;
    if (!content) return [];
    return [
      {
        ...(typeof row.subject === "string" ? { subject: row.subject } : {}),
        content,
      },
    ];
  });
}

function parseStoredJson<T>(content: string): T | null {
  const start = content.indexOf("{");
  const end = content.lastIndexOf("}");
  if (start < 0 || end < start) return null;
  try {
    return JSON.parse(content.slice(start, end + 1)) as T;
  } catch (error) {
    throw new MotifvoxError("corrupt_record", "TeamShared returned a record that was not JSON.", {
      cause: error,
    });
  }
}
