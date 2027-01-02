import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { getBotPaths } from '../config/paths.js';
import { ensureDir } from '../config/store.js';
import { basename, dirname } from 'node:path';
import {
  DelegationStore,
  type DelegationSessionRecord,
  type UpsertDelegationSessionInput,
} from './delegation-store.js';
import {
  TaskLedgerStore,
  type CreateTaskInput,
  type FinishTaskOutcome,
  type ListTasksOptions,
  type TaskKind,
  type TaskRunRecord,
  type TaskStatus,
  type TerminalTaskStatus,
  type UpdateTaskPatch,
} from './task-ledger-store.js';

export type {
  CreateTaskInput,
  DelegationSessionRecord,
  FinishTaskOutcome,
  ListTasksOptions,
  TaskKind,
  TaskRunRecord,
  TaskStatus,
  TerminalTaskStatus,
  UpdateTaskPatch,
  UpsertDelegationSessionInput,
};

export interface SessionRecord {
  id: string;
  chatKey: string;
  channelId: string;
  agySessionId: string;
  title: string;
  model: string | null;
  effort: string | null;
  mode: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface MessageRecord {
  id: number;
  sessionId: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  toolSummaryJson: string | null;
  createdAt: number;
}

export interface MemoryNoteRecord {
  id: string;
  scope: 'memory' | 'user';
  category: string;
  key: string;
  content: string;
  salience: number;
  accessCount: number;
  sourceSessionId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface EvolutionProposalRecord {
  id: string;
  targetType: 'skill_create' | 'skill_patch' | 'rule_update';
  targetName: string;
  targetPath: string;
  rationale: string;
  diffText: string;
  fullContent: string;
  status: 'pending' | 'approved' | 'rejected' | 'applied';
  notifyChatKey: string | null;
  cardMessageId: string | null;
  gitCommit: string | null;
  createdAt: number;
  resolvedAt: number | null;
}

export interface OutboundArtifactQueueItem {
  id: string;
  chatKey: string;
  filePath: string;
  caption: string | null;
  status: 'pending' | 'sent' | 'failed';
  createdAt: number;
}

export type CronJobType = 'prompt' | 'text' | 'usage_report';

export type CronExecutionMode = 'acp' | 'headless';

export interface CronJobRecord {
  id: string;
  name: string;
  schedule: string;
  timezone: string;
  jobType: CronJobType;
  executionMode: CronExecutionMode;
  prompt: string;
  model: string | null;
  preflightCmd: string | null;
  silentToken: string | null;
  channelId: string;
  chatId: string;
  chatType: 'p2p' | 'group';
  threadId: string | null;
  enabled: boolean;
  lastRunAt: number | null;
  lastStatus: 'ok' | 'skipped' | 'error' | null;
  lastError: string | null;
  lastSummary: string | null;
  nextRunAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface CronRunRecord {
  id: number;
  jobId: string;
  startedAt: number;
  finishedAt: number;
  status: 'ok' | 'skipped' | 'error';
  summary: string | null;
  error: string | null;
}

export interface BroadcastMessageRecord {
  messageId: string;
  channelId: string;
  chatId: string;
  kind: 'cron' | 'quota_alert' | 'webhook';
  sourceId: string | null;
  title: string;
  summary: string;
  metaJson: string | null;
  createdAt: number;
}

export interface WebhookRunRecord {
  id: number;
  hookId: string;
  event: string;
  source: string;
  subject: string;
  status: 'ok' | 'suppressed' | 'error';
  delivered: boolean;
  summary: string | null;
  error: string | null;
  createdAt: number;
}

export interface SkillUsageRecord {
  skillName: string;
  callCount: number;
  lastUsedAt: number;
  lastSessionId: string | null;
}

export interface QuotaAlertStateRecord {
  alertKey: string;
  lastLevel: string;
  lastPct: number;
  resetTime: string;
  notifiedAt: number;
}

export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

export class BotSqliteStore {
  private readonly db: DatabaseSync;
  readonly taskLedger: TaskLedgerStore;
  readonly delegationStore: DelegationStore;
  private ftsEnabled = false;
  private txDepth = 0;

  constructor(dbPath: string, botId?: string) {
    ensureDir(dirname(dbPath));
    this.db = new DatabaseSync(dbPath);
    try {
      this.db.exec('PRAGMA busy_timeout = 5000;');
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.migrate();
      const dirName = basename(dirname(dbPath));
      const resolvedBotId =
        botId?.trim() || (dirName && dirName !== '.' && dirName !== '/' ? dirName : 'default');
      this.taskLedger = new TaskLedgerStore(this.db, resolvedBotId);
      this.delegationStore = new DelegationStore(this.db, resolvedBotId);
    } catch (err) {
      try {
        this.db.close();
      } catch {
        // ignore close error on init failure
      }
      throw err;
    }
  }

  static forBot(botId: string, customHome?: string): BotSqliteStore {
    return new BotSqliteStore(getBotPaths(botId, customHome).stateDbFile, botId);
  }

  close(): void {
    this.db.close();
  }

