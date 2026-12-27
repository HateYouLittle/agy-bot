import type { DatabaseSync } from 'node:sqlite';

export interface DelegationSessionRecord {
  sourceBotId: string;
  sourceChatKey: string;
  targetBotId: string;
  acpSessionId: string;
  lastTaskId: string | null;
  updatedAt: number;
}

export interface UpsertDelegationSessionInput {
  sourceChatKey: string;
  targetBotId: string;
  acpSessionId: string;
  lastTaskId?: string | null;
  updatedAt?: number;
}

/**
 * Persistent mapping from (sourceBotId, sourceChatKey, targetBotId) to the
 * target bot's reusable ACP session ID.
 * Uses pure standard SQLite SQL (no FTS5 dependency) for Node 22.14+ portability.
 */
export class DelegationStore {
  private readonly db: DatabaseSync;
  readonly sourceBotId: string;

  constructor(db: DatabaseSync, sourceBotId: string) {
    this.db = db;
    this.sourceBotId = sourceBotId;
    this.initSchema();
  }

  initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS delegation_sessions (
        source_bot_id TEXT NOT NULL,
        source_chat_key TEXT NOT NULL,
        target_bot_id TEXT NOT NULL,
        acp_session_id TEXT NOT NULL,
        last_task_id TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (source_bot_id, source_chat_key, target_bot_id)
      );

      CREATE INDEX IF NOT EXISTS idx_delegation_sessions_updated
        ON delegation_sessions(source_bot_id, updated_at DESC);
    `);
  }

  getSession(sourceChatKey: string, targetBotId: string): DelegationSessionRecord | null {
    const row = this.db
      .prepare(
        `SELECT source_bot_id, source_chat_key, target_bot_id, acp_session_id, last_task_id, updated_at
         FROM delegation_sessions
         WHERE source_bot_id = ? AND source_chat_key = ? AND target_bot_id = ?`,
      )
      .get(this.sourceBotId, sourceChatKey, targetBotId) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : null;
  }

  upsertSession(input: UpsertDelegationSessionInput): DelegationSessionRecord {
    const updatedAt = input.updatedAt ?? Date.now();
    const hasLastTaskId = input.lastTaskId !== undefined;
    const lastTaskId = input.lastTaskId ?? null;

    if (hasLastTaskId) {
      this.db
        .prepare(
          `INSERT INTO delegation_sessions (
             source_bot_id, source_chat_key, target_bot_id, acp_session_id, last_task_id, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(source_bot_id, source_chat_key, target_bot_id) DO UPDATE SET
             acp_session_id = excluded.acp_session_id,
             last_task_id = excluded.last_task_id,
             updated_at = excluded.updated_at`,
        )
        .run(
          this.sourceBotId,
          input.sourceChatKey,
          input.targetBotId,
          input.acpSessionId,
          lastTaskId,
          updatedAt,
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO delegation_sessions (
             source_bot_id, source_chat_key, target_bot_id, acp_session_id, last_task_id, updated_at
           ) VALUES (?, ?, ?, ?, NULL, ?)
           ON CONFLICT(source_bot_id, source_chat_key, target_bot_id) DO UPDATE SET
             acp_session_id = excluded.acp_session_id,
             updated_at = excluded.updated_at`,
        )
        .run(
          this.sourceBotId,
          input.sourceChatKey,
          input.targetBotId,
          input.acpSessionId,
          updatedAt,
        );
    }

    return this.getSession(input.sourceChatKey, input.targetBotId)!;
  }

  listSessions(limit = 50): DelegationSessionRecord[] {
    const safeLimit = Math.trunc(limit);
    if (safeLimit <= 0) return [];
    const bounded = Math.min(safeLimit, 1000);
    const rows = this.db
      .prepare(
        `SELECT source_bot_id, source_chat_key, target_bot_id, acp_session_id, last_task_id, updated_at
         FROM delegation_sessions
         WHERE source_bot_id = ?
         ORDER BY updated_at DESC, target_bot_id ASC
         LIMIT ?`,
      )
      .all(this.sourceBotId, bounded) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapRow(row));
  }

  private mapRow(row: Record<string, unknown>): DelegationSessionRecord {
    return {
      sourceBotId: String(row.source_bot_id),
      sourceChatKey: String(row.source_chat_key),
      targetBotId: String(row.target_bot_id),
      acpSessionId: String(row.acp_session_id),
      lastTaskId:
        row.last_task_id !== null && row.last_task_id !== undefined
          ? String(row.last_task_id)
          : null,
      updatedAt: Number(row.updated_at),
    };
  }
}
