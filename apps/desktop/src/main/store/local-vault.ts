import Database from "better-sqlite3";
import { app, safeStorage } from "electron";
import { existsSync, mkdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  CharacterBundle,
  DistillationJob,
  DistillationJobStatus,
  ResearchDoc
} from "@bailin/character-protocol";
import { RESEARCH_AGENT_LABELS, mergeAtlasRuntimeDefaults } from "@bailin/character-protocol";
import type { ProfileChangeRecord, UserProfile } from "../../shared/ipc-contract.js";
import {
  migrateRetiredImageModels,
  type ImageGenerationConfig
} from "../adapters/image-generation-adapter.js";
import { emptyProfile, normalizeProfile } from "../../shared/profile.js";
import {
  buildSortOrderBackfill,
  validateCharacterReorderIds
} from "./character-sort-order.js";

const USER_DATA_DIR = "Bailin";
const LEGACY_USER_DATA_DIR = "NuwaPet";
/** 旧 npm 作用域 @nuwa-pet/desktop 下的 Electron userData 相对路径。 */
const LEGACY_ELECTRON_APP_DATA_DIRS = ["@nuwa-pet/desktop"] as const;
const DEFAULT_CHAT_SESSION_TITLE = "新的对话";

/** 空库通常只有几 KB；有角色/对话的 vault.db 会大得多。 */
function vaultDbLooksPopulated(vaultDbPath: string): boolean {
  if (!existsSync(vaultDbPath)) return false;
  try {
    return statSync(vaultDbPath).size >= 8192;
  } catch {
    return false;
  }
}

function tryMigrateDirectory(fromDir: string, toDir: string): boolean {
  if (!existsSync(fromDir) || fromDir === toDir) return false;
  try {
    if (existsSync(toDir)) {
      renameSync(toDir, `${toDir}.pre-migrate-${Date.now()}`);
    } else {
      mkdirSync(dirname(toDir), { recursive: true });
    }
    renameSync(fromDir, toDir);
    console.info(`[local-vault] migrated user data: ${fromDir} -> ${toDir}`);
    return true;
  } catch (err) {
    console.warn(`[local-vault] failed to migrate ${fromDir}:`, err);
    return false;
  }
}

function resolveUserDataRoot(): string {
  const base = app.getPath("userData");
  const root = join(base, USER_DATA_DIR);
  const legacy = join(base, LEGACY_USER_DATA_DIR);
  if (!existsSync(root) && existsSync(legacy)) {
    try {
      renameSync(legacy, root);
    } catch {
      return legacy;
    }
  }

  const newVaultDb = join(root, "vault.db");
  if (!vaultDbLooksPopulated(newVaultDb)) {
    const appData = app.getPath("appData");
    const legacyRoots = LEGACY_ELECTRON_APP_DATA_DIRS.flatMap((rel) => [
      join(appData, ...rel.split("/"), USER_DATA_DIR),
      join(appData, ...rel.split("/"), LEGACY_USER_DATA_DIR)
    ]);
    for (const legacyRoot of legacyRoots) {
      if (legacyRoot === root) continue;
      if (vaultDbLooksPopulated(join(legacyRoot, "vault.db"))) {
        tryMigrateDirectory(legacyRoot, root);
        break;
      }
    }
  }

  return root;
}

function deriveChatSessionTitle(content: string): string {
  const oneLine = content.replace(/\s+/g, " ").trim();
  if (!oneLine) return DEFAULT_CHAT_SESSION_TITLE;
  return oneLine.length > 36 ? `${oneLine.slice(0, 36)}…` : oneLine;
}

/**
 * LocalVault：本地持久化。
 * - characters / settings / user_profile / per_character_notes / chat_turns
 * - research_docs / distillation_jobs（深度蒸馏新增）
 * - API Key 用 safeStorage (Windows DPAPI) 加密
 */
export class LocalVault {
  private db: Database.Database;
  private rootDir: string;

  constructor() {
    this.rootDir = resolveUserDataRoot();
    mkdirSync(this.rootDir, { recursive: true });
    this.db = new Database(join(this.rootDir, "vault.db"));
    this.db.pragma("journal_mode = WAL");
    this.migrate();
  }