  runInTransaction<T>(fn: () => T): T {
    const depth = this.txDepth;
    if (depth === 0) {
      this.db.exec('BEGIN IMMEDIATE;');
    } else {
      this.db.exec(`SAVEPOINT agy_sp_${depth};`);
    }
    this.txDepth = depth + 1;
    try {
      const result = fn();
      if (result && typeof (result as { then?: unknown }).then === 'function') {
        throw new TypeError('runInTransaction callback must be synchronous');
      }
      if (depth === 0) {
        this.db.exec('COMMIT;');
      } else {
        this.db.exec(`RELEASE SAVEPOINT agy_sp_${depth};`);
      }
      return result;
    } catch (err) {
      try {
        if (depth === 0) {
          this.db.exec('ROLLBACK;');
        } else {
          this.db.exec(`ROLLBACK TO SAVEPOINT agy_sp_${depth};`);
          this.db.exec(`RELEASE SAVEPOINT agy_sp_${depth};`);
        }
      } catch {
        // ignore rollback error
      }
      throw err;
    } finally {
      this.txDepth = depth;
    }
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        chat_key TEXT NOT NULL UNIQUE,
        channel_id TEXT NOT NULL,
        agy_session_id TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        model TEXT,
        effort TEXT,
        mode TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        tool_summary_json TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, id DESC);

      CREATE TABLE IF NOT EXISTS memory_notes (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL CHECK(scope IN ('memory', 'user')),
        category TEXT NOT NULL DEFAULT 'general',
        key TEXT NOT NULL,
        content TEXT NOT NULL,
        salience REAL NOT NULL DEFAULT 0.5,
        access_count INTEGER NOT NULL DEFAULT 0,
        source_session_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(scope, key)
      );

