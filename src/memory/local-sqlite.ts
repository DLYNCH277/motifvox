import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";

import { MotifvoxError, assertBrandId, assertRulebookVersion } from "../errors.js";
import { createId } from "../ids.js";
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

export interface LocalSqliteOptions {
  filename: string;
  snapshotDir?: string;
  now?: () => Date;
}

type SqlValue = string | number | null;

/**
 * File-backed working copy used for development, tests, and as the
 * structured cache behind the TeamShared adapter. Node 22's built-in
 * SQLite requires --experimental-sqlite.
 */
export class LocalSqliteMemory implements MemoryAdapter {
  private readonly db: SqliteDatabase;
  private readonly now: () => Date;
  private readonly snapshotDir: string | undefined;
  private closed = false;

  constructor(options: LocalSqliteOptions) {
    this.now = options.now ?? (() => new Date());
    this.snapshotDir = options.snapshotDir;
    if (options.filename !== ":memory:") {
      mkdirSync(dirname(options.filename), { recursive: true });
    }
    this.db = openSqlite(options.filename);
    if (options.filename !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;");
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS rulebooks (
        brand_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (brand_id, version)
      );
      CREATE TABLE IF NOT EXISTS drafts (
        id TEXT PRIMARY KEY,
        brand_id TEXT NOT NULL,
        status TEXT NOT NULL,
        angle TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS listens (
        id TEXT PRIMARY KEY,
        brand_id TEXT NOT NULL,
        captured_at TEXT NOT NULL,
        json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS approval_log (
        id TEXT PRIMARY KEY,
        brand_id TEXT NOT NULL,
        draft_id TEXT NOT NULL,
        at TEXT NOT NULL,
        json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS outcomes (
        id TEXT PRIMARY KEY,
        brand_id TEXT NOT NULL,
        draft_id TEXT NOT NULL,
        angle TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        brand_id TEXT NOT NULL,
        subject TEXT,
        kind TEXT NOT NULL,
        content TEXT NOT NULL,
        tags TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        brand_id TEXT NOT NULL,
        purpose TEXT NOT NULL,
        prepared_at TEXT,
        committed_at TEXT,
        summary TEXT,
        json TEXT NOT NULL
      );
    `);
  }

  async prepare(input: PrepareInput): Promise<PreparedContext> {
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
                `${outcome.angle} signups=${outcome.signups ?? 0} leads=${outcome.leads ?? 0} likes=${outcome.likes ?? 0}`,
            )
            .join("; ")}.`
        : "No outcomes yet.",
      memories.length > 0 ? `Notes:\n${memories.map((memory) => memory.content).join("\n")}` : "",
    ].filter((line) => line.length > 0);
    const budget = input.tokenBudget ?? 4000;
    const additionalContext = lines.join("\n").slice(0, budget);
    const sessionId = createId("ses");
    this.run(
      "INSERT INTO sessions (id, brand_id, purpose, prepared_at, json) VALUES (?, ?, ?, ?, ?)",
      sessionId,
      input.brandId,
      input.purpose,
      this.now().toISOString(),
      JSON.stringify({ prompt: input.prompt }),
    );
    return { sessionId, additionalContext, rulebook, themes, recentOutcomes };
  }

  async commit(input: CommitInput): Promise<void> {
    assertBrandId(input.brandId);
    const at = this.now().toISOString();
    if (input.sessionId) {
      this.run(
        "UPDATE sessions SET committed_at = ?, summary = ? WHERE id = ? AND brand_id = ?",
        at,
        input.summary,
        input.sessionId,
        input.brandId,
      );
    } else {
      this.run(
        "INSERT INTO sessions (id, brand_id, purpose, committed_at, summary, json) VALUES (?, ?, ?, ?, ?, ?)",
        createId("ses"),
        input.brandId,
        "commit",
        at,
        input.summary,
        "{}",
      );
    }
    for (const fact of input.facts ?? []) {
      await this.remember({ brandId: input.brandId, ...fact });
    }
  }

  async remember(input: RememberInput): Promise<void> {
    assertBrandId(input.brandId);
    this.run(
      "INSERT INTO memories (id, brand_id, subject, kind, content, tags, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      createId("mem"),
      input.brandId,
      input.subject ?? null,
      input.kind ?? "note",
      input.content,
      JSON.stringify(input.tags ?? []),
      this.now().toISOString(),
    );
  }

  async recall(input: { brandId: string; query?: string; limit?: number }): Promise<StoredMemory[]> {
    assertBrandId(input.brandId);
    const limit = input.limit ?? 20;
    const query = input.query?.trim().toLowerCase();
    const rows = query
      ? this.all(
          `SELECT * FROM memories
           WHERE brand_id = ? AND (lower(content) LIKE ? OR lower(coalesce(subject, '')) LIKE ?)
           ORDER BY created_at DESC LIMIT ?`,
          input.brandId,
          `%${query.replace(/[%_]/g, "")}%`,
          `%${query.replace(/[%_]/g, "")}%`,
          limit,
        )
      : this.all(
          "SELECT * FROM memories WHERE brand_id = ? ORDER BY created_at DESC LIMIT ?",
          input.brandId,
          limit,
        );
    return rows.map((row) => ({
      id: text(row, "id"),
      brandId: text(row, "brand_id"),
      content: text(row, "content"),
      kind: text(row, "kind") as StoredMemory["kind"],
      createdAt: text(row, "created_at"),
      ...(row.subject ? { subject: text(row, "subject") } : {}),
      tags: JSON.parse(text(row, "tags")) as string[],
    }));
  }

  async saveRulebook(rulebook: VoiceRulebook): Promise<void> {
    assertBrandId(rulebook.brandId);
    assertRulebookVersion(rulebook.version);
    const payload = JSON.stringify(rulebook);
    this.transaction(() => {
      const existing = this.get(
        "SELECT json FROM rulebooks WHERE brand_id = ? AND version = ?",
        rulebook.brandId,
        rulebook.version,
      );
      if (existing) {
        if (text(existing, "json") === payload) return;
        throw new MotifvoxError(
          "version_conflict",
          `Rulebook ${rulebook.brandId} version ${rulebook.version} already exists.`,
        );
      }
      this.run(
        "INSERT INTO rulebooks (brand_id, version, json, updated_at) VALUES (?, ?, ?, ?)",
        rulebook.brandId,
        rulebook.version,
        payload,
        rulebook.updatedAt,
      );
    });
    this.snapshotRulebook(rulebook);
  }

  async deleteRulebook(brandId: string, version: number): Promise<void> {
    assertBrandId(brandId);
    assertRulebookVersion(version);
    this.run("DELETE FROM rulebooks WHERE brand_id = ? AND version = ?", brandId, version);
    if (!this.snapshotDir) return;
    const file = this.snapshotPath(brandId, version);
    if (existsSync(file)) unlinkSync(file);
  }

  async getRulebook(brandId: string, version?: number): Promise<VoiceRulebook | null> {
    assertBrandId(brandId);
    const row =
      version === undefined
        ? this.get(
            "SELECT json FROM rulebooks WHERE brand_id = ? ORDER BY version DESC LIMIT 1",
            brandId,
          )
        : this.get("SELECT json FROM rulebooks WHERE brand_id = ? AND version = ?", brandId, version);
    return row ? parseJson<VoiceRulebook>(row.json, "rulebook") : null;
  }

  async listRulebooks(brandId: string): Promise<VoiceRulebook[]> {
    assertBrandId(brandId);
    return this
      .all("SELECT json FROM rulebooks WHERE brand_id = ? ORDER BY version ASC", brandId)
      .map((row) => parseJson<VoiceRulebook>(row.json, "rulebook"));
  }

  async saveDraft(draft: Draft, options?: { ifUpdatedAt?: string }): Promise<void> {
    assertBrandId(draft.brandId);
    const payload = JSON.stringify(draft);
    this.transaction(() => {
      const existing = this.get("SELECT updated_at FROM drafts WHERE id = ?", draft.id);
      if (!existing) {
        this.run(
          "INSERT INTO drafts (id, brand_id, status, angle, updated_at, json) VALUES (?, ?, ?, ?, ?, ?)",
          draft.id,
          draft.brandId,
          draft.status,
          draft.angle,
          draft.updatedAt,
          payload,
        );
        return;
      }
      const updatedAt = text(existing, "updated_at");
      if (options?.ifUpdatedAt && updatedAt !== options.ifUpdatedAt) {
        throw new MotifvoxError("draft_conflict", `Draft ${draft.id} changed since it was read.`);
      }
      if (!options?.ifUpdatedAt && updatedAt >= draft.updatedAt) return;
      const changes = this.run(
        `UPDATE drafts
         SET brand_id = ?, status = ?, angle = ?, updated_at = ?, json = ?
         WHERE id = ? AND updated_at = ?`,
        draft.brandId,
        draft.status,
        draft.angle,
        draft.updatedAt,
        payload,
        draft.id,
        options?.ifUpdatedAt ?? updatedAt,
      );
      if (changes === 0) {
        throw new MotifvoxError("draft_conflict", `Draft ${draft.id} changed since it was read.`);
      }
    });
  }

  async deleteDraft(id: string): Promise<void> {
    this.run("DELETE FROM drafts WHERE id = ?", id);
  }

  async getDraft(id: string): Promise<Draft | null> {
    const row = this.get("SELECT json FROM drafts WHERE id = ?", id);
    return row ? parseJson<Draft>(row.json, "draft") : null;
  }

  async listDrafts(brandId: string, status?: DraftStatus): Promise<Draft[]> {
    assertBrandId(brandId);
    const rows = status
      ? this.all(
          "SELECT json FROM drafts WHERE brand_id = ? AND status = ? ORDER BY updated_at DESC",
          brandId,
          status,
        )
      : this.all("SELECT json FROM drafts WHERE brand_id = ? ORDER BY updated_at DESC", brandId);
    return rows.map((row) => parseJson<Draft>(row.json, "draft"));
  }

  async saveListen(snapshot: ListenSnapshot): Promise<void> {
    assertBrandId(snapshot.brandId);
    this.run(
      "INSERT INTO listens (id, brand_id, captured_at, json) VALUES (?, ?, ?, ?)",
      snapshot.id,
      snapshot.brandId,
      snapshot.capturedAt,
      JSON.stringify(snapshot),
    );
  }

  async getLatestListen(brandId: string): Promise<ListenSnapshot | null> {
    assertBrandId(brandId);
    const row = this.get(
      "SELECT json FROM listens WHERE brand_id = ? ORDER BY captured_at DESC LIMIT 1",
      brandId,
    );
    return row ? parseJson<ListenSnapshot>(row.json, "listen") : null;
  }

  async appendLog(entry: ApprovalLogEntry): Promise<void> {
    assertBrandId(entry.brandId);
    this.run(
      "INSERT INTO approval_log (id, brand_id, draft_id, at, json) VALUES (?, ?, ?, ?, ?)",
      entry.id,
      entry.brandId,
      entry.draftId,
      entry.at,
      JSON.stringify(entry),
    );
  }

  async listLog(brandId: string): Promise<ApprovalLogEntry[]> {
    assertBrandId(brandId);
    return this
      .all("SELECT json FROM approval_log WHERE brand_id = ? ORDER BY at ASC", brandId)
      .map((row) => parseJson<ApprovalLogEntry>(row.json, "log"));
  }

  async saveOutcome(outcome: PostOutcome): Promise<void> {
    assertBrandId(outcome.brandId);
    this.run(
      "INSERT INTO outcomes (id, brand_id, draft_id, angle, recorded_at, json) VALUES (?, ?, ?, ?, ?, ?)",
      outcome.id,
      outcome.brandId,
      outcome.draftId,
      outcome.angle,
      outcome.recordedAt,
      JSON.stringify(outcome),
    );
  }

  async listOutcomes(brandId: string): Promise<PostOutcome[]> {
    assertBrandId(brandId);
    return this
      .all("SELECT json FROM outcomes WHERE brand_id = ? ORDER BY recorded_at DESC", brandId)
      .map((row) => parseJson<PostOutcome>(row.json, "outcome"));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  private snapshotRulebook(rulebook: VoiceRulebook): void {
    if (!this.snapshotDir) return;
    const file = this.snapshotPath(rulebook.brandId, rulebook.version);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(rulebook, null, 2)}\n`);
  }

  private snapshotPath(brandId: string, version: number): string {
    assertBrandId(brandId);
    assertRulebookVersion(version);
    if (!this.snapshotDir) {
      throw new MotifvoxError("invalid_version", "No snapshot directory is configured.");
    }
    const dir = resolve(this.snapshotDir, "brands", brandId);
    const file = resolve(dir, `rulebook-v${version}.json`);
    if (file !== dir && !file.startsWith(dir + sep)) {
      throw new MotifvoxError("invalid_version", "Rulebook snapshot path left the data directory.");
    }
    return file;
  }

  private transaction(work: () => void): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      work();
      this.db.exec("COMMIT");
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // The transaction is already closed.
      }
      throw error;
    }
  }

  private run(sql: string, ...params: SqlValue[]): number {
    const result = this.db.prepare(sql).run(...params) as { changes?: number };
    return Number(result.changes ?? 0);
  }

  private get(sql: string, ...params: SqlValue[]): Record<string, unknown> | undefined {
    const row = this.db.prepare(sql).get(...params);
    return row as Record<string, unknown> | undefined;
  }

  private all(sql: string, ...params: SqlValue[]): Record<string, unknown>[] {
    return this.db.prepare(sql).all(...params) as Record<string, unknown>[];
  }
}

interface Statement {
  run(...params: SqlValue[]): { changes: number };
  get(...params: SqlValue[]): Record<string, unknown> | undefined;
  all(...params: SqlValue[]): Record<string, unknown>[];
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): Statement;
  close(): void;
}

function openSqlite(filename: string): SqliteDatabase {
  const getter = (process as NodeJS.Process & { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
  const sqlite = getter?.("node:sqlite") as { DatabaseSync?: new (path: string) => SqliteDatabase } | undefined;
  if (!sqlite?.DatabaseSync) {
    throw new MotifvoxError(
      "sqlite_unavailable",
      "Local memory needs Node's built-in SQLite. Use Node 22.5+ and start it with --experimental-sqlite.",
    );
  }
  return new sqlite.DatabaseSync(filename);
}

function text(row: Record<string, unknown>, key: string): string {
  const value = row[key];
  if (typeof value !== "string") {
    throw new MotifvoxError("corrupt_record", `Expected text in column ${key}.`);
  }
  return value;
}

function parseJson<T>(value: unknown, label: string): T {
  if (typeof value !== "string") {
    throw new MotifvoxError("corrupt_record", `${label} was not stored as text.`);
  }
  return JSON.parse(value) as T;
}
