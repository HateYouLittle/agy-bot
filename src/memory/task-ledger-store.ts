import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export type TaskKind = 'im_turn' | 'cron' | 'webhook' | 'delegation';

export type TaskStatus =
  | 'queued'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'interrupted';

export type TerminalTaskStatus = Exclude<TaskStatus, 'queued' | 'running'>;

export interface TaskRunRecord {
  taskId: string;
  botId: string;
  kind: TaskKind;
  status: TaskStatus;
  title?: string | null;
  sourceChannelId?: string | null;
  sourceChatId?: string | null;
  parentTaskId?: string | null;
  targetBotId?: string | null;
  sessionId?: string | null;
  requestedModel?: string | null;
  actualModel?: string | null;
  fallbackReason?: string | null;
  toolCallsCount: number;
  durationMs?: number | null;
  summary?: string | null;
  errorMessage?: string | null;
  startedAt: number;
  finishedAt?: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface CreateTaskInput {
  taskId?: string;
  kind: TaskKind;
  status?: TaskStatus;
  title?: string | null;
  sourceChannelId?: string | null;
  sourceChatId?: string | null;
  parentTaskId?: string | null;
  targetBotId?: string | null;
  sessionId?: string | null;
  requestedModel?: string | null;
  actualModel?: string | null;
  fallbackReason?: string | null;
  toolCallsCount?: number;
  durationMs?: number | null;
  summary?: string | null;
  errorMessage?: string | null;
  startedAt?: number;
  finishedAt?: number | null;
  createdAt?: number;
  updatedAt?: number;
}

export interface UpdateTaskPatch {
  status?: TaskStatus;
  title?: string | null;
  targetBotId?: string | null;
  sessionId?: string | null;
  requestedModel?: string | null;
  actualModel?: string | null;
  fallbackReason?: string | null;
  toolCallsCount?: number;
  durationMs?: number | null;
  summary?: string | null;
  errorMessage?: string | null;
  finishedAt?: number | null;
  updatedAt?: number;
}

export interface FinishTaskOutcome {
  status: TerminalTaskStatus;
  durationMs?: number;
  actualModel?: string | null;
  fallbackReason?: string | null;
  toolCallsCount?: number;
  summary?: string | null;
  errorMessage?: string | null;
  finishedAt?: number;
}

export interface ListTasksOptions {
  status?: TaskStatus | TaskStatus[];
  kind?: TaskKind;
  activeOnly?: boolean;
  parentTaskId?: string;
  limit?: number;
}

const VALID_TASK_KINDS = new Set<TaskKind>(['im_turn', 'cron', 'webhook', 'delegation']);
const VALID_TASK_STATUSES = new Set<TaskStatus>([
  'queued',
  'running',
  'succeeded',
  'failed',
  'cancelled',
  'interrupted',
]);
const ACTIVE_STATUSES: readonly TaskStatus[] = ['queued', 'running'];
const TERMINAL_STATUSES = new Set<TaskStatus>([
  'succeeded',
  'failed',
  'cancelled',
  'interrupted',
]);

function nullableString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return String(value);
}

function nullableNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

/**
 * Persistent task ledger backed by standard SQLite SQL (no FTS5 dependency).
 * Works uniformly on Node 22.14+ builds with or without SQLITE_ENABLE_FTS5.
 */
export class TaskLedgerStore {
  private readonly db: DatabaseSync;
  readonly botId: string;

  constructor(db: DatabaseSync, botId: string) {
    this.db = db;
    this.botId = botId;
    this.initSchema();
  }

  initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS task_runs (
        task_id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        title TEXT,
        source_channel_id TEXT,
        source_chat_id TEXT,
        parent_task_id TEXT,
        target_bot_id TEXT,
        session_id TEXT,
        requested_model TEXT,
        actual_model TEXT,
        fallback_reason TEXT,
        tool_calls_count INTEGER NOT NULL DEFAULT 0,
        duration_ms INTEGER,
        summary TEXT,
        error_message TEXT,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_task_runs_status_started
        ON task_runs(bot_id, status, started_at DESC);

      CREATE INDEX IF NOT EXISTS idx_task_runs_parent
        ON task_runs(parent_task_id);

      CREATE INDEX IF NOT EXISTS idx_task_runs_kind_started
        ON task_runs(bot_id, kind, started_at DESC);
    `);
  }

  createTask(input: CreateTaskInput): TaskRunRecord {
    const now = Date.now();
    const taskId = input.taskId?.trim() || `task_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const status: TaskStatus = input.status ?? 'running';
    const startedAt = input.startedAt ?? now;
    const createdAt = input.createdAt ?? now;
    const updatedAt = input.updatedAt ?? now;
    const finishedAt =
      input.finishedAt !== undefined
        ? input.finishedAt
        : TERMINAL_STATUSES.has(status)
          ? now
          : null;
    const toolCallsCount = Math.max(0, Math.trunc(input.toolCallsCount ?? 0));
    const durationMs =
      input.durationMs !== undefined ? input.durationMs : finishedAt !== null ? Math.max(0, finishedAt - startedAt) : null;

    this.db
      .prepare(
        `INSERT INTO task_runs (
           task_id, bot_id, kind, status, title,
           source_channel_id, source_chat_id, parent_task_id, target_bot_id,
           session_id, requested_model, actual_model, fallback_reason,
           tool_calls_count, duration_ms, summary, error_message,
           started_at, finished_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        taskId,
        this.botId,
        input.kind,
        status,
        input.title ?? null,
        input.sourceChannelId ?? null,
        input.sourceChatId ?? null,
        input.parentTaskId ?? null,
        input.targetBotId ?? null,
        input.sessionId ?? null,
        input.requestedModel ?? null,
        input.actualModel ?? null,
        input.fallbackReason ?? null,
        toolCallsCount,
        durationMs,
        input.summary ?? null,
        input.errorMessage ?? null,
        startedAt,
        finishedAt,
        createdAt,
        updatedAt,
      );

    return this.getTask(taskId)!;
  }

  updateTask(taskId: string, patch: UpdateTaskPatch): TaskRunRecord | null {
    const existing = this.getTask(taskId);
    if (!existing) return null;

    const updatedAt = patch.updatedAt ?? Date.now();
    const status = patch.status ?? existing.status;
    const toolCallsCount =
      patch.toolCallsCount !== undefined
        ? Math.max(0, Math.trunc(patch.toolCallsCount))
        : existing.toolCallsCount;

    this.db
      .prepare(
        `UPDATE task_runs
         SET status = ?,
             title = ?,
             target_bot_id = ?,
             session_id = ?,
             requested_model = ?,
             actual_model = ?,
             fallback_reason = ?,
             tool_calls_count = ?,
             duration_ms = ?,
             summary = ?,
             error_message = ?,
             finished_at = ?,
             updated_at = ?
         WHERE task_id = ? AND bot_id = ?`,
      )
      .run(
        status,
        patch.title !== undefined ? patch.title : (existing.title ?? null),
        patch.targetBotId !== undefined ? patch.targetBotId : (existing.targetBotId ?? null),
        patch.sessionId !== undefined ? patch.sessionId : (existing.sessionId ?? null),
        patch.requestedModel !== undefined ? patch.requestedModel : (existing.requestedModel ?? null),
        patch.actualModel !== undefined ? patch.actualModel : (existing.actualModel ?? null),
        patch.fallbackReason !== undefined ? patch.fallbackReason : (existing.fallbackReason ?? null),
        toolCallsCount,
        patch.durationMs !== undefined ? patch.durationMs : (existing.durationMs ?? null),
        patch.summary !== undefined ? patch.summary : (existing.summary ?? null),
        patch.errorMessage !== undefined ? patch.errorMessage : (existing.errorMessage ?? null),
        patch.finishedAt !== undefined ? patch.finishedAt : (existing.finishedAt ?? null),
        updatedAt,
        taskId,
        this.botId,
      );

    return this.getTask(taskId);
  }

  finishTask(taskId: string, outcome: FinishTaskOutcome): TaskRunRecord | null {
    const existing = this.getTask(taskId);
    if (!existing) return null;
    if (TERMINAL_STATUSES.has(existing.status)) {
      return existing;
    }

    const finishedAt = outcome.finishedAt ?? Date.now();
    const durationMs =
      outcome.durationMs !== undefined
        ? Math.max(0, Math.trunc(outcome.durationMs))
        : Math.max(0, finishedAt - existing.startedAt);
    const toolCallsCount =
      outcome.toolCallsCount !== undefined
        ? Math.max(0, Math.trunc(outcome.toolCallsCount))
        : existing.toolCallsCount;

    this.db
      .prepare(
        `UPDATE task_runs
         SET status = ?,
             finished_at = ?,
             duration_ms = ?,
             actual_model = ?,
             fallback_reason = ?,
             tool_calls_count = ?,
             summary = ?,
             error_message = ?,
             updated_at = ?
         WHERE task_id = ? AND bot_id = ? AND status IN ('queued', 'running')`,
      )
      .run(
        outcome.status,
        finishedAt,
        durationMs,
        outcome.actualModel !== undefined ? outcome.actualModel : (existing.actualModel ?? null),
        outcome.fallbackReason !== undefined ? outcome.fallbackReason : (existing.fallbackReason ?? null),
        toolCallsCount,
        outcome.summary !== undefined ? outcome.summary : (existing.summary ?? null),
        outcome.errorMessage !== undefined ? outcome.errorMessage : (existing.errorMessage ?? null),
        finishedAt,
        taskId,
        this.botId,
      );

    return this.getTask(taskId);
  }

  getTask(taskId: string): TaskRunRecord | null {
    const row = this.db
      .prepare('SELECT * FROM task_runs WHERE task_id = ? AND bot_id = ?')
      .get(taskId, this.botId) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : null;
  }

  listTasks(opts?: ListTasksOptions): TaskRunRecord[] {
    const limit = opts?.limit !== undefined ? Math.trunc(opts.limit) : 50;
    if (limit <= 0) return [];
    const safeLimit = Math.min(limit, 1000);

    const conditions: string[] = ['bot_id = ?'];
    const params: Array<string | number> = [this.botId];

    if (opts?.status !== undefined) {
      const requested = Array.isArray(opts.status) ? opts.status : [opts.status];
      const filtered = opts.activeOnly
        ? requested.filter((s) => !TERMINAL_STATUSES.has(s))
        : requested;
      if (filtered.length === 0) return [];
      const placeholders = filtered.map(() => '?').join(', ');
      conditions.push(`status IN (${placeholders})`);
      params.push(...filtered);
    } else if (opts?.activeOnly) {
      conditions.push(`status IN ('queued', 'running')`);
    }

    if (opts?.kind !== undefined) {
      conditions.push('kind = ?');
      params.push(opts.kind);
    }

    if (opts?.parentTaskId !== undefined) {
      conditions.push('parent_task_id = ?');
      params.push(opts.parentTaskId);
    }

    params.push(safeLimit);

    const sql = `
      SELECT * FROM task_runs
      WHERE ${conditions.join(' AND ')}
      ORDER BY started_at DESC, created_at DESC, rowid DESC
      LIMIT ?
    `;
    const rows = this.db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapRow(row));
  }

  markRunningTasksInterrupted(
    reason = 'Interrupted by gateway restart or shutdown',
    nowMs = Date.now(),
  ): number {
    const placeholders = ACTIVE_STATUSES.map(() => '?').join(', ');
    const res = this.db
      .prepare(
        `UPDATE task_runs
         SET status = 'interrupted',
             finished_at = ?,
             duration_ms = CASE
               WHEN duration_ms IS NOT NULL THEN duration_ms
               WHEN started_at <= ? THEN ? - started_at
               ELSE 0
             END,
             error_message = COALESCE(NULLIF(error_message, ''), ?),
             updated_at = ?
         WHERE bot_id = ?
           AND status IN (${placeholders})`,
      )
      .run(nowMs, nowMs, nowMs, reason, nowMs, this.botId, ...ACTIVE_STATUSES);
    return Number(res.changes ?? 0);
  }

  pruneOldTasks(maxAgeDays = 30, keepMin = 200, nowMs = Date.now()): number {
    const safeAgeDays = Math.max(0, maxAgeDays);
    const safeKeepMin = Math.max(0, Math.trunc(keepMin));
    const cutoff = nowMs - safeAgeDays * 86_400_000;

    const res = this.db
      .prepare(
        `DELETE FROM task_runs
         WHERE bot_id = ?
           AND status NOT IN ('queued', 'running')
           AND COALESCE(finished_at, started_at) < ?
           AND task_id NOT IN (
             SELECT task_id FROM task_runs
             WHERE bot_id = ?
               AND status NOT IN ('queued', 'running')
             ORDER BY COALESCE(finished_at, started_at) DESC, created_at DESC, rowid DESC
             LIMIT ?
           )`,
      )
      .run(this.botId, cutoff, this.botId, safeKeepMin);
    return Number(res.changes ?? 0);
  }

  private mapRow(row: Record<string, unknown>): TaskRunRecord {
    const rawKind = String(row.kind ?? 'im_turn') as TaskKind;
    const rawStatus = String(row.status ?? 'running') as TaskStatus;
    return {
      taskId: String(row.task_id),
      botId: String(row.bot_id),
      kind: VALID_TASK_KINDS.has(rawKind) ? rawKind : 'im_turn',
      status: VALID_TASK_STATUSES.has(rawStatus) ? rawStatus : 'running',
      title: nullableString(row.title),
      sourceChannelId: nullableString(row.source_channel_id),
      sourceChatId: nullableString(row.source_chat_id),
      parentTaskId: nullableString(row.parent_task_id),
      targetBotId: nullableString(row.target_bot_id),
      sessionId: nullableString(row.session_id),
      requestedModel: nullableString(row.requested_model),
      actualModel: nullableString(row.actual_model),
      fallbackReason: nullableString(row.fallback_reason),
      toolCallsCount: Number(row.tool_calls_count ?? 0),
      durationMs: nullableNumber(row.duration_ms),
      summary: nullableString(row.summary),
      errorMessage: nullableString(row.error_message),
      startedAt: Number(row.started_at),
      finishedAt: nullableNumber(row.finished_at),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }
}
