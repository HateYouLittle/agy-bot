import { randomUUID } from 'node:crypto';
import type * as lark from '@larksuiteoapi/node-sdk';
import type { ProgressEvent } from '../../semantic/types.js';

const COT_API = '/open-apis/im/v1/message_cot';
const MAX_EVENT_CONTENT_CHARS = 4096;
const MAX_TOOL_RESULT_CHARS = 1500;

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
  private finished = false;
  private startedSent = false;
  private reasoningOpen = false;
  private readonly runId = `run_${randomUUID().slice(0, 8)}`;
  private readonly reasoningMessageId = `reasoning_${randomUUID().slice(0, 8)}`;
  private toolCounter = 0;
  private lastToolCallId: string | null = null;

  constructor(
    private readonly client: Pick<lark.Client, 'request'>,
    private readonly chatId: string,
    private readonly replyTo?: string,
    enabled = true,
  ) {
    if (!enabled) this.broken = true;
  }

  get isEnabled(): boolean {
    return !this.broken && !this.finished;
  }

  get hasOpened(): boolean {
    return this.handle !== null;
  }

  private closeReasoningEvents(): Array<ReturnType<typeof cotEvent>> {
    if (!this.reasoningOpen) return [];
    this.reasoningOpen = false;
    return [cotEvent('REASONING_MESSAGE_END', { messageId: this.reasoningMessageId })];
  }

  async push(event: ProgressEvent): Promise<void> {
    if (this.broken || this.finished) return;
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

        if (cotEvents.length > 0) {
          await this.writeEvents(cotEvents);
        }
      })
      .catch(() => {
        this.broken = true;
      });
    await this.chain;
  }

  async finish(outcome: 'completed' | 'error', errorMsg?: string): Promise<void> {
    if (this.broken || this.finished) return;
    this.finished = true;
    await this.chain.catch(() => undefined);
    if (!this.handle || this.broken) return;
    try {
      const events = [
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
      await this.writeEvents(events);
    } catch {
      this.broken = true;
    }
  }

  private async ensureOpen(): Promise<void> {
    if (this.handle || this.broken) return;
    if (!this.opening) {
      this.opening = (async () => {
        try {
          const resp = (await this.client.request({
            method: 'POST',
            url: `${COT_API}?receive_id_type=chat_id`,
            data: {
              receive_id: this.chatId,
              ...(this.replyTo ? { origin_message_id: this.replyTo } : {}),
              cot_hidden: false,
              enable_badge: false,
              update_feed_rank: false,
            },
          })) as { code?: number; data?: { cot_id?: string; message_id?: string } };
          if (resp?.code && resp.code !== 0) {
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
            this.broken = true;
          }
        } catch {
          this.broken = true;
        }
      })();
    }
    await this.opening;
  }

  private async writeEvents(events: Array<Record<string, unknown>>): Promise<void> {
    if (!this.handle) return;
    const resp = (await this.client.request({
      method: 'PUT',
      url: COT_API,
      data: {
        events,
        message_id: this.handle.messageId,
        cot_id: this.handle.cotId,
      },
    })) as { code?: number };
    if (resp?.code && resp.code !== 0) {
      this.broken = true;
    }
  }
}
