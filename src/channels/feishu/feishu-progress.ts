import { randomUUID } from 'node:crypto';
import type * as lark from '@larksuiteoapi/node-sdk';
import type { ProgressEvent } from '../../semantic/types.js';
import { withTimeout } from './feishu-stream-card.js';

const COT_API = '/open-apis/im/v1/message_cot';
const COT_REQUEST_TIMEOUT_MS = 10_000;
const MAX_EVENT_CONTENT_CHARS = 4096;
const MAX_TOOL_RESULT_CHARS = 1500;
const DEFAULT_FLUSH_INTERVAL_MS = 250;
const MAX_CONSECUTIVE_WRITE_FAILURES = 3;

let lastTs = 0;

function boundedResult(value: unknown): string {
  const text = String(value ?? '');
  return text.length <= MAX_TOOL_RESULT_CHARS
    ? text
    : `${text.slice(0, MAX_TOOL_RESULT_CHARS - 1)}…`;
}

function boundedEventContent(contentObj: Record<string, unknown>): string {
  const encoded = JSON.stringify(contentObj);
  if (encoded.length <= MAX_EVENT_CONTENT_CHARS) return encoded;

  if (typeof contentObj.delta === 'string') {
    const truncated: Record<string, unknown> = { ...contentObj, truncated: true, delta: contentObj.delta };
    while (
      typeof truncated.delta === 'string' &&
      truncated.delta.length > 0 &&
      JSON.stringify(truncated).length > MAX_EVENT_CONTENT_CHARS
    ) {
      truncated.delta = truncated.delta.slice(0, Math.max(0, truncated.delta.length - 256));
    }
    const res = JSON.stringify(truncated);
    if (res.length <= MAX_EVENT_CONTENT_CHARS) return res;
  }

  if (typeof contentObj.message === 'string') {
    const truncated: Record<string, unknown> = { ...contentObj, truncated: true, message: contentObj.message };
    while (
      typeof truncated.message === 'string' &&
      truncated.message.length > 0 &&
      JSON.stringify(truncated).length > MAX_EVENT_CONTENT_CHARS
    ) {
      truncated.message = truncated.message.slice(0, Math.max(0, truncated.message.length - 256));
    }
    const res = JSON.stringify(truncated);
    if (res.length <= MAX_EVENT_CONTENT_CHARS) return res;
  }

  if (
    contentObj.content &&
    typeof contentObj.content === 'object' &&
    typeof (contentObj.content as { code?: unknown }).code === 'string'
  ) {
    let code = (contentObj.content as { code: string }).code;
    while (code.length > 0) {
      const candidate = JSON.stringify({
        ...contentObj,
        truncated: true,
        content: { ...(contentObj.content as Record<string, unknown>), code },
      });
      if (candidate.length <= MAX_EVENT_CONTENT_CHARS) return candidate;
      code = code.slice(0, Math.max(0, code.length - 256));
    }
  }

  return JSON.stringify({ truncated: true });
}

function cotEvent(eventType: string, contentObj: Record<string, unknown>) {
  lastTs = Math.max(Date.now(), lastTs + 1);
  return {
    event_type: eventType,
    content: boundedEventContent(contentObj),
    timestamp: String(lastTs),
  };
}

export function inferToolIcon(title?: string, kind?: string): string {
  const k = (kind ?? '').toLowerCase();
  if (k === 'read') return 'read';
  if (k === 'edit' || k === 'delete' || k === 'move') return 'write';
  if (k === 'search' || k === 'fetch') return 'search';
  if (k === 'execute') return 'bash';

  const t = (title ?? '').toLowerCase();
  if (/read|view|list|get/.test(t)) return 'read';
  if (/edit|write|create|patch|update|delete|remove|move|rename/.test(t)) return 'write';
  if (/search|grep|glob|find|fetch|web|http|download/.test(t)) return 'search';
  if (/shell|bash|command|exec|terminal|run/.test(t)) return 'bash';
  return 'default';
}

/**
 * Streams thinking steps and tool invocations via Feishu's native `/open-apis/im/v1/message_cot`
 * AG-UI event protocol. Any API/permission failure silently marks this reporter broken so it
 * never disrupts the main answer stream.
 */
export class FeishuProgressReporter {
  private handle: { cotId: string; messageId: string } | null = null;
  private opening: Promise<void> | null = null;
  private chain: Promise<void> = Promise.resolve();
  private broken = false;
  private finishing = false;
  private finished = false;
  private startedSent = false;
  private reasoningOpen = false;
  private readonly runId = `run_${randomUUID().slice(0, 8)}`;
  private readonly reasoningMessageId = `reasoning_${randomUUID().slice(0, 8)}`;
  private toolCounter = 0;
  private lastToolCallId: string | null = null;
  private pendingEvents: Array<ReturnType<typeof cotEvent>> = [];
  private flushTimer: NodeJS.Timeout | null = null;
  private consecutiveWriteFailures = 0;
  private readonly flushIntervalMs: number;
  private readonly requestTimeoutMs: number;
  private readonly onLog?: (msg: string) => void;

