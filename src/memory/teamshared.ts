import { assertBrandId, assertRulebookVersion, MotifvoxError } from "../errors.js";
import { createId } from "../ids.js";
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
 * TeamShared is the only store. Records are addressed by subject
 * (`motifvox:draft:<id>`, `motifvox:rulebook:<brand>:v<n>`, `:latest`) and
 * tagged `motifvox`, `brand:<id>`, and the record kind. Subjects and tags are
 * stored in lowercase. Recall has no pages: each call asks for a large `k`.
 * A second write with the same subject supersedes the first. A brand index
 * is a hint; listings also recall by tag so a dropped index id is still found.
 *
 * Writes call TeamShared before anything else. If the call fails, nothing
 * has been stored. There is no local database.
 *
 * This adapter never posts. requestExternalSendApproval only opens a gate.
 * declineReview refuses accept, because accept can run a held action.
 */
export class TeamSharedMemory implements MemoryAdapter {
  private readonly indexes = new Map<string, BrandIndex>();
  private remoteSessionId: string | undefined;
  private checkedSessionId: string | undefined;
  private ready = false;

  constructor(
    private readonly mcp: McpTransport,
    private readonly options: TeamSharedOptions = {},
  ) {}

  async connect(): Promise<void> {
    if (this.ready) return;
    try {
      if (this.mcp.connect) await this.mcp.connect();
    } catch (error) {
      throw new MotifvoxError(
        "teamshared_unreachable",
        "TeamShared can't be reached. Check TEAMSHARED_MCP_URL and TEAMSHARED_API_KEY. Nothing was written.",
        { cause: error },
      );
    }
    this.ready = true;
  }

  async prepare(input: PrepareInput): Promise<PreparedContext> {
    await this.gate();
    assertBrandId(input.brandId);
    const rulebook = await this.getRulebook(input.brandId);
    const listen = await this.getLatestListen(input.brandId);
    const themes = listen?.themes ?? [];
    const recentOutcomes = (await this.listOutcomes(input.brandId)).slice(0, 8);
    const memories = await this.recall({ brandId: input.brandId, limit: 6 });
    const lines = [
      rulebook
        ? `Voice v${rulebook.version}. Audience: ${rulebook.audience}. Offer: ${rulebook.offer}. Banned: ${[...rulebook.bannedWords, ...rulebook.bannedPhrases].join(", ") || "none"}.`
        : "No voice rulebook yet.",
      themes.length > 0
        ? `Recent themes: ${themes.map((theme) => `${theme.kind}:${theme.label}`).join(", ")}.`
        : "No market themes yet.",
      recentOutcomes.length > 0
        ? `Recent outcomes: ${recentOutcomes
            .map(
              (outcome) =>
                `${outcome.angle} signups=${outcome.signups ?? "not recorded"} leads=${outcome.leads ?? "not recorded"} likes=${outcome.likes ?? "not recorded"}`,
            )
            .join("; ")}.`
        : "No outcomes yet.",
      memories.length > 0 ? `Notes:\n${memories.map((memory) => memory.content).join("\n")}` : "",
    ].filter((line) => line.length > 0);
    await this.openWorkingSession(input.prompt);
    const remote = await this.mcp.callTool("context_prepare", {
      prompt: input.prompt,
      // Motifvox loads the brand itself. Enrich would pull other pillars, including work items.
      enrich: false,
      append_session: true,
      ...(this.remoteSessionId ? { session_id: this.remoteSessionId } : {}),
      ...(input.tokenBudget ? { token_budget: input.tokenBudget } : {}),
      ...(this.options.repo ? { repo: this.options.repo } : {}),
      ...(this.options.github ? { github: this.options.github } : {}),
    });
    const remoteSession = stringField(remote, ["session_id", "sessionId"]);
    if (remoteSession) this.remoteSessionId = remoteSession;
    const skills = await this.loadSkills(input.brandId);
    // context_prepare can return the org soul and notes from other work.
    // Those must not enter a brand prompt. Only this brand's Motifvox records do.
    const additionalContext = [skills.join("\n\n"), lines.join("\n")]
      .filter((part) => part.trim().length > 0)
      .join("\n\n")
      .slice(0, input.tokenBudget ?? 4000);
    return { sessionId: this.remoteSessionId ?? createId("ses"), additionalContext, rulebook, themes, recentOutcomes };
  }