      CREATE TABLE IF NOT EXISTS evolution_proposals (
        id TEXT PRIMARY KEY,
        target_type TEXT NOT NULL,
        target_name TEXT NOT NULL,
        target_path TEXT NOT NULL,
        rationale TEXT NOT NULL,
        diff_text TEXT NOT NULL,
        full_content TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        notify_chat_key TEXT,
        card_message_id TEXT,
        git_commit TEXT,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS outbound_artifacts_queue (
        id TEXT PRIMARY KEY,
        chat_key TEXT NOT NULL,
        file_path TEXT NOT NULL,
        caption TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS cron_jobs (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        schedule TEXT NOT NULL,
        timezone TEXT NOT NULL DEFAULT 'auto',
        job_type TEXT NOT NULL DEFAULT 'prompt',
        execution_mode TEXT NOT NULL DEFAULT 'acp',
        prompt TEXT NOT NULL DEFAULT '',
        model TEXT,
        preflight_cmd TEXT,
        silent_token TEXT,
        channel_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        chat_type TEXT NOT NULL DEFAULT 'p2p',
        thread_id TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_run_at INTEGER,
        last_status TEXT,
        last_error TEXT,
        last_summary TEXT,
        next_run_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_cron_jobs_enabled_next ON cron_jobs(enabled, next_run_at);

      CREATE TABLE IF NOT EXISTS cron_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        finished_at INTEGER NOT NULL,
        status TEXT NOT NULL,
        summary TEXT,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_cron_runs_job ON cron_runs(job_id, id DESC);

      CREATE TABLE IF NOT EXISTS quota_alert_state (
        alert_key TEXT PRIMARY KEY,
        last_level TEXT NOT NULL,
        last_pct INTEGER NOT NULL,
        reset_time TEXT NOT NULL DEFAULT '',
        notified_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS broadcast_messages (
        message_id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        source_id TEXT,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        meta_json TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_broadcast_created ON broadcast_messages(created_at DESC);

      CREATE TABLE IF NOT EXISTS skill_usage (
        skill_name TEXT PRIMARY KEY,
        call_count INTEGER NOT NULL DEFAULT 0,
        last_used_at INTEGER NOT NULL,
        last_session_id TEXT
      );

      CREATE TABLE IF NOT EXISTS kv_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS webhook_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        hook_id TEXT NOT NULL,
        event TEXT NOT NULL,
        source TEXT NOT NULL,
        subject TEXT NOT NULL,
        status TEXT NOT NULL,
        delivered INTEGER NOT NULL DEFAULT 0,
        summary TEXT,
        error TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_webhook_runs_created ON webhook_runs(created_at DESC);
    `);
    this.ensureColumn('cron_jobs', 'preflight_cmd', 'TEXT');
    this.ensureColumn('cron_jobs', 'silent_token', 'TEXT');
    this.ensureColumn('cron_jobs', 'execution_mode', "TEXT NOT NULL DEFAULT 'acp'");

    // Enable FTS5 full-text index when supported by the runtime SQLite build
    // (Node 22.13–22.15 may omit SQLITE_ENABLE_FTS5; searchMessages gracefully falls back to LIKE).
    try {
      const hadFtsTable = Boolean(
        this.db
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages_fts'")
          .get(),
      );
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
          content,
          session_id UNINDEXED,
          role UNINDEXED,
          content='messages',
          content_rowid='id'
        );

        CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
          INSERT INTO messages_fts(rowid, content, session_id, role)
          VALUES (new.id, new.content, new.session_id, new.role);
        END;

        CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
          INSERT INTO messages_fts(messages_fts, rowid, content, session_id, role)
          VALUES ('delete', old.id, old.content, old.session_id, old.role);
        END;
      `);
      if (!hadFtsTable) {
        const msgCountRow = this.db
          .prepare('SELECT COUNT(*) AS cnt FROM messages')
          .get() as { cnt?: number } | undefined;
        if (Number(msgCountRow?.cnt ?? 0) > 0) {
          const docSizeRow = this.db
            .prepare('SELECT COUNT(*) AS cnt FROM messages_fts_docsize')
            .get() as { cnt?: number } | undefined;
          if (Number(docSizeRow?.cnt ?? 0) === 0) {
            this.db.exec(`INSERT INTO messages_fts(messages_fts) VALUES('rebuild');`);
          }
        }
      }
      this.ftsEnabled = true;
    } catch {
      this.ftsEnabled = false;
    }
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  // ── Sessions ─────────────────────────────────────────────────────────────

  getSessionByChatKey(chatKey: string): SessionRecord | null {
    const row = this.db
      .prepare('SELECT * FROM sessions WHERE chat_key = ?')
      .get(chatKey) as Record<string, unknown> | undefined;
    return row ? this.mapSession(row) : null;
  }

  upsertSession(input: {
    chatKey: string;
    channelId: string;
    agySessionId: string;
    title?: string;
    model?: string | null;
    effort?: string | null;
    mode?: string | null;
  }): SessionRecord {
    return this.runInTransaction(() => {
      const now = Date.now();
      const existing = this.getSessionByChatKey(input.chatKey);
      if (existing) {
        this.db
          .prepare(
            `UPDATE sessions
             SET agy_session_id = ?, channel_id = ?, title = ?, model = ?, effort = ?, mode = ?, updated_at = ?
             WHERE chat_key = ?`,
          )
          .run(
            input.agySessionId,
            input.channelId,
            input.title ?? existing.title,
            input.model !== undefined ? input.model : existing.model,
            input.effort !== undefined ? input.effort : existing.effort,
            input.mode !== undefined ? input.mode : existing.mode,
            now,
            input.chatKey,
          );
        return this.getSessionByChatKey(input.chatKey)!;
      }

      const id = randomUUID();
      this.db
        .prepare(
          `INSERT INTO sessions (id, chat_key, channel_id, agy_session_id, title, model, effort, mode, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.chatKey,
          input.channelId,
          input.agySessionId,
          input.title ?? '',
          input.model ?? null,
          input.effort ?? null,
          input.mode ?? null,
          now,
          now,
        );
      return this.getSessionByChatKey(input.chatKey)!;
    });
  }

  listSessions(limit = 20): SessionRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM sessions ORDER BY updated_at DESC LIMIT ?')
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSession(r));
  }

  private mapSession(row: Record<string, unknown>): SessionRecord {
    return {
      id: String(row.id),
      chatKey: String(row.chat_key),
      channelId: String(row.channel_id),
      agySessionId: String(row.agy_session_id),
      title: String(row.title ?? ''),
      model: row.model ? String(row.model) : null,
      effort: row.effort ? String(row.effort) : null,
      mode: row.mode ? String(row.mode) : null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  // ── Messages & FTS5 Search ───────────────────────────────────────────────

  appendMessage(input: {
    sessionId: string;
    role: 'user' | 'assistant' | 'system';
    content: string;
    toolSummaryJson?: string | null;
  }): number {
    const res = this.db
      .prepare(
        `INSERT INTO messages (session_id, role, content, tool_summary_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(input.sessionId, input.role, input.content, input.toolSummaryJson ?? null, Date.now());
    return Number(res.lastInsertRowid);
  }

  getRecentMessages(sessionId: string, limit = 6): MessageRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY id DESC LIMIT ?')
      .all(sessionId, limit) as Array<Record<string, unknown>>;
    return rows.reverse().map((r) => this.mapMessage(r));
  }

  getRecentBotMessages(limit = 12): MessageRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM messages ORDER BY id DESC LIMIT ?')
      .all(limit) as Array<Record<string, unknown>>;
    return rows.reverse().map((r) => this.mapMessage(r));
  }

  searchMessages(query: string, limit = 10): MessageRecord[] {
    const cleaned = query.trim();
    if (!cleaned) return [];

    // Try FTS5 MATCH first when available (works great for English/tokenized queries)
    if (this.ftsEnabled) {
      try {
        const ftsQuery = cleaned
          .split(/\s+/)
          .filter(Boolean)
          .map((tok) => `"${tok.replace(/"/g, '""')}"`)
          .join(' OR ');
        if (ftsQuery) {
          const rows = this.db
            .prepare(
              `SELECT m.* FROM messages_fts f
               JOIN messages m ON m.id = f.rowid
               WHERE messages_fts MATCH ?
               ORDER BY bm25(messages_fts)
               LIMIT ?`,
            )
            .all(ftsQuery, limit) as Array<Record<string, unknown>>;
          if (rows.length > 0) {
            return rows.map((r) => this.mapMessage(r));
          }
        }
      } catch {
        // Fall back to LIKE below on syntax issues or CJK substring queries
      }
    }

    // Fallback LIKE search for CJK unspaced substrings and non-FTS5 SQLite builds
    const terms = cleaned.split(/\s+/).filter(Boolean).slice(0, 8);
    if (terms.length === 0) return [];

    const andWhere = terms.map(() => "content LIKE ? ESCAPE '\\'").join(' AND ');
    const andParams = terms.map((t) => `%${escapeLikePattern(t)}%`);
    const andRows = this.db
      .prepare(`SELECT * FROM messages WHERE ${andWhere} ORDER BY id DESC LIMIT ?`)
      .all(...andParams, limit) as Array<Record<string, unknown>>;
    if (andRows.length > 0 || terms.length === 1) {
      return andRows.map((r) => this.mapMessage(r));
    }

    // If multi-term AND had no hits, fall back to OR ranked by matched term count
    const orWhere = terms.map(() => "content LIKE ? ESCAPE '\\'").join(' OR ');
    const scoreExpr = terms
      .map(() => "(CASE WHEN content LIKE ? ESCAPE '\\' THEN 1 ELSE 0 END)")
      .join(' + ');
    const orRows = this.db
      .prepare(
        `SELECT * FROM messages
         WHERE ${orWhere}
         ORDER BY (${scoreExpr}) DESC, id DESC
         LIMIT ?`,
      )
      .all(...andParams, ...andParams, limit) as Array<Record<string, unknown>>;
    return orRows.map((r) => this.mapMessage(r));
  }

  private mapMessage(row: Record<string, unknown>): MessageRecord {
    return {
      id: Number(row.id),
      sessionId: String(row.session_id),
      role: row.role as 'user' | 'assistant' | 'system',
      content: String(row.content),
      toolSummaryJson: row.tool_summary_json ? String(row.tool_summary_json) : null,
      createdAt: Number(row.created_at),
    };
  }

  // ── Memory Notes ─────────────────────────────────────────────────────────

  upsertMemoryNote(input: {
    scope: 'memory' | 'user';
    category?: string;
    key: string;
    content: string;
    salience?: number;
    sourceSessionId?: string | null;
  }): MemoryNoteRecord {
    return this.runInTransaction(() => {
      const now = Date.now();
      const category = input.category?.trim() || 'general';
      const salience = Math.max(0, Math.min(1, input.salience ?? 0.7));
      const id = randomUUID();

      this.db
        .prepare(
          `INSERT INTO memory_notes (id, scope, category, key, content, salience, access_count, source_session_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
           ON CONFLICT(scope, key) DO UPDATE SET
             category = excluded.category,
             content = excluded.content,
             salience = excluded.salience,
             access_count = memory_notes.access_count + 1,
             source_session_id = COALESCE(excluded.source_session_id, memory_notes.source_session_id),
             updated_at = excluded.updated_at`,
        )
        .run(
          id,
          input.scope,
          category,
          input.key,
          input.content,
          salience,
          input.sourceSessionId ?? null,
          now,
          now,
        );

      return this.mapMemoryNote(
        this.db
          .prepare('SELECT * FROM memory_notes WHERE scope = ? AND key = ?')
          .get(input.scope, input.key) as Record<string, unknown>,
      );
    });
  }

  deleteMemoryNote(idOrKey: string, scope?: 'memory' | 'user'): boolean {
    const res = scope
      ? this.db
          .prepare('DELETE FROM memory_notes WHERE scope = ? AND (id = ? OR key = ?)')
          .run(scope, idOrKey, idOrKey)
      : this.db
          .prepare('DELETE FROM memory_notes WHERE id = ? OR key = ?')
          .run(idOrKey, idOrKey);
    return Number(res.changes) > 0;
  }

  listMemoryNotes(scope?: 'memory' | 'user'): MemoryNoteRecord[] {
    const rows = scope
      ? (this.db
          .prepare(
            'SELECT * FROM memory_notes WHERE scope = ? ORDER BY salience DESC, updated_at DESC',
          )
          .all(scope) as Array<Record<string, unknown>>)
      : (this.db
          .prepare('SELECT * FROM memory_notes ORDER BY scope ASC, salience DESC, updated_at DESC')
          .all() as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapMemoryNote(r));
  }

  searchMemoryNotes(query: string, limit = 10): MemoryNoteRecord[] {
    const cleaned = query.trim();
    if (!cleaned) return [];
    const terms = cleaned.split(/\s+/).filter(Boolean).slice(0, 8);
    if (terms.length === 0) return [];

    const where = terms
      .map(() => "(key LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\' OR category LIKE ? ESCAPE '\\')")
      .join(' AND ');
    const params: string[] = [];
    for (const t of terms) {
      const pattern = `%${escapeLikePattern(t)}%`;
      params.push(pattern, pattern, pattern);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM memory_notes
         WHERE ${where}
         ORDER BY salience DESC, updated_at DESC
         LIMIT ?`,
      )
      .all(...params, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapMemoryNote(r));
  }

  private mapMemoryNote(row: Record<string, unknown>): MemoryNoteRecord {
    return {
      id: String(row.id),
      scope: row.scope as 'memory' | 'user',
      category: String(row.category),
      key: String(row.key),
      content: String(row.content),
      salience: Number(row.salience),
      accessCount: Number(row.access_count),
      sourceSessionId: row.source_session_id ? String(row.source_session_id) : null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  // ── Evolution Proposals ──────────────────────────────────────────────────

  insertProposal(input: {
    id?: string;
    targetType: 'skill_create' | 'skill_patch' | 'rule_update';
    targetName: string;
    targetPath: string;
    rationale: string;
    diffText: string;
    fullContent: string;
    status?: 'pending' | 'approved' | 'rejected' | 'applied';
    notifyChatKey?: string | null;
    cardMessageId?: string | null;
    gitCommit?: string | null;
  }): EvolutionProposalRecord {
    const id = input.id ?? `prop_${randomUUID().slice(0, 8)}`;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO evolution_proposals (id, target_type, target_name, target_path, rationale, diff_text, full_content, status, notify_chat_key, card_message_id, git_commit, created_at, resolved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.targetType,
        input.targetName,
        input.targetPath,
        input.rationale,
        input.diffText,
        input.fullContent,
        input.status ?? 'pending',
        input.notifyChatKey ?? null,
        input.cardMessageId ?? null,
        input.gitCommit ?? null,
        now,
        input.status === 'applied' ? now : null,
      );
    return this.getProposal(id)!;
  }

  getProposal(id: string): EvolutionProposalRecord | null {
    const row = this.db
      .prepare('SELECT * FROM evolution_proposals WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapProposal(row) : null;
  }

  listProposals(status?: string): EvolutionProposalRecord[] {
    const rows = status
      ? (this.db
          .prepare('SELECT * FROM evolution_proposals WHERE status = ? ORDER BY created_at DESC')
          .all(status) as Array<Record<string, unknown>>)
      : (this.db
          .prepare('SELECT * FROM evolution_proposals ORDER BY created_at DESC')
          .all() as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapProposal(r));
  }

  updateProposalStatus(
    id: string,
    updates: {
      status: 'pending' | 'approved' | 'rejected' | 'applied';
      gitCommit?: string | null;
      cardMessageId?: string | null;
    },
  ): EvolutionProposalRecord | null {
    const resolvedAt = updates.status === 'pending' ? null : Date.now();
    this.db
      .prepare(
        `UPDATE evolution_proposals
         SET status = ?,
             git_commit = COALESCE(?, git_commit),
             card_message_id = COALESCE(?, card_message_id),
             resolved_at = COALESCE(?, resolved_at)
         WHERE id = ?`,
      )
      .run(updates.status, updates.gitCommit ?? null, updates.cardMessageId ?? null, resolvedAt, id);
    return this.getProposal(id);
  }

  updateProposalStatusIfPending(
    id: string,
    updates: {
      status: 'approved' | 'rejected' | 'applied';
      gitCommit?: string | null;
      cardMessageId?: string | null;
    },
  ): EvolutionProposalRecord | null {
    return this.runInTransaction(() => {
      const resolvedAt = Date.now();
      const res = this.db
        .prepare(
          `UPDATE evolution_proposals
           SET status = ?,
               git_commit = COALESCE(?, git_commit),
               card_message_id = COALESCE(?, card_message_id),
               resolved_at = COALESCE(?, resolved_at)
           WHERE id = ? AND status = 'pending'`,
        )
        .run(
          updates.status,
          updates.gitCommit ?? null,
          updates.cardMessageId ?? null,
          resolvedAt,
          id,
        );
      if (Number(res.changes ?? 0) === 0) {
        return null;
      }
      return this.getProposal(id);
    });
  }

  private mapProposal(row: Record<string, unknown>): EvolutionProposalRecord {
    return {
      id: String(row.id),
      targetType: row.target_type as EvolutionProposalRecord['targetType'],
      targetName: String(row.target_name),
      targetPath: String(row.target_path),
      rationale: String(row.rationale),
      diffText: String(row.diff_text),
      fullContent: String(row.full_content),
      status: row.status as EvolutionProposalRecord['status'],
      notifyChatKey: row.notify_chat_key ? String(row.notify_chat_key) : null,
      cardMessageId: row.card_message_id ? String(row.card_message_id) : null,
      gitCommit: row.git_commit ? String(row.git_commit) : null,
      createdAt: Number(row.created_at),
      resolvedAt: row.resolved_at !== null && row.resolved_at !== undefined ? Number(row.resolved_at) : null,
    };
  }

  // ── Outbound Artifact Queue ──────────────────────────────────────────────

  enqueueOutboundArtifact(chatKey: string, filePath: string, caption?: string): OutboundArtifactQueueItem {
    const id = `art_${randomUUID().slice(0, 8)}`;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO outbound_artifacts_queue (id, chat_key, file_path, caption, status, created_at)
         VALUES (?, ?, ?, ?, 'pending', ?)`,
      )
      .run(id, chatKey, filePath, caption ?? null, now);
    return { id, chatKey, filePath, caption: caption ?? null, status: 'pending', createdAt: now };
  }

  claimPendingOutboundArtifacts(chatKey: string): OutboundArtifactQueueItem[] {
    return this.runInTransaction(() => {
      const rows = this.db
        .prepare(
          `SELECT * FROM outbound_artifacts_queue WHERE chat_key = ? AND status = 'pending' ORDER BY created_at ASC`,
        )
        .all(chatKey) as Array<Record<string, unknown>>;
      if (rows.length === 0) return [];
      const stmt = this.db.prepare(
        `UPDATE outbound_artifacts_queue SET status = 'sent' WHERE id = ? AND status = 'pending'`,
      );
      const claimed: OutboundArtifactQueueItem[] = [];
      for (const r of rows) {
        const id = String(r.id);
        const res = stmt.run(id);
        if (Number(res.changes ?? 0) > 0) {
          claimed.push({
            id,
            chatKey: String(r.chat_key),
            filePath: String(r.file_path),
            caption: r.caption ? String(r.caption) : null,
            status: 'sent' as const,
            createdAt: Number(r.created_at),
          });
        }
      }
      return claimed;
    });
  }

  // ── Cron Jobs & Run History ──────────────────────────────────────────────

  createCronJob(input: {
    id?: string;
    name: string;
    schedule: string;
    timezone?: string;
    jobType?: CronJobType;
    executionMode?: CronExecutionMode;
    prompt: string;
    model?: string | null;
    preflightCmd?: string | null;
    silentToken?: string | null;
    channelId: string;
    chatId: string;
    chatType?: 'p2p' | 'group';
    threadId?: string | null;
    enabled?: boolean;
    nextRunAt?: number | null;
  }): CronJobRecord {
    const id = input.id ?? `cron_${randomUUID().slice(0, 8)}`;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO cron_jobs (
           id, name, schedule, timezone, job_type, execution_mode, prompt, model,
           preflight_cmd, silent_token,
           channel_id, chat_id, chat_type, thread_id, enabled,
           next_run_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.name,
        input.schedule,
        input.timezone ?? 'auto',
        input.jobType ?? 'prompt',
        input.executionMode === 'headless' ? 'headless' : 'acp',
        input.prompt,
        input.model ?? null,
        input.preflightCmd ?? null,
        input.silentToken ?? null,
        input.channelId,
        input.chatId,
        input.chatType ?? 'p2p',
        input.threadId ?? null,
        input.enabled === false ? 0 : 1,
        input.nextRunAt ?? null,
        now,
        now,
      );
    return this.getCronJob(id)!;
  }

  getCronJob(id: string): CronJobRecord | null {
    const row = this.db
      .prepare('SELECT * FROM cron_jobs WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapCronJob(row) : null;
  }

  listCronJobs(options?: { enabledOnly?: boolean }): CronJobRecord[] {
    const rows = options?.enabledOnly
      ? (this.db
          .prepare('SELECT * FROM cron_jobs WHERE enabled = 1 ORDER BY created_at ASC')
          .all() as Array<Record<string, unknown>>)
      : (this.db
          .prepare('SELECT * FROM cron_jobs ORDER BY created_at ASC')
          .all() as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapCronJob(r));
  }

  updateCronJob(
    id: string,
    patch: Partial<{
      name: string;
      schedule: string;
      timezone: string;
      jobType: CronJobType;
      executionMode: CronExecutionMode;
      prompt: string;
      model: string | null;
      preflightCmd: string | null;
      silentToken: string | null;
      channelId: string;
      chatId: string;
      chatType: 'p2p' | 'group';
      threadId: string | null;
      enabled: boolean;
      lastRunAt: number | null;
      lastStatus: 'ok' | 'skipped' | 'error' | null;
      lastError: string | null;
      lastSummary: string | null;
      nextRunAt: number | null;
    }>,
  ): CronJobRecord | null {
    return this.runInTransaction(() => {
      const existing = this.getCronJob(id);
      if (!existing) return null;
      const now = Date.now();
      this.db
        .prepare(
          `UPDATE cron_jobs
           SET name = ?, schedule = ?, timezone = ?, job_type = ?, execution_mode = ?, prompt = ?, model = ?,
               preflight_cmd = ?, silent_token = ?,
               channel_id = ?, chat_id = ?, chat_type = ?, thread_id = ?, enabled = ?,
               last_run_at = ?, last_status = ?, last_error = ?, last_summary = ?,
               next_run_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          patch.name ?? existing.name,
          patch.schedule ?? existing.schedule,
          patch.timezone ?? existing.timezone,
          patch.jobType ?? existing.jobType,
          patch.executionMode ?? existing.executionMode,
          patch.prompt ?? existing.prompt,
          patch.model !== undefined ? patch.model : existing.model,
          patch.preflightCmd !== undefined ? patch.preflightCmd : existing.preflightCmd,
          patch.silentToken !== undefined ? patch.silentToken : existing.silentToken,
          patch.channelId ?? existing.channelId,
          patch.chatId ?? existing.chatId,
          patch.chatType ?? existing.chatType,
          patch.threadId !== undefined ? patch.threadId : existing.threadId,
          patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled ? 1 : 0,
          patch.lastRunAt !== undefined ? patch.lastRunAt : existing.lastRunAt,
          patch.lastStatus !== undefined ? patch.lastStatus : existing.lastStatus,
          patch.lastError !== undefined ? patch.lastError : existing.lastError,
          patch.lastSummary !== undefined ? patch.lastSummary : existing.lastSummary,
          patch.nextRunAt !== undefined ? patch.nextRunAt : existing.nextRunAt,
          now,
          id,
        );
      return this.getCronJob(id);
    });
  }

  deleteCronJob(id: string): boolean {
    const res = this.db.prepare('DELETE FROM cron_jobs WHERE id = ?').run(id);
    this.db.prepare('DELETE FROM cron_runs WHERE job_id = ?').run(id);
    return Number(res.changes ?? 0) > 0;
  }

  recordCronRun(input: {
    jobId: string;
    startedAt: number;
    finishedAt: number;
    status: 'ok' | 'skipped' | 'error';
    summary?: string | null;
    error?: string | null;
  }): void {
    this.db
      .prepare(
        `INSERT INTO cron_runs (job_id, started_at, finished_at, status, summary, error)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.jobId,
        input.startedAt,
        input.finishedAt,
        input.status,
        input.summary ?? null,
        input.error ?? null,
      );
    // Keep last 50 runs per job
    this.db
      .prepare(
        `DELETE FROM cron_runs
         WHERE job_id = ?
           AND id NOT IN (
             SELECT id FROM cron_runs WHERE job_id = ? ORDER BY id DESC LIMIT 50
           )`,
      )
      .run(input.jobId, input.jobId);
  }

  listCronRuns(jobId: string, limit = 10): CronRunRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM cron_runs WHERE job_id = ? ORDER BY id DESC LIMIT ?')
      .all(jobId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      jobId: String(r.job_id),
      startedAt: Number(r.started_at),
      finishedAt: Number(r.finished_at),
      status: r.status === 'error' ? 'error' : r.status === 'skipped' ? 'skipped' : 'ok',
      summary: r.summary ? String(r.summary) : null,
      error: r.error ? String(r.error) : null,
    }));
  }

  private mapCronJob(row: Record<string, unknown>): CronJobRecord {
    return {
      id: String(row.id),
      name: String(row.name),
      schedule: String(row.schedule),
      timezone: String(row.timezone || 'auto'),
      jobType: (row.job_type as CronJobType) || 'prompt',
      executionMode: row.execution_mode === 'headless' ? 'headless' : 'acp',
      prompt: String(row.prompt ?? ''),
      model: row.model ? String(row.model) : null,
      preflightCmd: row.preflight_cmd ? String(row.preflight_cmd) : null,
      silentToken: row.silent_token ? String(row.silent_token) : null,
      channelId: String(row.channel_id),
      chatId: String(row.chat_id),
      chatType: row.chat_type === 'group' ? 'group' : 'p2p',
      threadId: row.thread_id ? String(row.thread_id) : null,
      enabled: Number(row.enabled) === 1,
      lastRunAt: row.last_run_at !== null && row.last_run_at !== undefined ? Number(row.last_run_at) : null,
      lastStatus:
        row.last_status === 'ok' || row.last_status === 'skipped' || row.last_status === 'error'
          ? row.last_status
          : null,
      lastError: row.last_error ? String(row.last_error) : null,
      lastSummary: row.last_summary ? String(row.last_summary) : null,
      nextRunAt: row.next_run_at !== null && row.next_run_at !== undefined ? Number(row.next_run_at) : null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  // ── Quota Alert Deduplication State ──────────────────────────────────────

  getQuotaAlertState(alertKey: string): QuotaAlertStateRecord | null {
    const row = this.db
      .prepare('SELECT * FROM quota_alert_state WHERE alert_key = ?')
      .get(alertKey) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      alertKey: String(row.alert_key),
      lastLevel: String(row.last_level),
      lastPct: Number(row.last_pct),
      resetTime: String(row.reset_time ?? ''),
      notifiedAt: Number(row.notified_at),
    };
  }

  upsertQuotaAlertState(record: QuotaAlertStateRecord): void {
    this.db
      .prepare(
        `INSERT INTO quota_alert_state (alert_key, last_level, last_pct, reset_time, notified_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(alert_key) DO UPDATE SET
           last_level = excluded.last_level,
           last_pct = excluded.last_pct,
           reset_time = excluded.reset_time,
           notified_at = excluded.notified_at`,
      )
      .run(
        record.alertKey,
        record.lastLevel,
        record.lastPct,
        record.resetTime,
        record.notifiedAt,
      );
  }

  deleteQuotaAlertState(alertKey: string): void {
    this.db.prepare('DELETE FROM quota_alert_state WHERE alert_key = ?').run(alertKey);
  }

  listQuotaAlertStates(): QuotaAlertStateRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM quota_alert_state ORDER BY notified_at DESC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      alertKey: String(row.alert_key),
      lastLevel: String(row.last_level),
      lastPct: Number(row.last_pct),
      resetTime: String(row.reset_time ?? ''),
      notifiedAt: Number(row.notified_at),
    }));
  }

  // ── Broadcast Message Index (Direct Reply to Cron / Quota Cards) ─────────

  recordBroadcastMessage(input: {
    messageId: string;
    channelId: string;
    chatId: string;
    kind: 'cron' | 'quota_alert' | 'webhook';
    sourceId?: string | null;
    title: string;
    summary: string;
    meta?: Record<string, unknown>;
    createdAt?: number;
  }): void {
    const msgId = input.messageId.trim();
    if (!msgId) return;
    const now = input.createdAt ?? Date.now();
    this.db
      .prepare(
        `INSERT INTO broadcast_messages (
           message_id, channel_id, chat_id, kind, source_id, title, summary, meta_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(message_id) DO UPDATE SET
           title = excluded.title,
           summary = excluded.summary,
           meta_json = excluded.meta_json,
           created_at = excluded.created_at`,
      )
      .run(
        msgId,
        input.channelId,
        input.chatId,
        input.kind,
        input.sourceId ?? null,
        input.title,
        input.summary.slice(0, 4000),
        input.meta ? JSON.stringify(input.meta) : null,
        now,
      );
    // Keep last 200 broadcasts
    this.db
      .prepare(
        `DELETE FROM broadcast_messages
         WHERE message_id NOT IN (
           SELECT message_id FROM broadcast_messages ORDER BY created_at DESC LIMIT 200
         )`,
      )
      .run();
  }

  getBroadcastMessage(messageId: string): BroadcastMessageRecord | null {
    const row = this.db
      .prepare('SELECT * FROM broadcast_messages WHERE message_id = ?')
      .get(messageId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      messageId: String(row.message_id),
      channelId: String(row.channel_id),
      chatId: String(row.chat_id),
      kind:
        row.kind === 'quota_alert'
          ? 'quota_alert'
          : row.kind === 'webhook'
            ? 'webhook'
            : 'cron',
      sourceId: row.source_id ? String(row.source_id) : null,
      title: String(row.title),
      summary: String(row.summary),
      metaJson: row.meta_json ? String(row.meta_json) : null,
      createdAt: Number(row.created_at),
    };
  }

  // ── Skill Usage Telemetry ────────────────────────────────────────────────

  recordSkillUsage(skillName: string, sessionId?: string | null, usedAt = Date.now()): void {
    const normalized = skillName.trim();
    if (!normalized) return;
    this.db
      .prepare(
        `INSERT INTO skill_usage (skill_name, call_count, last_used_at, last_session_id)
         VALUES (?, 1, ?, ?)
         ON CONFLICT(skill_name) DO UPDATE SET
           call_count = skill_usage.call_count + 1,
           last_used_at = MAX(skill_usage.last_used_at, excluded.last_used_at),
           last_session_id = COALESCE(excluded.last_session_id, skill_usage.last_session_id)`,
      )
      .run(normalized, usedAt, sessionId ?? null);
  }

  listSkillUsage(): SkillUsageRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM skill_usage ORDER BY call_count DESC, last_used_at DESC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      skillName: String(row.skill_name),
      callCount: Number(row.call_count),
      lastUsedAt: Number(row.last_used_at),
      lastSessionId: row.last_session_id ? String(row.last_session_id) : null,
    }));
  }