  /** 给上层（orchestrator）拼调研存档目录用：%APPDATA%/Bailin/research/<charId>/。 */
  getResearchDir(characterId: string): string {
    const dir = join(this.rootDir, "research", characterId);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** %APPDATA%/Bailin/characters/<charId>/pet/，存 hatch-pet 生成的 atlas / QA 资产。 */
  getPetAssetDir(characterId: string): string {
    const dir = join(this.rootDir, "characters", characterId, "pet");
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS characters (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        source_name TEXT,
        source_type TEXT NOT NULL,
        track TEXT NOT NULL,
        is_skeleton INTEGER NOT NULL DEFAULT 0,
        bundle_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS user_profile (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS per_character_notes (
        character_id TEXT PRIMARY KEY,
        json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chat_turns (
        id TEXT PRIMARY KEY,
        character_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_chat_session ON chat_turns(character_id, session_id, created_at);

      CREATE TABLE IF NOT EXISTS chat_sessions (
        id TEXT PRIMARY KEY,
        character_id TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '新的对话',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_chat_sessions_char ON chat_sessions(character_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS distillation_jobs (
        id TEXT PRIMARY KEY,
        character_id TEXT,
        character_name TEXT NOT NULL,
        status TEXT NOT NULL,
        progress INTEGER NOT NULL DEFAULT 0,
        message TEXT NOT NULL DEFAULT '',
        warnings_json TEXT NOT NULL DEFAULT '[]',
        config_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_jobs_updated ON distillation_jobs(updated_at DESC);

      CREATE TABLE IF NOT EXISTS research_docs (
        job_id TEXT NOT NULL,
        character_id TEXT,
        agent_id INTEGER NOT NULL,
        agent_name TEXT NOT NULL,
        markdown TEXT NOT NULL,
        sources_json TEXT NOT NULL DEFAULT '[]',
        confidence TEXT NOT NULL,
        web_search_used INTEGER NOT NULL DEFAULT 0,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'ok',
        error_message TEXT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (job_id, agent_id)
      );
      CREATE INDEX IF NOT EXISTS idx_research_char ON research_docs(character_id, agent_id);

      CREATE TABLE IF NOT EXISTS profile_changelog (
        id TEXT PRIMARY KEY,
        applied_at INTEGER NOT NULL,
        snapshot_json TEXT NOT NULL,
        changes_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_profile_changelog_at ON profile_changelog(applied_at DESC);
    `);
    this.ensureCharacterSortOrderColumn();
    this.backfillChatSessions();
    this.migrateRetiredImageModelsSetting();
  }

  /**
   * 把旧配置里已停服的生图模型（gpt-image-1-mini 等）迁到 gpt-image-2.6。
   * 仅处理复用 LLM Provider 的默认配置；用户自定义 baseUrl 时可能仍由中转商提供旧模型，
   * 不动他们的选择。幂等，失败时保留原配置并打日志，不能让启动挂掉。
   */
  private migrateRetiredImageModelsSetting(): void {
    const raw = this.getSetting("image_provider_json");
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as ImageGenerationConfig;
      if (!parsed || typeof parsed !== "object" || !parsed.tiers) return;
      if (parsed.useLLMProvider === false) return;
      const { config, changed } = migrateRetiredImageModels(parsed);
      if (!changed) return;
      this.setSetting("image_provider_json", JSON.stringify(config));
      console.info("[local-vault] migrated retired image models to gpt-image-2.6");
    } catch (e) {
      console.warn(
        `[local-vault] failed to migrate retired image models: ${e instanceof Error ? e.message : String(e)}`
      );
    }
  }

  /** 旧库补 sort_order，并按当时的 updated_at DESC 回填，保持迁移瞬间顺序不变。 */
  private ensureCharacterSortOrderColumn(): void {
    const cols = this.db.prepare("PRAGMA table_info(characters)").all() as Array<{ name: string }>;
    if (cols.some((c) => c.name === "sort_order")) return;
    this.db.exec(
      "ALTER TABLE characters ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0"
    );
    const rows = this.db
      .prepare("SELECT id, updated_at FROM characters")
      .all() as Array<{ id: string; updated_at: number }>;
    const backfill = buildSortOrderBackfill(rows);
    const update = this.db.prepare(
      "UPDATE characters SET sort_order = ? WHERE id = ?"
    );
    const tx = this.db.transaction(
      (items: Array<{ id: string; sort_order: number }>) => {
        for (const item of items) update.run(item.sort_order, item.id);
      }
    );
    tx(backfill);
  }

  private backfillChatSessions(): void {
    const rows = this.db
      .prepare(
        `SELECT character_id, session_id,
                MIN(created_at) AS created_at,
                MAX(created_at) AS updated_at
         FROM chat_turns
         GROUP BY character_id, session_id`
      )
      .all() as Array<{
      character_id: string;
      session_id: string;
      created_at: number;
      updated_at: number;
    }>;
    const insert = this.db.prepare(
      `INSERT INTO chat_sessions (id, character_id, title, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO NOTHING`
    );
    const firstUser = this.db.prepare(
      `SELECT content FROM chat_turns
       WHERE character_id = ? AND session_id = ? AND role = 'user'
       ORDER BY created_at ASC LIMIT 1`
    );
    for (const row of rows) {
      const userRow = firstUser.get(row.character_id, row.session_id) as
        | { content: string }
        | undefined;
      const title = deriveChatSessionTitle(userRow?.content ?? "");
      insert.run(row.session_id, row.character_id, title, row.created_at, row.updated_at);
    }
  }

  // ===== Settings =====

  getSetting(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  setSetting(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO settings (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      )
      .run(key, value);
  }

  // ===== Encrypted Key =====

  setEncryptedString(key: string, value: string): void {
    if (!safeStorage.isEncryptionAvailable()) {
      this.setSetting(key, value);
      return;
    }
    const buf = safeStorage.encryptString(value);
    this.setSetting(key, buf.toString("base64"));
  }

  getEncryptedString(key: string): string | null {
    const raw = this.getSetting(key);
    if (raw == null) return null;
    if (!safeStorage.isEncryptionAvailable()) return raw;
    try {
      return safeStorage.decryptString(Buffer.from(raw, "base64"));
    } catch {
      return null;
    }
  }

  // ===== Characters =====

  upsertCharacter(input: {
    id: string;
    bundle: CharacterBundle;
    isSkeleton: boolean;
    now: number;
  }): void {
    const { id, bundle, isSkeleton, now } = input;
    const upsert = this.db.prepare(
      `INSERT INTO characters (id, name, source_name, source_type, track, is_skeleton, bundle_json, created_at, updated_at, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         source_name = excluded.source_name,
         source_type = excluded.source_type,
         track = excluded.track,
         is_skeleton = excluded.is_skeleton,
         bundle_json = excluded.bundle_json,
         updated_at = excluded.updated_at`
    );
    const tx = this.db.transaction(() => {
      const exists = this.db
        .prepare("SELECT 1 AS ok FROM characters WHERE id = ?")
        .get(id) as { ok: number } | undefined;
      if (!exists) {
        this.db.prepare("UPDATE characters SET sort_order = sort_order + 1").run();
      }
      upsert.run(
        id,
        bundle.card.meta.name,
        bundle.card.meta.sourceName ?? null,
        bundle.card.meta.sourceType,
        bundle.card.meta.track,
        isSkeleton ? 1 : 0,
        JSON.stringify(bundle),
        bundle.card.createdAt || now,
        now,
        0
      );
    });
    tx();
  }

  listCharacters(): Array<{
    id: string;
    name: string;
    sourceName?: string;
    track: "utility" | "companion";
    isSkeleton: boolean;
  }> {
    const rows = this.db
      .prepare(
        `SELECT id, name, source_name, track, is_skeleton FROM characters
         ORDER BY sort_order ASC, updated_at DESC`
      )
      .all() as Array<{
      id: string;
      name: string;
      source_name: string | null;
      track: "utility" | "companion";
      is_skeleton: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      sourceName: r.source_name ?? undefined,
      track: r.track,
      isSkeleton: r.is_skeleton === 1
    }));
  }

  /** 按完整 id 列表重写 sort_order（0..n-1）。集合必须与库内一致。 */
  reorderCharacters(orderedIds: string[]): void {
    const existing = (
      this.db.prepare("SELECT id FROM characters").all() as Array<{ id: string }>
    ).map((r) => r.id);
    validateCharacterReorderIds(existing, orderedIds);
    const update = this.db.prepare(
      "UPDATE characters SET sort_order = ? WHERE id = ?"
    );
    const tx = this.db.transaction((ids: string[]) => {
      ids.forEach((id, index) => update.run(index, id));
    });
    tx(orderedIds);
  }

  getCharacter(id: string): CharacterBundle | null {
    const row = this.db.prepare("SELECT bundle_json FROM characters WHERE id = ?").get(id) as
      | { bundle_json: string }
      | undefined;
    if (!row) return null;
    try {
      return normalizeAtlasBundle(JSON.parse(row.bundle_json) as CharacterBundle);
    } catch {
      return null;
    }
  }

  deleteCharacter(id: string): void {
    const tx = this.db.transaction((cid: string) => {
      this.db.prepare("DELETE FROM characters WHERE id = ?").run(cid);
      this.db.prepare("DELETE FROM per_character_notes WHERE character_id = ?").run(cid);
      this.db.prepare("DELETE FROM chat_turns WHERE character_id = ?").run(cid);
    });
    tx(id);
  }

  // ===== Profile =====

  getProfile(): UserProfile {
    const row = this.db.prepare("SELECT json FROM user_profile WHERE id = 1").get() as
      | { json: string }
      | undefined;
    if (!row) {
      return emptyProfile();
    }
    try {
      return normalizeProfile(JSON.parse(row.json));
    } catch {
      return emptyProfile();
    }
  }

  setProfile(profile: UserProfile): void {
    this.db
      .prepare(
        `INSERT INTO user_profile (id, json) VALUES (1, ?)
         ON CONFLICT(id) DO UPDATE SET json = excluded.json`
      )
      .run(JSON.stringify(profile));
  }

  clearProfile(): void {
    this.db.prepare("DELETE FROM user_profile WHERE id = 1").run();
    this.db.prepare("DELETE FROM profile_changelog").run();
  }

  appendProfileChangelog(entry: ProfileChangeRecord, snapshot: UserProfile): void {
    this.db
      .prepare(
        `INSERT INTO profile_changelog (id, applied_at, snapshot_json, changes_json)
         VALUES (?, ?, ?, ?)`
      )
      .run(
        entry.id,
        entry.appliedAt,
        JSON.stringify(snapshot),
        JSON.stringify(entry.changes)
      );
    this.db
      .prepare(
        `DELETE FROM profile_changelog WHERE id NOT IN (
           SELECT id FROM profile_changelog ORDER BY applied_at DESC LIMIT 20
         )`
      )
      .run();
  }

  getRecentProfileChangelog(limit = 5): ProfileChangeRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, applied_at, changes_json FROM profile_changelog
         ORDER BY applied_at DESC LIMIT ?`
      )
      .all(limit) as Array<{ id: string; applied_at: number; changes_json: string }>;
    return rows.map((r) => {
      try {
        return {
          id: r.id,
          appliedAt: r.applied_at,
          changes: JSON.parse(r.changes_json)
        };
      } catch {
        return { id: r.id, appliedAt: r.applied_at, changes: [] };
      }
    });
  }

  getLatestProfileChangelogSnapshot(): { entry: ProfileChangeRecord; snapshot: UserProfile } | null {
    const row = this.db
      .prepare(
        `SELECT id, applied_at, snapshot_json, changes_json FROM profile_changelog
         ORDER BY applied_at DESC LIMIT 1`
      )
      .get() as
      | { id: string; applied_at: number; snapshot_json: string; changes_json: string }
      | undefined;
    if (!row) return null;
    try {
      return {
        entry: {
          id: row.id,
          appliedAt: row.applied_at,
          changes: JSON.parse(row.changes_json)
        },
        snapshot: normalizeProfile(JSON.parse(row.snapshot_json))
      };
    } catch {
      return null;
    }
  }

  deleteProfileChangelogEntry(id: string): void {
    this.db.prepare("DELETE FROM profile_changelog WHERE id = ?").run(id);
  }

  getPerCharacterNotes(characterId: string): string[] {
    const row = this.db
      .prepare("SELECT json FROM per_character_notes WHERE character_id = ?")
      .get(characterId) as { json: string } | undefined;
    if (!row) return [];
    try {
      const parsed = JSON.parse(row.json);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  setPerCharacterNotes(characterId: string, notes: string[]): void {
    this.db
      .prepare(
        `INSERT INTO per_character_notes (character_id, json) VALUES (?, ?)
         ON CONFLICT(character_id) DO UPDATE SET json = excluded.json`
      )
      .run(characterId, JSON.stringify(notes));
  }

  clearPerCharacterNotes(characterId: string): void {
    this.db.prepare("DELETE FROM per_character_notes WHERE character_id = ?").run(characterId);
  }

  // ===== Chat =====

  appendTurn(turn: {
    id: string;
    characterId: string;
    sessionId: string;
    role: "user" | "assistant" | "system";
    content: string;
    createdAt: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO chat_turns (id, character_id, session_id, role, content, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(turn.id, turn.characterId, turn.sessionId, turn.role, turn.content, turn.createdAt);
    this.touchChatSession(turn.characterId, turn.sessionId, turn.createdAt);
    if (turn.role === "user") {
      this.maybeSetSessionTitleFromFirstUser(turn.sessionId, turn.content);
    }
  }

  createChatSession(characterId: string, sessionId: string, title = DEFAULT_CHAT_SESSION_TITLE): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO chat_sessions (id, character_id, title, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO NOTHING`
      )
      .run(sessionId, characterId, title, now, now);
  }

  chatSessionExists(sessionId: string): boolean {
    const row = this.db.prepare("SELECT 1 FROM chat_sessions WHERE id = ?").get(sessionId);
    return row != null;
  }

  touchChatSession(characterId: string, sessionId: string, updatedAt: number): void {
    this.createChatSession(characterId, sessionId);
    this.db
      .prepare("UPDATE chat_sessions SET updated_at = ? WHERE id = ?")
      .run(updatedAt, sessionId);
  }

  maybeSetSessionTitleFromFirstUser(sessionId: string, content: string): void {
    const row = this.db
      .prepare("SELECT title FROM chat_sessions WHERE id = ?")
      .get(sessionId) as { title: string } | undefined;
    if (!row || row.title !== DEFAULT_CHAT_SESSION_TITLE) return;
    const title = deriveChatSessionTitle(content);
    this.db.prepare("UPDATE chat_sessions SET title = ? WHERE id = ?").run(title, sessionId);
  }

  listChatSessions(
    characterId: string,
    limit = 50
  ): Array<{
    id: string;
    title: string;
    messageCount: number;
    createdAt: number;
    updatedAt: number;
  }> {
    const rows = this.db
      .prepare(
        `SELECT s.id, s.title, s.created_at, s.updated_at,
                (SELECT COUNT(*) FROM chat_turns t
                 WHERE t.character_id = s.character_id AND t.session_id = s.id) AS message_count
         FROM chat_sessions s
         WHERE s.character_id = ?
         ORDER BY s.updated_at DESC
         LIMIT ?`
      )
      .all(characterId, limit) as Array<{
      id: string;
      title: string;
      created_at: number;
      updated_at: number;
      message_count: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      messageCount: r.message_count,
      createdAt: r.created_at,
      updatedAt: r.updated_at
    }));
  }

  renameChatSession(sessionId: string, title: string): boolean {
    const trimmed = title.trim();
    if (!trimmed) return false;
    const r = this.db
      .prepare("UPDATE chat_sessions SET title = ? WHERE id = ?")
      .run(trimmed.slice(0, 80), sessionId);
    return r.changes > 0;
  }

  deleteChatSession(characterId: string, sessionId: string): boolean {
    this.db
      .prepare("DELETE FROM chat_turns WHERE character_id = ? AND session_id = ?")
      .run(characterId, sessionId);
    const r = this.db.prepare("DELETE FROM chat_sessions WHERE id = ?").run(sessionId);
    return r.changes > 0;
  }

  getLatestChatSession(characterId: string): { id: string } | null {
    const row = this.db
      .prepare(
        `SELECT id FROM chat_sessions
         WHERE character_id = ?
         ORDER BY updated_at DESC
         LIMIT 1`
      )
      .get(characterId) as { id: string } | undefined;
    return row ?? null;
  }

  getActiveSessionId(characterId: string): string | null {
    return this.getSetting(`session.${characterId}`);
  }

  setActiveSessionId(characterId: string, sessionId: string): void {
    this.setSetting(`session.${characterId}`, sessionId);
  }

  deleteTurn(turnId: string): boolean {
    const r = this.db.prepare("DELETE FROM chat_turns WHERE id = ?").run(turnId);
    return r.changes > 0;
  }

  /** 删除指定 turn 及其之后同一 session 内的所有 turn（按 created_at）。 */
  deleteTurnsFrom(characterId: string, sessionId: string, turnId: string): boolean {
    const row = this.db
      .prepare("SELECT created_at FROM chat_turns WHERE id = ?")
      .get(turnId) as { created_at: number } | undefined;
    if (!row) return false;
    this.db
      .prepare(
        `DELETE FROM chat_turns
         WHERE character_id = ? AND session_id = ? AND created_at >= ?`
      )
      .run(characterId, sessionId, row.created_at);
    return true;
  }

  updateTurnContent(turnId: string, content: string): boolean {
    const r = this.db.prepare("UPDATE chat_turns SET content = ? WHERE id = ?").run(content, turnId);
    return r.changes > 0;
  }

  getRecentTurns(characterId: string, sessionId: string, limit: number): Array<{
    id: string;
    role: "user" | "assistant" | "system";
    content: string;
    createdAt: number;
  }> {
    const rows = this.db
      .prepare(
        `SELECT id, role, content, created_at FROM chat_turns
         WHERE character_id = ? AND session_id = ?
         ORDER BY created_at DESC LIMIT ?`
      )
      .all(characterId, sessionId, limit) as Array<{
      id: string;
      role: "user" | "assistant" | "system";
      content: string;
      created_at: number;
    }>;
    return rows
      .reverse()
      .map((r) => ({ id: r.id, role: r.role, content: r.content, createdAt: r.created_at }));
  }

  clearAll(): void {
    this.db.exec(`DELETE FROM characters;
                  DELETE FROM user_profile;
                  DELETE FROM profile_changelog;
                  DELETE FROM per_character_notes;
                  DELETE FROM chat_turns;
                  DELETE FROM chat_sessions;
                  DELETE FROM settings;
                  DELETE FROM distillation_jobs;
                  DELETE FROM research_docs;`);
  }

  // ===== Distillation Jobs =====

  upsertJob(job: DistillationJob): void {
    this.db
      .prepare(
        `INSERT INTO distillation_jobs
         (id, character_id, character_name, status, progress, message, warnings_json, config_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           character_id = excluded.character_id,
           status = excluded.status,
           progress = excluded.progress,
           message = excluded.message,
           warnings_json = excluded.warnings_json,
           updated_at = excluded.updated_at`
      )
      .run(
        job.id,
        job.characterId ?? null,
        job.config.characterName,
        job.status,
        job.progress,
        job.message,
        JSON.stringify(job.warnings),
        JSON.stringify(job.config),
        job.createdAt,
        job.updatedAt
      );
  }

  updateJobStatus(
    id: string,
    status: DistillationJobStatus,
    progress: number,
    message: string
  ): void {
    this.db
      .prepare(
        `UPDATE distillation_jobs
         SET status = ?, progress = ?, message = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(status, progress, message, Date.now(), id);
  }

  appendJobWarning(id: string, warning: string): void {
    const row = this.db
      .prepare("SELECT warnings_json FROM distillation_jobs WHERE id = ?")
      .get(id) as { warnings_json: string } | undefined;
    let arr: string[] = [];
    if (row) {
      try {
        arr = JSON.parse(row.warnings_json) as string[];
      } catch {
        arr = [];
      }
    }
    arr.push(warning);
    this.db
      .prepare(
        "UPDATE distillation_jobs SET warnings_json = ?, updated_at = ? WHERE id = ?"
      )
      .run(JSON.stringify(arr), Date.now(), id);
  }

  getJob(id: string): DistillationJob | null {
    const row = this.db
      .prepare(
        "SELECT id, character_id, character_name, status, progress, message, warnings_json, config_json, created_at, updated_at FROM distillation_jobs WHERE id = ?"
      )
      .get(id) as
      | {
          id: string;
          character_id: string | null;
          character_name: string;
          status: DistillationJobStatus;
          progress: number;
          message: string;
          warnings_json: string;
          config_json: string;
          created_at: number;
          updated_at: number;
        }
      | undefined;
    if (!row) return null;
    try {
      return {
        id: row.id,
        characterId: row.character_id ?? undefined,
        config: JSON.parse(row.config_json),
        status: row.status,
        progress: row.progress,
        message: row.message,
        warnings: JSON.parse(row.warnings_json),
        createdAt: row.created_at,
        updatedAt: row.updated_at
      };
    } catch {
      return null;
    }
  }

  // ===== Research Docs =====

  /**
   * 写入一份调研文档（覆盖式：同 jobId+agentId 直接 replace），同时镜像到文件系统。
   */
  upsertResearchDoc(input: {
    jobId: string;
    characterId?: string;
    doc: ResearchDoc;
    createdAt: number;
  }): void {
    const { jobId, characterId, doc, createdAt } = input;
    this.db
      .prepare(
        `INSERT INTO research_docs
         (job_id, character_id, agent_id, agent_name, markdown, sources_json,
          confidence, web_search_used, duration_ms, status, error_message, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(job_id, agent_id) DO UPDATE SET
           character_id = excluded.character_id,
           agent_name = excluded.agent_name,
           markdown = excluded.markdown,
           sources_json = excluded.sources_json,
           confidence = excluded.confidence,
           web_search_used = excluded.web_search_used,
           duration_ms = excluded.duration_ms,
           status = excluded.status,
           error_message = excluded.error_message`
      )
      .run(
        jobId,
        characterId ?? null,
        doc.agentId,
        doc.agentName,
        doc.markdown,
        JSON.stringify(doc.sources),
        doc.confidence,
        doc.webSearchUsed ? 1 : 0,
        doc.durationMs,
        doc.status,
        doc.errorMessage ?? null,
        createdAt
      );

    // 文件系统镜像，方便用户直接看 / 备份
    if (characterId) {
      try {
        const dir = this.getResearchDir(characterId);
        const slug = RESEARCH_AGENT_LABELS[doc.agentId].slug;
        const fname = String(doc.agentId).padStart(2, "0") + "-" + slug + ".md";
        writeFileSync(join(dir, fname), doc.markdown, "utf-8");
      } catch {
        // 文件系统写入失败不影响主流程
      }
    }
  }

  getResearchDocs(jobId: string): ResearchDoc[] {
    const rows = this.db
      .prepare(
        `SELECT agent_id, agent_name, markdown, sources_json, confidence,
                web_search_used, duration_ms, status, error_message
         FROM research_docs WHERE job_id = ? ORDER BY agent_id`
      )
      .all(jobId) as Array<{
      agent_id: number;
      agent_name: string;
      markdown: string;
      sources_json: string;
      confidence: "high" | "medium" | "low";
      web_search_used: number;
      duration_ms: number;
      status: "ok" | "timeout" | "error" | "skipped";
      error_message: string | null;
    }>;
    return rows.map((r) => {
      let sources: string[] = [];
      try {
        sources = JSON.parse(r.sources_json);
      } catch {
        // ignore
      }
      return {
        agentId: r.agent_id as ResearchDoc["agentId"],
        agentName: r.agent_name,
        markdown: r.markdown,
        sources,
        confidence: r.confidence,
        webSearchUsed: r.web_search_used === 1,
        durationMs: r.duration_ms,
        status: r.status,
        errorMessage: r.error_message ?? undefined
      };
    });
  }

  /**
   * 字符已落盘后，把 job 对应的 docs 关联回 characterId，便于角色仓库列表查询。
   */
  bindResearchDocsToCharacter(jobId: string, characterId: string): void {
    this.db
      .prepare("UPDATE research_docs SET character_id = ? WHERE job_id = ?")
      .run(characterId, jobId);
    this.db
      .prepare("UPDATE distillation_jobs SET character_id = ? WHERE id = ?")
      .run(characterId, jobId);
  }

  getResearchDocsByCharacter(characterId: string): ResearchDoc[] {
    const rows = this.db
      .prepare(
        `SELECT agent_id, agent_name, markdown, sources_json, confidence,
                web_search_used, duration_ms, status, error_message
         FROM research_docs WHERE character_id = ? ORDER BY agent_id`
      )
      .all(characterId) as Array<{
      agent_id: number;
      agent_name: string;
      markdown: string;
      sources_json: string;
      confidence: "high" | "medium" | "low";
      web_search_used: number;
      duration_ms: number;
      status: "ok" | "timeout" | "error" | "skipped";
      error_message: string | null;
    }>;
    return rows.map((r) => {
      let sources: string[] = [];
      try {
        sources = JSON.parse(r.sources_json);
      } catch {
        // ignore
      }
      return {
        agentId: r.agent_id as ResearchDoc["agentId"],
        agentName: r.agent_name,
        markdown: r.markdown,
        sources,
        confidence: r.confidence,
        webSearchUsed: r.web_search_used === 1,
        durationMs: r.duration_ms,
        status: r.status,
        errorMessage: r.error_message ?? undefined
      };
    });
  }
}

function normalizeAtlasBundle(bundle: CharacterBundle): CharacterBundle {
  if (bundle.sprite.mode !== "atlas" || !bundle.sprite.atlas) return bundle;
  return {
    ...bundle,
    sprite: {
      ...bundle.sprite,
      atlas: mergeAtlasRuntimeDefaults(bundle.sprite.atlas)
    }
  };
}
