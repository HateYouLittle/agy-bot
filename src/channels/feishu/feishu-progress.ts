import type * as lark from '@larksuiteoapi/node-sdk';

const COT_API = '/open-apis/im/v1/message_cot';
const MAX_EVENT_CONTENT_CHARS = 4096;

let lastTs = 0;

function cotEvent(eventType: string, contentObj: Record<string, unknown>) {
  lastTs = Math.max(Date.now(), lastTs + 1);
  let encoded = JSON.stringify(contentObj);
  if (encoded.length > MAX_EVENT_CONTENT_CHARS) {
    encoded = JSON.stringify({
      ...contentObj,
      delta: typeof contentObj.delta === 'string' ? contentObj.delta.slice(0, 1500) : undefined,
      result: typeof contentObj.result === 'string' ? contentObj.result.slice(0, 1500) : undefined,
      truncated: true,
    });
  }
  return {
    event_type: eventType,
    content: encoded,
    timestamp: String(lastTs),
  };
}

/**
 * Mirrors dsh-im's FeishuLiveCot: attempts to stream thinking/tool progress via Feishu's
 * native `/open-apis/im/v1/message_cot` API. Any API/permission failure silently marks
 * this reporter broken so it NEVER disrupts the main answer stream.
 */
export class FeishuProgressReporter {
  private handle: { cotId: string; messageId: string } | null = null;
  private opening: Promise<void> | null = null;
  private chain: Promise<void> = Promise.resolve();
  private broken = false;
  private finished = false;
  private toolCounter = 0;

  constructor(
    private readonly client: lark.Client,
    private readonly chatId: string,
    private readonly replyTo?: string,
    private readonly enabled = true,
  ) {
    if (!enabled) this.broken = true;
  }

  async push(event: {
    kind: 'thought' | 'tool_start' | 'tool_end';
    title: string;
    detail?: string;
  }): Promise<void> {
    if (this.broken || this.finished) return;
    this.chain = this.chain
      .then(async () => {
        if (this.broken || this.finished) return;
        await this.ensureOpen();
        if (!this.handle || this.broken) return;

        const cotEvents = [];
        if (event.kind === 'thought' && event.detail) {
          cotEvents.push(cotEvent('TEXT_MESSAGE_CONTENT', { delta: event.detail }));
        } else if (event.kind === 'tool_start') {
          this.toolCounter += 1;
          cotEvents.push(
            cotEvent('TOOL_CALL_START', {
              tool_call_id: `tool_${this.toolCounter}`,
              tool_name: event.title,
              args: event.detail ?? '',
            }),
          );
        } else if (event.kind === 'tool_end') {
          cotEvents.push(
            cotEvent('TOOL_CALL_RESULT', {
              tool_call_id: `tool_${this.toolCounter}`,
              result: event.detail ?? 'done',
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
      await this.writeEvents([
        cotEvent(outcome === 'completed' ? 'RUN_FINISHED' : 'RUN_ERROR', {
          ...(errorMsg ? { message: errorMsg } : {}),
        }),
      ]);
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