  constructor(
    private readonly client: Pick<lark.Client, 'request'>,
    private readonly chatId: string,
    private readonly replyTo?: string,
    enabled = true,
    options?: { flushIntervalMs?: number; requestTimeoutMs?: number; onLog?: (msg: string) => void },
  ) {
    this.flushIntervalMs = options?.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
    this.requestTimeoutMs = options?.requestTimeoutMs ?? COT_REQUEST_TIMEOUT_MS;
    this.onLog = options?.onLog;
    if (!enabled) this.broken = true;
  }

  get isEnabled(): boolean {
    return !this.broken && !this.finishing && !this.finished;
  }

  get hasOpened(): boolean {
    return this.handle !== null;
  }

  private log(message: string): void {
    try {
      this.onLog?.(message);
    } catch {
      // logging must never disrupt progress reporting
    }
  }

  private describeError(err: unknown): string {
    if (err instanceof Error) return err.message || err.name;
    if (err && typeof err === 'object') {
      const obj = err as { code?: unknown; msg?: unknown; message?: unknown };
      const parts: string[] = [];
      if (obj.code !== undefined) parts.push(`code=${String(obj.code)}`);
      if (typeof obj.msg === 'string' && obj.msg) {
        parts.push(`msg=${obj.msg}`);
      } else if (typeof obj.message === 'string' && obj.message) {
        parts.push(`msg=${obj.message}`);
      }
      if (parts.length > 0) return parts.join(', ');
      try {
        return JSON.stringify(obj);
      } catch {
        return String(err);
      }
    }
    return String(err);
  }

  private closeReasoningEvents(): Array<ReturnType<typeof cotEvent>> {
    if (!this.reasoningOpen) return [];
    this.reasoningOpen = false;
    return [cotEvent('REASONING_MESSAGE_END', { messageId: this.reasoningMessageId })];
  }

  private enqueueEvent(event: ReturnType<typeof cotEvent>): void {
    const tail = this.pendingEvents[this.pendingEvents.length - 1];
    if (
      event.event_type === 'REASONING_MESSAGE_CONTENT' &&
      tail?.event_type === 'REASONING_MESSAGE_CONTENT'
    ) {
      try {
        const next = JSON.parse(event.content) as { messageId?: unknown; delta?: unknown };
        const prev = JSON.parse(tail.content) as { messageId?: unknown; delta?: unknown };
        if (
          typeof next.messageId === 'string' &&
          next.messageId === prev.messageId &&
          typeof next.delta === 'string' &&
          typeof prev.delta === 'string'
        ) {
          const merged = JSON.stringify({ ...prev, delta: prev.delta + next.delta });
          if (merged.length <= MAX_EVENT_CONTENT_CHARS) {
            tail.content = merged;
            tail.timestamp = event.timestamp;
            return;
          }
        }
      } catch {
        // Fall through and append as a separate event.
      }
    }
    this.pendingEvents.push(event);
  }