  async commit(input: CommitInput): Promise<void> {
    await this.gate();
    assertBrandId(input.brandId);
    await this.ensureUsableSession();
    const facts = (input.facts ?? []).map((fact) => ({
      content: fact.content,
      kind: fact.kind ?? "note",
      ...(fact.subject ? { subject: normalizeToken(fact.subject) } : {}),
      tags: (fact.tags ?? ["motifvox", `brand:${input.brandId}`]).map((tag) => normalizeToken(tag)),
    }));
    try {
      await this.mcp.callTool("context_commit", {
        summary: input.summary,
        close: false,
        ...(this.remoteSessionId ? { session_id: this.remoteSessionId } : {}),
        ...(facts.length > 0 ? { facts } : {}),
        ...this.scope(),
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new MotifvoxError(
        "teamshared_commit",
        `TeamShared could not commit the session. Records saved before this commit are still in TeamShared. ${detail}`,
        { cause: error },
      );
    }
  }

  async remember(input: RememberInput): Promise<void> {
    await this.gate();
    await this.ensureUsableSession();
    assertBrandId(input.brandId);
    const subject = input.subject ? normalizeToken(input.subject) : undefined;
    const tags = (input.tags ?? ["motifvox", `brand:${input.brandId}`]).map((tag) => normalizeToken(tag));
    await this.mcp.callTool("memory_remember", {
      content: input.content,
      kind: input.kind ?? "note",
      ...(subject ? { subject } : {}),
      tags,
      ...this.scope(),
    });
  }

  async recall(input: { brandId: string; query?: string; limit?: number }): Promise<StoredMemory[]> {
    await this.gate();
    assertBrandId(input.brandId);
    const hits = await this.recallHits({
      query: input.query && input.query.trim().length > 0 ? input.query : `motifvox ${input.brandId}`,
      filters: { tags: ["motifvox", `brand:${input.brandId}`] },
    });
    return hits
      .filter((hit) => belongsToBrand(hit, input.brandId))
      .slice(0, input.limit ?? 50)
      .map((hit, index) => ({
        id: hit.subject ?? `mem_${index}`,
        brandId: input.brandId,
        content: hit.content,
        kind: "note" as const,
        createdAt: hit.createdAt ?? new Date(0).toISOString(),
        ...(hit.subject ? { subject: hit.subject } : {}),
        tags: hit.tags,
      }));
  }

  async saveRulebook(rulebook: VoiceRulebook): Promise<void> {
    await this.gate();
    assertBrandId(rulebook.brandId);
    assertRulebookVersion(rulebook.version);
    const subject = versionSubject(rulebook.brandId, rulebook.version);
    const existing = asRulebook(await this.pullJson<unknown>(subject), rulebook.brandId, rulebook.version);
    if (existing) {
      if (JSON.stringify(existing) === JSON.stringify(rulebook)) return;
      throw new MotifvoxError(
        "version_conflict",
        `Rulebook ${rulebook.brandId} version ${rulebook.version} already exists.`,
      );
    }
    const title = `Motifvox voice rulebook ${rulebook.brandId} v${rulebook.version}`;
    await this.rememberRecord(rulebook.brandId, subject, title, rulebook, "note");
    const highest = await this.highestRulebook(rulebook.brandId, rulebook);
    if (!highest) {
      throw new MotifvoxError(
        "teamshared_write",
        "TeamShared did not return the rulebook version that was just saved.",
      );
    }
    await this.rememberRecord(
      rulebook.brandId,
      latestSubject(rulebook.brandId),
      `Motifvox latest pointer ${rulebook.brandId}`,
      { latestVersion: highest.version, brandId: rulebook.brandId },
      "note",
    );
    await this.updateIndex(rulebook.brandId, (index) => {
      if (!index.rulebookVersions.includes(rulebook.version)) index.rulebookVersions.push(rulebook.version);
    });
  }

  /** Every version number ever stored, including merged and superseded rows. */
  async storedRulebookVersions(brandId: string): Promise<number[]> {
    await this.gate();
    assertBrandId(brandId);
    return this.knownRulebookVersions(brandId);
  }

  async getRulebook(brandId: string, version?: number): Promise<VoiceRulebook | null> {
    await this.gate();
    assertBrandId(brandId);
    if (version !== undefined) {
      assertRulebookVersion(version);
      return this.loadRulebookVersion(brandId, version);
    }
    return this.highestRulebook(brandId);
  }

  async listRulebooks(brandId: string): Promise<VoiceRulebook[]> {
    await this.gate();
    assertBrandId(brandId);
    const versions = new Set(await this.knownRulebookVersions(brandId));
    const books: VoiceRulebook[] = [];
    for (const version of [...versions].sort((a, b) => a - b)) {
      if (!Number.isSafeInteger(version) || version < 1) continue;
      const rulebook = await this.getRulebook(brandId, version);
      if (rulebook) books.push(rulebook);
    }
    return books;
  }

  async saveDraft(draft: Draft, options?: { ifUpdatedAt?: string }): Promise<void> {
    await this.gate();
    assertBrandId(draft.brandId);
    const current = await this.getDraft(draft.id);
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
  }

  async getDraft(id: string): Promise<Draft | null> {
    await this.gate();
    const draft = asDraft(await this.pullJson<unknown>(`motifvox:draft:${id}`));
    return draft && draft.id === id ? draft : null;
  }

  async listDrafts(brandId: string, status?: DraftStatus): Promise<Draft[]> {
    await this.gate();
    assertBrandId(brandId);
    const index = await this.readIndex(brandId, true);
    const byId = new Map<string, Draft>();
    for (const value of await this.pullTagged(brandId, "draft")) {
      const draft = asDraft(value, brandId);
      if (draft) byId.set(draft.id, draft);
    }
    for (const id of index.draftIds) {
      if (typeof id !== "string" || !id || byId.has(id)) continue;
      const draft = await this.getDraft(id);
      if (draft && draft.brandId === brandId) byId.set(draft.id, draft);
    }
    const drafts: Draft[] = [];
    for (const draft of byId.values()) {
      if (!status || draft.status === status) drafts.push(draft);
    }
    return drafts.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async saveListen(snapshot: ListenSnapshot): Promise<void> {
    await this.gate();
    assertBrandId(snapshot.brandId);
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
    await this.gate();
    assertBrandId(brandId);
    const ids = new Set<string>();
    const index = await this.readIndex(brandId, true);
    for (const id of index.listenIds) if (typeof id === "string" && id) ids.add(id);
    for (const value of await this.pullTagged(brandId, "listen")) {
      const snapshot = asListen(value, brandId);
      if (snapshot) ids.add(snapshot.id);
    }
    let latest: ListenSnapshot | null = null;
    for (const id of ids) {
      const snapshot = asListen(await this.pullJson<unknown>(`motifvox:listen:${id}`), brandId);
      if (!snapshot || snapshot.id !== id) continue;
      if (!latest || snapshot.capturedAt > latest.capturedAt) latest = snapshot;
    }
    return latest;
  }

  async appendLog(entry: ApprovalLogEntry): Promise<void> {
    await this.gate();
    assertBrandId(entry.brandId);
    await this.rememberRecord(entry.brandId, `motifvox:log:${entry.id}`, `Motifvox review ${entry.action}`, entry);
    await this.updateIndex(entry.brandId, (index) => {
      if (!index.logIds.includes(entry.id)) index.logIds.push(entry.id);
    });
  }

  async listLog(brandId: string): Promise<ApprovalLogEntry[]> {
    await this.gate();
    assertBrandId(brandId);
    const ids = new Set<string>();
    const index = await this.readIndex(brandId, true);
    for (const id of index.logIds) if (typeof id === "string" && id) ids.add(id);
    for (const value of await this.pullTagged(brandId, "log")) {
      const entry = asLog(value, brandId);
      if (entry) ids.add(entry.id);
    }
    const entries: ApprovalLogEntry[] = [];
    for (const id of ids) {
      const entry = asLog(await this.pullJson<unknown>(`motifvox:log:${id}`), brandId);
      if (entry && entry.id === id) entries.push(entry);
    }
    return entries.sort((a, b) => a.at.localeCompare(b.at));
  }

  async saveOutcome(outcome: PostOutcome): Promise<void> {
    await this.gate();
    assertBrandId(outcome.brandId);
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
    await this.gate();
    assertBrandId(brandId);
    const ids = new Set<string>();
    const index = await this.readIndex(brandId, true);
    for (const id of index.outcomeIds) if (typeof id === "string" && id) ids.add(id);
    for (const value of await this.pullTagged(brandId, "outcome")) {
      const outcome = asOutcome(value, brandId);
      if (outcome) ids.add(outcome.id);
    }
    const outcomes: PostOutcome[] = [];
    for (const id of ids) {
      const outcome = asOutcome(await this.pullJson<unknown>(`motifvox:outcome:${id}`), brandId);
      if (outcome && outcome.id === id) outcomes.push(outcome);
    }
    return outcomes.sort((a, b) => b.recordedAt.localeCompare(a.recordedAt));
  }

  close(): void {
    this.ready = false;
  }

  /** Opens a human gate. Does not send, publish, or post. */
  async requestExternalSendApproval(draft: Draft): Promise<{ requested: boolean; reason?: string }> {
    await this.gate();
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
   * Reject or skip a TeamShared review. Accept is refused before the tool
   * call, because accepting a gated action can run that action.
   */
  async declineReview(reviewId: string, decision: string, note?: string): Promise<unknown> {
    await this.gate();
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
    await this.gate();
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
    await this.gate();
    return this.mcp.callTool("memory_skill_get", { name });
  }

  private async gate(): Promise<void> {
    await this.connect();
  }

  private async loadSkills(brandId: string): Promise<string[]> {
    const names = [`motifvox-voice-${brandId}`, "motifvox-voice"];
    const texts: string[] = [];
    for (const name of names) {
      try {
        const skill = await this.mcp.callTool("memory_skill_get", { name });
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
      content: `subject: ${normalizeToken(subject)}\nkind: ${kind ?? "note"}\n${title}\n${JSON.stringify(value)}`,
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
    this.indexes.set(brandId, current);
    await this.rememberRecord(brandId, `motifvox:index:${brandId}`, `Motifvox index for ${brandId}`, current);
  }

  /** Highest version that is actually stored, not whatever `:latest` happens to say. */
  private async highestRulebook(brandId: string, also?: VoiceRulebook): Promise<VoiceRulebook | null> {
    const versions = [...new Set(await this.knownRulebookVersions(brandId))].sort((a, b) => b - a);
    if (also) versions.unshift(also.version);
    const unique = [...new Set(versions)];
    if (also && also.version === unique[0]) return also;
    for (const version of unique) {
      const stored = await this.loadRulebookVersion(brandId, version);
      if (stored) return stored;
    }
    return also ?? null;
  }

  private async loadRulebookVersion(brandId: string, version: number): Promise<VoiceRulebook | null> {
    const hit = await this.resolveHit(pickBest(await this.pullSubject(versionSubject(brandId, version), true)));
    if (!hit) return null;
    return asRulebook(parseStoredJson<unknown>(hit.content), brandId, version);
  }

  private async knownRulebookVersions(brandId: string): Promise<number[]> {
    const versions = new Set<number>();
    const index = await this.readIndex(brandId, true);
    for (const version of index.rulebookVersions) versions.add(version);
    const hits = await this.recallHits({
      query: `motifvox rulebook ${brandId}`,
      filters: { tags: ["motifvox", `brand:${brandId}`, "rulebook"] },
      includeSuperseded: true,
      hydrate: false,
    });
    for (const hit of hits) {
      const fromSubject = versionFromSubject(hit.subject, brandId);
      if (fromSubject) versions.add(fromSubject);
    }
    return [...versions].filter((version) => Number.isSafeInteger(version) && version >= 1);
  }

  private async pullTagged(brandId: string, kind: string): Promise<unknown[]> {
    const hits = await this.recallHits({
      query: `motifvox ${kind} ${brandId}`,
      filters: { tags: ["motifvox", `brand:${brandId}`, kind] },
    });
    const values: unknown[] = [];
    for (const hit of hits) {
      if (!belongsToBrand(hit, brandId)) continue;
      if (hit.subject && !normalizeToken(hit.subject).startsWith(`motifvox:${kind}:`)) continue;
      const parsed = parseStoredJson<unknown>(hit.content);
      if (parsed) values.push(parsed);
    }
    return values;
  }

  private async pullJson<T>(subject: string): Promise<T | null> {
    const hit = pickBest(await this.pullSubject(subject));
    if (!hit) return null;
    return parseStoredJson<T>(hit.content);
  }

  private async pullSubject(subject: string, includeSuperseded = false): Promise<RecallHit[]> {
    const wanted = normalizeToken(subject);
    const hits = await this.recallHits({
      query: wanted,
      filters: { subject: wanted },
      includeSuperseded,
    });
    return hits.filter((hit) => hit.subject !== undefined && normalizeToken(hit.subject) === wanted);
  }

  /**
   * memory_recall accepts at most 50 rows and does not page. A full page of 50
   * is a warning, not a request for a larger k. Full record text comes from memory_get.
   */
  private async recallHits(args: {
    query: string;
    filters: Record<string, unknown>;
    includeSuperseded?: boolean;
    /** False skips memory_get. Use it when only the subject is needed. */
    hydrate?: boolean;
  }): Promise<RecallHit[]> {
    const filters = normalizeFilters(args.filters);
    const result = await this.retrieveIfTruncated(
      await this.mcp.callTool("memory_recall", {
        query: args.query,
        k: RECALL_K,
        detail: "full",
        include_superseded: args.includeSuperseded === true,
        filters,
        ...(this.options.namespace ? { namespace: this.options.namespace } : {}),
      }),
    );
    if (isFilterRelaxed(result)) return [];
    const raw = extractRecords(result);
    if (raw.length === RECALL_K) {
      console.warn(
        "TeamShared recall returned 50 records, which is the maximum. Motifvox will also read the brand index. Some rows may be missing.",
      );
    }
    const hits = raw.filter((hit) => keepRecallHit(hit, filters, args.includeSuperseded === true));
    if (args.hydrate === false) return hits;
    return this.hydrate(hits);
  }

  private async retrieveIfTruncated(result: unknown): Promise<unknown> {
    const ref = compressedRef(result);
    if (!ref) return result;
    const retrieved = await this.mcp.callTool("context_retrieve", { ref });
    return unwrapRetrieved(retrieved);
  }

  /** Full text for rulebooks, drafts, listens, and the index. Recall content is capped. */
  private async hydrate(hits: RecallHit[]): Promise<RecallHit[]> {
    const ids = hits.map((hit) => hit.id).filter((id): id is string => Boolean(id));
    if (ids.length === 0) return hits;
    const loaded = await this.memoryGetByIds(ids);
    const byId = new Map(loaded.flatMap((hit) => (hit.id ? [[hit.id, hit] as const] : [])));
    return hits.map((hit) => {
      const full = hit.id ? byId.get(hit.id) : undefined;
      if (!full?.content) return hit;
      return { ...hit, ...full, content: full.content };
    });
  }

  private async memoryGetByIds(ids: string[]): Promise<RecallHit[]> {
    const unique = [...new Set(ids)];
    const found: RecallHit[] = [];
    for (let index = 0; index < unique.length; index += MEMORY_GET_BATCH) {
      const batch = unique.slice(index, index + MEMORY_GET_BATCH);
      const result = await this.retrieveIfTruncated(await this.mcp.callTool("memory_get", { ids: batch }));
      found.push(...extractRecords(result));
    }
    return found;
  }

  /** Follow merged and superseded rows to the memory that replaced them. */
  private async resolveHit(hit: RecallHit | undefined): Promise<RecallHit | undefined> {
    let current = hit;
    const seen = new Set<string>();
    for (let hop = 0; hop < 4 && current; hop += 1) {
      if (!isInactive(current.rowStatus)) return current;
      const nextId = current.supersededBy;
      if (!nextId || seen.has(nextId)) return current;
      seen.add(nextId);
      const [loaded] = await this.memoryGetByIds([nextId]);
      if (!loaded) return current;
      current = loaded;
    }
    return current;
  }

  /**
   * Open a session and commit once before any brand record is written.
   * A mismatched agent fails here, not after the rulebook is already stored.
   */
  private async ensureUsableSession(): Promise<void> {
    await this.openWorkingSession("Motifvox");
    if (!this.remoteSessionId) {
      throw new MotifvoxError("teamshared_session", "TeamShared did not open a session. Nothing was written.");
    }
    if (this.checkedSessionId === this.remoteSessionId) return;
    try {
      await this.mcp.callTool("context_commit", {
        summary: "Motifvox checked that this session accepts writes. Nothing was posted.",
        close: false,
        session_id: this.remoteSessionId,
        ...this.scope(),
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.remoteSessionId = undefined;
      this.checkedSessionId = undefined;
      throw new MotifvoxError(
        "teamshared_session",
        `TeamShared rejected the session before any brand record was written. ${detail}`,
        { cause: error },
      );
    }
    this.checkedSessionId = this.remoteSessionId;
  }

  /** Open the working session before context_prepare and context_commit. */
  private async openWorkingSession(topic: string): Promise<void> {
    if (this.remoteSessionId) return;
    const opened = await this.mcp.callTool("memory_session_open", {
      topic,
      ...(this.options.agent ? { agent: this.options.agent } : {}),
      ...(this.options.repo ? { repo: this.options.repo } : {}),
      ...(this.options.github ? { github: this.options.github } : {}),
    });
    const id = stringField(opened, ["session_id", "sessionId"]);
    if (id) this.remoteSessionId = id;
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

function versionSubject(brandId: string, version: number): string {
  return `motifvox:rulebook:${brandId}:v${version}`;
}

function latestSubject(brandId: string): string {
  return `motifvox:rulebook:${brandId}:latest`;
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
  return { brandId, rulebookVersions: [], draftIds: [], outcomeIds: [], logIds: [], listenIds: [] };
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

function asDraft(value: unknown, brandId?: string): Draft | null {
  if (!value || typeof value !== "object") return null;
  const draft = value as Draft;
  if (typeof draft.id !== "string" || !Array.isArray(draft.posts) || typeof draft.updatedAt !== "string") return null;
  if (typeof draft.brandId !== "string") return null;
  if (brandId !== undefined && draft.brandId !== brandId) return null;
  return draft;
}

function asListen(value: unknown, brandId: string): ListenSnapshot | null {
  if (!value || typeof value !== "object") return null;
  const snapshot = value as ListenSnapshot;
  if (snapshot.brandId !== brandId || typeof snapshot.id !== "string" || typeof snapshot.capturedAt !== "string") {
    return null;
  }
  if (!Array.isArray(snapshot.themes)) return null;
  return snapshot;
}

function asLog(value: unknown, brandId: string): ApprovalLogEntry | null {
  if (!value || typeof value !== "object") return null;
  const entry = value as ApprovalLogEntry;
  if (entry.brandId !== brandId || typeof entry.id !== "string" || typeof entry.at !== "string") return null;
  return entry;
}

function asOutcome(value: unknown, brandId: string): PostOutcome | null {
  if (!value || typeof value !== "object") return null;
  const outcome = value as PostOutcome;
  if (outcome.brandId !== brandId || typeof outcome.id !== "string" || typeof outcome.recordedAt !== "string") {
    return null;
  }
  return outcome;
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
  return /not found|unknown skill|no such skill|no active skill named|404/i.test(message);
}

const RECALL_K = 50;
const MEMORY_GET_BATCH = 25;
const RECALL_FILTER_KEYS = new Set(["kind", "pillar", "subject", "tags", "since", "until"]);
const BRAND_PILLARS = new Set(["semantic", "episodic"]);
const BRAND_KINDS = new Set(["fact", "preference", "event", "note", "outreach"]);

interface RecallFilters {
  kind?: string;
  pillar?: string;
  subject?: string;
  tags?: string[];
}

interface RecallHit {
  id?: string;
  subject?: string;
  content: string;
  tags: string[];
  createdAt?: string;
  /** Memory row status. Missing means the server did not say, so the row is treated as active. */
  rowStatus?: string;
  pillar?: string;
  kind?: string;
  supersededBy?: string;
}

function isInactive(status: string | undefined): boolean {
  return status === "superseded" || status === "merged";
}

function versionFromSubject(subject: string | undefined, brandId: string): number | undefined {
  if (!subject) return undefined;
  const match = normalizeToken(subject).match(new RegExp(`^motifvox:rulebook:${brandId}:v(\\d+)$`));
  if (!match?.[1]) return undefined;
  const version = Number(match[1]);
  return Number.isSafeInteger(version) && version >= 1 ? version : undefined;
}

function compressedRef(result: unknown): string | undefined {
  const record = jsonRecord(result);
  const meta = jsonRecord(record?._teamshared);
  if (typeof meta?.ref === "string" && meta.ref.length > 0) return meta.ref;
  const truncated = record?.truncated;
  if (Array.isArray(truncated) && truncated.includes("records")) {
    return stringField(result, ["ref", "ccr_ref"]);
  }
  return undefined;
}

function unwrapRetrieved(retrieved: unknown): unknown {
  const record = jsonRecord(retrieved);
  if (!record || typeof record.content !== "string") return retrieved;
  const trimmed = record.content.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return retrieved;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return retrieved;
  }
}

function normalizeToken(value: string): string {
  return value.trim().toLowerCase();
}

function normalizeFilters(filters: Record<string, unknown>): RecallFilters {
  for (const key of Object.keys(filters)) {
    if (!RECALL_FILTER_KEYS.has(key)) {
      throw new MotifvoxError("invalid_filter", `TeamShared memory_recall rejects unknown filter key "${key}".`);
    }
  }
  const subject = typeof filters.subject === "string" ? normalizeToken(filters.subject) : undefined;
  const kind = typeof filters.kind === "string" ? normalizeToken(filters.kind) : undefined;
  const pillar = typeof filters.pillar === "string" ? normalizeToken(filters.pillar) : undefined;
  const tags = Array.isArray(filters.tags) ? filters.tags.map((tag) => normalizeToken(String(tag))) : undefined;
  return {
    ...(subject ? { subject } : {}),
    ...(kind ? { kind } : {}),
    ...(pillar ? { pillar } : {}),
    ...(tags ? { tags } : {}),
  };
}

function extractRecords(result: unknown): RecallHit[] {
  const record = jsonRecord(result);
  if (!record) return [];
  const records = record.records ?? record.results ?? record.hits;
  const rows = Array.isArray(records) ? records : typeof record.content === "string" ? [record] : [];
  return rows.flatMap((item) => {
    const row = jsonRecord(item);
    if (!row || typeof row.content !== "string") return [];
    const tags = Array.isArray(row.tags) ? row.tags.filter((tag): tag is string => typeof tag === "string") : [];
    return [
      {
        ...(typeof row.id === "string" ? { id: row.id } : {}),
        ...(typeof row.memory_id === "string" && typeof row.id !== "string" ? { id: row.memory_id } : {}),
        ...(typeof row.subject === "string" ? { subject: row.subject } : {}),
        content: row.content,
        tags,
        ...(typeof row.created_at === "string" ? { createdAt: row.created_at } : {}),
        ...(typeof row.status === "string" ? { rowStatus: normalizeToken(row.status) } : {}),
        ...(typeof row.pillar === "string" ? { pillar: normalizeToken(row.pillar) } : {}),
        ...(typeof row.kind === "string" ? { kind: normalizeToken(row.kind) } : {}),
        ...(typeof row.superseded_by === "string" ? { supersededBy: row.superseded_by } : {}),
      },
    ];
  });
}

function isFilterRelaxed(result: unknown): boolean {
  const record = jsonRecord(result);
  return record?.filter_relaxed === true;
}

function keepRecallHit(hit: RecallHit, filters: RecallFilters, includeSuperseded = false): boolean {
  if (!includeSuperseded && isInactive(hit.rowStatus)) return false;
  if (hit.pillar && !BRAND_PILLARS.has(hit.pillar)) return false;
  if (hit.kind && !BRAND_KINDS.has(hit.kind)) return false;
  if (filters.subject && (hit.subject === undefined || normalizeToken(hit.subject) !== filters.subject)) return false;
  if (filters.kind && hit.kind && hit.kind !== filters.kind) return false;
  if (filters.pillar && hit.pillar && hit.pillar !== filters.pillar) return false;
  if (filters.tags && !filters.tags.every((tag) => hit.tags.some((item) => normalizeToken(item) === tag))) return false;
  return true;
}

function belongsToBrand(hit: RecallHit, brandId: string): boolean {
  const wanted = normalizeToken(brandId);
  const brands = hit.tags
    .map((tag) => normalizeToken(tag))
    .filter((tag) => tag.startsWith("brand:"))
    .map((tag) => tag.slice("brand:".length));
  if (brands.some((brand) => brand !== wanted)) return false;
  const encoded = encodedBrand(hit.subject);
  if (encoded && encoded !== wanted) return false;
  return brands.includes(wanted) || encoded === wanted;
}

function encodedBrand(subject: string | undefined): string | undefined {
  if (!subject) return undefined;
  const normalized = normalizeToken(subject);
  if (!normalized.startsWith("motifvox:")) return undefined;
  const [, kind, third] = normalized.split(":");
  if (kind === "rulebook" || kind === "index" || kind === "note") return third;
  return undefined;
}

/** Prefer an active row, then the newest created_at. Memory rows have no updated_at. */
function pickBest(hits: RecallHit[]): RecallHit | undefined {
  return hits.reduce<RecallHit | undefined>((best, hit) => {
    if (!best) return hit;
    const leftActive = isInactive(hit.rowStatus) ? 0 : 1;
    const rightActive = isInactive(best.rowStatus) ? 0 : 1;
    if (leftActive !== rightActive) return leftActive > rightActive ? hit : best;
    const leftTime = hit.createdAt ?? "";
    const rightTime = best.createdAt ?? "";
    return leftTime >= rightTime ? hit : best;
  }, undefined);
}

function parseStoredJson<T>(content: string): T | null {
  const start = content.indexOf("{");
  const end = content.lastIndexOf("}");
  if (start < 0 || end < start) return null;
  try {
    return JSON.parse(content.slice(start, end + 1)) as T;
  } catch (error) {
    throw new MotifvoxError("corrupt_record", "TeamShared returned a record that was not JSON.", { cause: error });
  }
}