  // ── Generic Key-Value State (e.g. reflection cursor) ─────────────────────

  getKv(key: string): string | null {
    const row = this.db
      .prepare('SELECT value FROM kv_state WHERE key = ?')
      .get(key) as { value?: unknown } | undefined;
    return row && typeof row.value === 'string' ? row.value : null;
  }

  setKv(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO kv_state (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           updated_at = excluded.updated_at`,
      )
      .run(key, value, Date.now());
  }

  // ── Task Ledger Forwarding Methods ───────────────────────────────────────

  createTaskRun(input: CreateTaskInput): TaskRunRecord {
    return this.taskLedger.createTask(input);
  }

  updateTaskRun(taskId: string, patch: UpdateTaskPatch): TaskRunRecord | null {
    return this.taskLedger.updateTask(taskId, patch);
  }

  finishTaskRun(taskId: string, outcome: FinishTaskOutcome): TaskRunRecord | null {
    return this.taskLedger.finishTask(taskId, outcome);
  }

  getTaskRun(taskId: string): TaskRunRecord | null {
    return this.taskLedger.getTask(taskId);
  }

  listTaskRuns(opts?: ListTasksOptions): TaskRunRecord[] {
    return this.taskLedger.listTasks(opts);
  }

  markRunningTasksInterrupted(reason?: string): number {
    return this.taskLedger.markRunningTasksInterrupted(reason);
  }

  // ── Delegation Session Forwarding Methods ────────────────────────────────

  getDelegationSession(sourceChatKey: string, targetBotId: string): DelegationSessionRecord | null {
    return this.delegationStore.getSession(sourceChatKey, targetBotId);
  }

  upsertDelegationSession(input: UpsertDelegationSessionInput): DelegationSessionRecord {
    return this.delegationStore.upsertSession(input);
  }

  listDelegationSessions(limit?: number): DelegationSessionRecord[] {
    return this.delegationStore.listSessions(limit);
  }

  // ── Webhook Run History ──────────────────────────────────────────────────

  recordWebhookRun(input: Omit<WebhookRunRecord, 'id' | 'createdAt'> & { createdAt?: number }): WebhookRunRecord {
    const createdAt = input.createdAt ?? Date.now();
    const res = this.db
      .prepare(
        `INSERT INTO webhook_runs (hook_id, event, source, subject, status, delivered, summary, error, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.hookId,
        input.event,
        input.source,
        input.subject,
        input.status,
        input.delivered ? 1 : 0,
        input.summary ?? null,
        input.error ?? null,
        createdAt,
      );
    return {
      id: Number(res.lastInsertRowid),
      hookId: input.hookId,
      event: input.event,
      source: input.source,
      subject: input.subject,
      status: input.status,
      delivered: input.delivered,
      summary: input.summary ?? null,
      error: input.error ?? null,
      createdAt,
    };
  }

  listWebhookRuns(hookId?: string, limit = 30): WebhookRunRecord[] {
    const rows = (
      hookId
        ? this.db
            .prepare('SELECT * FROM webhook_runs WHERE hook_id = ? ORDER BY id DESC LIMIT ?')
            .all(hookId, limit)
        : this.db
            .prepare('SELECT * FROM webhook_runs ORDER BY id DESC LIMIT ?')
            .all(limit)
    ) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: Number(row.id),
      hookId: String(row.hook_id),
      event: String(row.event),
      source: String(row.source),
      subject: String(row.subject),
      status:
        row.status === 'suppressed' ? 'suppressed' : row.status === 'error' ? 'error' : 'ok',
      delivered: Number(row.delivered) === 1,
      summary: row.summary ? String(row.summary) : null,
      error: row.error ? String(row.error) : null,
      createdAt: Number(row.created_at),
    }));
  }
}