  private scheduleFlush(): void {
    if (this.flushTimer || this.finishing || this.finished) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.chain = this.chain
        .then(async () => {
          if (this.broken || this.finishing || this.finished) return;
          await this.flushPendingEvents();
        })
        .catch((err) => {
          this.log(`Feishu message_cot flush failed: ${this.describeError(err)}`);
        });
    }, this.flushIntervalMs);
  }

  private clearFlushTimer(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private async flushPendingEvents(): Promise<void> {
    if (this.broken || this.finished) return;
    if (this.pendingEvents.length === 0) return;
    const events = this.pendingEvents;
    this.pendingEvents = [];
    await this.writeEvents(events);
  }

  async push(event: ProgressEvent): Promise<void> {
    if (this.broken || this.finishing || this.finished) return;
    if (event.kind !== 'thought' && event.kind !== 'tool_start' && event.kind !== 'tool_end') {
      return;
    }
    if (event.kind === 'thought' && !event.detail) {
      return;
    }
    this.chain = this.chain
      .then(async () => {
        if (this.broken || this.finished) return;
        await this.ensureOpen();
        if (!this.handle || this.broken) return;

        const cotEvents: Array<ReturnType<typeof cotEvent>> = [];
        if (event.kind === 'thought' && event.detail) {
          if (!this.reasoningOpen) {
            this.reasoningOpen = true;
            cotEvents.push(
              cotEvent('REASONING_MESSAGE_START', {
                messageId: this.reasoningMessageId,
                role: 'reasoning',
              }),
            );
          }
          cotEvents.push(
            cotEvent('REASONING_MESSAGE_CONTENT', {
              messageId: this.reasoningMessageId,
              delta: event.detail,
            }),
          );
        } else if (event.kind === 'tool_start') {
          cotEvents.push(...this.closeReasoningEvents());
          this.toolCounter += 1;
          const toolCallId = event.toolCallId?.trim() || `tool_${this.toolCounter}`;
          this.lastToolCallId = toolCallId;
          const title = event.title?.trim() || 'Tool';
          cotEvents.push(
            cotEvent('TOOL_CALL_START', {
              toolCallId,
              icon: inferToolIcon(title, event.toolKind),
              title,
              toolCallName: title,
            }),
            cotEvent('TOOL_CALL_ARGS', {
              toolCallId,
              delta: event.detail ?? '',
            }),
            cotEvent('TOOL_CALL_END', { toolCallId }),
          );
        } else if (event.kind === 'tool_end') {
          const toolCallId =
            event.toolCallId?.trim() ||
            this.lastToolCallId ||
            `tool_${Math.max(1, this.toolCounter)}`;
          cotEvents.push(
            cotEvent('TOOL_CALL_RESULT', {
              messageId: `result-${toolCallId}`,
              toolCallId,
              role: 'tool',
              content: { type: 'code', code: boundedResult(event.detail ?? 'done') },
              ...(event.isError ? { error: 'TOOL_FAILED' } : {}),
            }),
          );
        }

        for (const cotEvt of cotEvents) {
          this.enqueueEvent(cotEvt);
        }
        if (this.pendingEvents.length === 0) return;

        if (this.finishing) return;
        if (this.flushIntervalMs <= 0) {
          await this.flushPendingEvents();
        } else {
          this.scheduleFlush();
        }
      })
      .catch((err) => {
        this.log(`Feishu message_cot progress push failed: ${this.describeError(err)}`);
      });
    await this.chain;
  }

  async finish(outcome: 'completed' | 'error', errorMsg?: string): Promise<void> {
    if (this.finishing || this.finished) return;
    this.finishing = true;
    this.clearFlushTimer();
    await this.chain.catch(() => undefined);
    this.clearFlushTimer();
    this.finished = true;
    if (!this.handle) return;
    const events = [
      ...this.pendingEvents,
      ...this.closeReasoningEvents(),
      outcome === 'completed'
        ? cotEvent('RUN_FINISHED', {
            threadId: this.chatId,
            runId: this.runId,
            status: 'done',
          })
        : cotEvent('RUN_ERROR', {
            message: errorMsg || 'Turn failed',
            code: 'TURN_FAILED',
          }),
    ];
    this.pendingEvents = [];
    try {
      await this.writeEvents(events);
    } catch (err) {
      this.log(`Feishu message_cot finish write failed: ${this.describeError(err)}`);
    }
  }

  private async ensureOpen(): Promise<void> {
    if (this.handle || this.broken) return;
    if (!this.opening) {
      this.opening = (async () => {
        try {
          const resp = (await withTimeout(
            this.client.request({
              method: 'POST',
              url: `${COT_API}?receive_id_type=chat_id`,
              data: {
                receive_id: this.chatId,
                ...(this.replyTo ? { origin_message_id: this.replyTo } : {}),
                cot_hidden: false,
                enable_badge: false,
                update_feed_rank: false,
              },
            }),
            this.requestTimeoutMs,
            'message_cot.create',
          )) as {
            code?: number;
            msg?: string;
            data?: { cot_id?: string; message_id?: string };
          };
          if (resp?.code && resp.code !== 0) {
            this.log(
              `Feishu message_cot create failed (code=${resp.code}${resp.msg ? `, msg=${resp.msg}` : ''})`,
            );
            this.broken = true;
            return;
          }
          if (resp?.data?.cot_id && resp?.data?.message_id) {
            this.handle = { cotId: resp.data.cot_id, messageId: resp.data.message_id };
            if (!this.startedSent) {
              this.startedSent = true;
              await this.writeEvents([
                cotEvent('RUN_STARTED', {
                  threadId: this.chatId,
                  runId: this.runId,
                }),
              ]);
            }
          } else {
            this.log('Feishu message_cot create failed: response missing cot_id or message_id');
            this.broken = true;
          }
        } catch (err) {
          this.log(`Feishu message_cot create failed: ${this.describeError(err)}`);
          this.broken = true;
        }
      })();
    }
    await this.opening;
  }

  private async writeEvents(events: Array<Record<string, unknown>>): Promise<void> {
    if (!this.handle) return;
    try {
      const resp = (await withTimeout(
        this.client.request({
          method: 'PUT',
          url: COT_API,
          data: {
            events,
            message_id: this.handle.messageId,
            cot_id: this.handle.cotId,
          },
        }),
        this.requestTimeoutMs,
        'message_cot.write',
      )) as { code?: number; msg?: string };
      if (resp?.code && resp.code !== 0) {
        this.recordWriteFailure(
          `code=${resp.code}${resp.msg ? `, msg=${resp.msg}` : ''}`,
        );
        return;
      }
      this.consecutiveWriteFailures = 0;
    } catch (err) {
      this.recordWriteFailure(this.describeError(err));
    }
  }

  private recordWriteFailure(detail: string): void {
    this.consecutiveWriteFailures += 1;
    this.log(
      `Feishu message_cot write failed (${this.consecutiveWriteFailures}/${MAX_CONSECUTIVE_WRITE_FAILURES}): ${detail}`,
    );
    if (this.consecutiveWriteFailures >= MAX_CONSECUTIVE_WRITE_FAILURES) {
      this.broken = true;
    }
  }
}
