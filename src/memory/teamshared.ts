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
 * Write policy: remote first, then the local working copy. A failed MCP call
 * leaves SQLite unchanged, so this data directory cannot show a turn that a
 * cold directory cannot reload. If the local write fails after TeamShared
 * accepted it, the next read loads the remote record back. That is the safer
 * failure: the durable copy exists, and the working copy can be rebuilt.
 *
 * Reads merge the working copy with TeamShared. A newer `updatedAt` wins for
 * drafts. Rulebook versions are immutable, so a higher version wins. Listings
 * combine the brand index with records recalled by tag, so an index write
 * that drops an id does not hide the record.
 *
 * context_prepare runs before a turn and context_commit runs after it.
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
    const rulebookFromRemote = await this.getRulebook(input.brandId);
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
    const rulebook =
      rulebookFromRemote && (!local.rulebook || rulebookFromRemote.version >= local.rulebook.version)
        ? rulebookFromRemote
        : local.rulebook;
    return { ...local, ...(rulebook ? { rulebook } : {}), additionalContext };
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
    const existing = await this.local.getRulebook(rulebook.brandId, rulebook.version);
    if (existing) {
      if (JSON.stringify(existing) === JSON.stringify(rulebook)) return;
      throw new MotifvoxError(
        "version_conflict",
        `Rulebook ${rulebook.brandId} version ${rulebook.version} already exists.`,
      );
    }
    await this.mirrorRulebook(rulebook);
    await this.local.saveRulebook(rulebook);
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
    const versions = new Set(index.rulebookVersions);
    for (const value of await this.pullTagged(brandId, "rulebook")) {
      const found = asRulebook(value, brandId);
      if (found) versions.add(found.version);
    }
    for (const version of versions) {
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
    const current = await this.local.getDraft(draft.id);
    if (options?.ifUpdatedAt && (!current || current.updatedAt !== options.ifUpdatedAt)) {
      throw new MotifvoxError("draft_conflict", `Draft ${draft.id} changed since it was read.`);
    }
    await this.rememberRecord(
      draft.brandId,
      `motifvox:draft:${draft.id}`,
      `Motifvox draft ${draft.id} (${draft.status}, not posted)`,
      draft,
    );
    await this.updateIndex(draft.brandId, (index) => {
      if (!index.draftIds.includes(draft.id)) index.draftIds.push(draft.id);
    });
    await this.local.saveDraft(draft, options);
  }

  async deleteDraft(id: string): Promise<void> {
    await this.local.deleteDraft(id);
  }

  async getDraft(id: string): Promise<Draft | null> {
    const cached = await this.local.getDraft(id);
    const remote = asDraft(await this.pullJson<unknown>(`motifvox:draft:${id}`), undefined);
    if (!remote || remote.id !== id) return cached;
    if (!cached || isNewer(remote.updatedAt, cached.updatedAt)) {
      await this.local.saveDraft(remote);
      return remote;
    }
    return cached;
  }

  async listDrafts(brandId: string, status?: DraftStatus): Promise<Draft[]> {
    const ids = new Set((await this.local.listDrafts(brandId)).map((draft) => draft.id));
    const index = await this.readIndex(brandId, true);
    for (const id of index.draftIds) if (typeof id === "string" && id) ids.add(id);
    for (const value of await this.pullTagged(brandId, "draft")) {
      const draft = asDraft(value, brandId);
      if (draft) ids.add(draft.id);
    }
    for (const id of ids) await this.getDraft(id);
    return this.local.listDrafts(brandId, status);
  }

  async saveListen(snapshot: ListenSnapshot): Promise<void> {
    await this.rememberRecord(
      snapshot.brandId,
      `motifvox:listen:${snapshot.id}`,
      `Motifvox listen ${snapshot.id}`,
      snapshot,
    );
    await this.updateIndex(snapshot.brandId, (index) => {
      if (!index.listenIds.includes(snapshot.id)) index.listenIds.push(snapshot.id);
    });
    await this.local.saveListen(snapshot);
  }

  async getLatestListen(brandId: string): Promise<ListenSnapshot | null> {
    const ids = new Set<string>();
    const index = await this.readIndex(brandId, true);
    for (const id of index.listenIds) if (typeof id === "string" && id) ids.add(id);
    for (const value of await this.pullTagged(brandId, "listen")) {
      const snapshot = asListen(value, brandId);
      if (snapshot) ids.add(snapshot.id);
    }
    for (const id of ids) {
      const remote = asListen(await this.pullJson<unknown>(`motifvox:listen:${id}`), brandId);
      if (!remote || remote.id !== id) continue;
      await this.insertListen(remote);
    }
    return this.local.getLatestListen(brandId);
  }

  async appendLog(entry: ApprovalLogEntry): Promise<void> {
    await this.rememberRecord(entry.brandId, `motifvox:log:${entry.id}`, `Motifvox review ${entry.action}`, entry);
    await this.updateIndex(entry.brandId, (index) => {
      if (!index.logIds.includes(entry.id)) index.logIds.push(entry.id);
    });
    await this.local.appendLog(entry);
  }

  async listLog(brandId: string): Promise<ApprovalLogEntry[]> {
    const known = new Set((await this.local.listLog(brandId)).map((entry) => entry.id));
    const index = await this.readIndex(brandId, true);
    const ids = new Set<string>(index.logIds.filter((id): id is string => typeof id === "string" && id.length > 0));
    for (const value of await this.pullTagged(brandId, "log")) {
      const entry = asLog(value, brandId);
      if (entry) ids.add(entry.id);
    }
    for (const id of ids) {
      if (known.has(id)) continue;
      const entry = asLog(await this.pullJson<unknown>(`motifvox:log:${id}`), brandId);
      if (!entry || entry.id !== id) continue;
      await this.local.appendLog(entry);
    }
    return this.local.listLog(brandId);
  }

  async saveOutcome(outcome: PostOutcome): Promise<void> {
    await this.rememberRecord(
      outcome.brandId,
      `motifvox:outcome:${outcome.id}`,
      `Motifvox outcome for ${outcome.angle}`,
      outcome,
    );
    await this.updateIndex(outcome.brandId, (index) => {
      if (!index.outcomeIds.includes(outcome.id)) index.outcomeIds.push(outcome.id);
    });
    await this.local.saveOutcome(outcome);
  }

  async listOutcomes(brandId: string): Promise<PostOutcome[]> {
    const known = new Set((await this.local.listOutcomes(brandId)).map((outcome) => outcome.id));
    const index = await this.readIndex(brandId, true);
    const ids = new Set<string>(index.outcomeIds.filter((id): id is string => typeof id === "string" && id.length > 0));
    for (const value of await this.pullTagged(brandId, "outcome")) {
      const outcome = asOutcome(value, brandId);
      if (outcome) ids.add(outcome.id);
    }
    for (const id of ids) {
      if (known.has(id)) continue;
      const outcome = asOutcome(await this.pullJson<unknown>(`motifvox:outcome:${id}`), brandId);
      if (!outcome || outcome.id !== id) continue;
      await this.local.saveOutcome(outcome);
    }
    return this.local.listOutcomes(brandId);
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
    if (!highest || rulebook.version >= highest.version) {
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

  private async insertListen(snapshot: ListenSnapshot): Promise<void> {
    const latest = await this.local.getLatestListen(snapshot.brandId);
    if (latest?.id === snapshot.id) return;
    try {
      await this.local.saveListen(snapshot);
    } catch (error) {
      if (!isUniqueConstraint(error)) throw error;
    }
  }

  private async pullTagged(brandId: string, kind: string): Promise<unknown[]> {
    const result = await this.mcp.callTool("memory_recall", {
      query: `motifvox ${kind} ${brandId}`,
      k: 20,
      detail: "full",
      filters: { tags: ["motifvox", `brand:${brandId}`, kind] },
      ...(this.options.repo ? { repo: this.options.repo } : {}),
      ...(this.options.github ? { github: this.options.github } : {}),
    });
    const values: unknown[] = [];
    for (const record of extractRecords(result)) {
      if (record.subject && !record.subject.startsWith(`motifvox:${kind}:`)) continue;
      if (!record.content) continue;
      const parsed = parseStoredJson<unknown>(record.content);
      if (parsed) values.push(parsed);
    }
    return values;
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

function isNewer(remoteAt: string | undefined, localAt: string | undefined): boolean {
  if (!remoteAt) return false;
  if (!localAt) return true;
  return remoteAt > localAt;
}

function isUniqueConstraint(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /UNIQUE constraint failed/i.test(message);
}

function asDraft(value: unknown, brandId: string | undefined): Draft | null {
  if (!value || typeof value !== "object") return null;
  const draft = value as Draft;
  if (typeof draft.id !== "string" || !Array.isArray(draft.posts) || typeof draft.updatedAt !== "string") return null;
  if (brandId !== undefined && draft.brandId !== brandId) return null;
  return draft;
}

function asListen(value: unknown, brandId: string): ListenSnapshot | null {
  if (!value || typeof value !== "object") return null;
  const snapshot = value as ListenSnapshot;
  if (snapshot.brandId !== brandId || typeof snapshot.id !== "string" || typeof snapshot.capturedAt !== "string") {
    return null;
  }
  return snapshot;
}

function asLog(value: unknown, brandId: string): ApprovalLogEntry | null {
  if (!value || typeof value !== "object") return null;
  const entry = value as ApprovalLogEntry;
  if (entry.brandId !== brandId || typeof entry.id !== "string" || typeof entry.draftId !== "string") return null;
  return entry;
}

function asOutcome(value: unknown, brandId: string): PostOutcome | null {
  if (!value || typeof value !== "object") return null;
  const outcome = value as PostOutcome;
  if (outcome.brandId !== brandId || typeof outcome.id !== "string" || typeof outcome.draftId !== "string") return null;
  return outcome;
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
