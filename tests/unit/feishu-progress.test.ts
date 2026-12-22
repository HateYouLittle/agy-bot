import type * as lark from '@larksuiteoapi/node-sdk';
import { describe, expect, it } from 'vitest';
import { FeishuProgressReporter, inferToolIcon } from '../../src/channels/feishu/feishu-progress.js';
import { FeishuStreamSession, summaryOf } from '../../src/channels/feishu/feishu-stream-card.js';
import { extractToolResultText, formatToolInput } from '../../src/semantic/turn-coordinator.js';

function createMockLarkClient() {
  const puts: Array<Array<{ event_type: string; content: string; timestamp: string }>> = [];
  const client = {
    async request(req: { method?: string; url?: string; data?: Record<string, unknown> }) {
      if (req.method === 'POST') {
        return { code: 0, data: { cot_id: 'cot-1', message_id: 'om-cot-1' } };
      }
      if (req.method === 'PUT') {
        const events = (req.data?.events ?? []) as Array<{
          event_type: string;
          content: string;
          timestamp: string;
        }>;
        puts.push(events);
        return { code: 0 };
      }
      return { code: 0 };
    },
  };
  return { client, puts };
}

function decodeEvents(
  puts: Array<Array<{ event_type: string; content: string; timestamp: string }>>,
) {
  return puts.flat().map((evt) => ({
    type: evt.event_type,
    rawLength: evt.content.length,
    content: JSON.parse(evt.content) as Record<string, unknown>,
    timestamp: Number(evt.timestamp),
  }));
}

describe('FeishuProgressReporter native message_cot protocol', () => {
  it('emits camelCase AG-UI events and preserves parallel toolCallId correlation', async () => {
    const { client, puts } = createMockLarkClient();
    const reporter = new FeishuProgressReporter(client, 'oc_chat', 'om_origin', true);

    await reporter.push({ kind: 'thought', title: '思考中', detail: '先读取两个文件。' });
    await reporter.push({
      kind: 'tool_start',
      toolCallId: 'call_read_1',
      title: 'read_file src/a.ts',
      toolKind: 'read',
      detail: '{"path":"src/a.ts"}',
    });
    await reporter.push({
      kind: 'tool_start',
      toolCallId: 'call_bash_2',
      title: 'run_command',
      toolKind: 'execute',
      detail: '{"command":"ls -la"}',
    });
    // Second tool finishes before first tool
    await reporter.push({
      kind: 'tool_end',
      toolCallId: 'call_bash_2',
      title: 'run_command',
      detail: 'total 12\ndrwxr-xr-x .',
    });
    await reporter.push({
      kind: 'tool_end',
      toolCallId: 'call_read_1',
      title: 'read_file src/a.ts',
      isError: true,
      detail: 'ENOENT: no such file',
    });
    await reporter.finish('completed');

    const events = decodeEvents(puts);
    expect(events.map((e) => e.type)).toEqual([
      'RUN_STARTED',
      'REASONING_MESSAGE_START',
      'REASONING_MESSAGE_CONTENT',
      'REASONING_MESSAGE_END',
      'TOOL_CALL_START',
      'TOOL_CALL_ARGS',
      'TOOL_CALL_END',
      'TOOL_CALL_START',
      'TOOL_CALL_ARGS',
      'TOOL_CALL_END',
      'TOOL_CALL_RESULT',
      'TOOL_CALL_RESULT',
      'RUN_FINISHED',
    ]);

    const starts = events.filter((e) => e.type === 'TOOL_CALL_START');
    expect(starts[0].content).toMatchObject({
      toolCallId: 'call_read_1',
      icon: 'read',
      title: 'read_file src/a.ts',
      toolCallName: 'read_file src/a.ts',
    });
    expect(starts[1].content).toMatchObject({
      toolCallId: 'call_bash_2',
      icon: 'bash',
      title: 'run_command',
      toolCallName: 'run_command',
    });

    const results = events.filter((e) => e.type === 'TOOL_CALL_RESULT');
    expect(results[0].content).toEqual({
      messageId: 'result-call_bash_2',
      toolCallId: 'call_bash_2',
      role: 'tool',
      content: { type: 'code', code: 'total 12\ndrwxr-xr-x .' },
    });
    expect(results[1].content).toEqual({
      messageId: 'result-call_read_1',
      toolCallId: 'call_read_1',
      role: 'tool',
      content: { type: 'code', code: 'ENOENT: no such file' },
      error: 'TOOL_FAILED',
    });
  });

  it('bounds long tool results, long deltas, and emits RUN_ERROR on failed finish', async () => {
    const { client, puts } = createMockLarkClient();
    const reporter = new FeishuProgressReporter(client, 'oc_chat');

    await reporter.push({
      kind: 'tool_start',
      toolCallId: 'call_big',
      title: 'grep_search',
      detail: 'q'.repeat(6000),
    });
    await reporter.push({
      kind: 'tool_end',
      toolCallId: 'call_big',
      title: 'grep_search',
      detail: 'r'.repeat(2500),
    });
    await reporter.finish('error', 'stream broken');

    const events = decodeEvents(puts);
    expect(events.every((e) => e.rawLength <= 4096)).toBe(true);
    const resultEvent = events.find((e) => e.type === 'TOOL_CALL_RESULT')!;
    const code = (resultEvent.content.content as { code: string }).code;
    expect(code.length).toBe(1500);
    expect(code.endsWith('…')).toBe(true);

    expect(events.at(-1)?.type).toBe('RUN_ERROR');
    expect(events.at(-1)?.content).toEqual({ message: 'stream broken', code: 'TURN_FAILED' });
  });

  it('infers Feishu tool icons from ACP kind and tool title', () => {
    expect(inferToolIcon('unknown', 'read')).toBe('read');
    expect(inferToolIcon('unknown', 'edit')).toBe('write');
    expect(inferToolIcon('unknown', 'search')).toBe('search');
    expect(inferToolIcon('unknown', 'execute')).toBe('bash');
    expect(inferToolIcon('run_bash_script')).toBe('bash');
    expect(inferToolIcon('web_fetch')).toBe('search');
    expect(inferToolIcon('custom_mcp_action')).toBe('default');
  });

  it.each(['nonzero-code', 'throw'] as const)(
    'recovers after one transient PUT failure (%s) without permanently breaking',
    async (mode) => {
      const puts: Array<Array<{ event_type: string; content: string; timestamp: string }>> = [];
      const logs: string[] = [];
      let putAttempts = 0;
      const client = {
        async request(req: { method?: string; url?: string; data?: Record<string, unknown> }) {
          if (req.method === 'POST') {
            return { code: 0, data: { cot_id: 'cot-1', message_id: 'om-cot-1' } };
          }
          if (req.method === 'PUT') {
            putAttempts += 1;
            if (putAttempts === 1) {
              if (mode === 'throw') throw new Error('transient network error');
              return { code: 500, msg: 'temporary failure' };
            }
            puts.push(
              (req.data?.events ?? []) as Array<{
                event_type: string;
                content: string;
                timestamp: string;
              }>,
            );
            return { code: 0 };
          }
          return { code: 0 };
        },
      };
      const reporter = new FeishuProgressReporter(client, 'oc_chat', 'om_origin', true, {
        flushIntervalMs: 0,
        onLog: (msg) => logs.push(msg),
      });

      await reporter.push({ kind: 'thought', title: '思考中', detail: '先读取文件。' });
      expect(reporter.hasOpened).toBe(true);
      expect(reporter.isEnabled).toBe(true);
      expect(logs.length).toBeGreaterThan(0);
      expect(
        logs.some((line) =>
          mode === 'throw' ? line.includes('transient network error') : line.includes('500'),
        ),
      ).toBe(true);

      await reporter.push({
        kind: 'tool_start',
        toolCallId: 'call_1',
        title: 'read_file src/a.ts',
        toolKind: 'read',
        detail: '{"path":"src/a.ts"}',
      });
      await reporter.finish('completed');

      const events = decodeEvents(puts);
      expect(events.some((e) => e.type === 'REASONING_MESSAGE_CONTENT')).toBe(true);
      expect(events.some((e) => e.type === 'TOOL_CALL_START')).toBe(true);
      expect(events.at(-1)?.type).toBe('RUN_FINISHED');
    },
  );

  it('throttles and merges consecutive thought deltas, then flushes all remaining events on finish', async () => {
    const { client, puts } = createMockLarkClient();
    const reporter = new FeishuProgressReporter(client, 'oc_chat', undefined, true, {
      flushIntervalMs: 40,
    });

    await reporter.push({ kind: 'thought', detail: '第一段' });
    await reporter.push({ kind: 'thought', detail: '第二段' });
    await reporter.push({ kind: 'thought', detail: '第三段' });

    // First PUT is RUN_STARTED from opening; throttled thought events are still pending.
    expect(puts).toHaveLength(1);
    expect(decodeEvents(puts).map((e) => e.type)).toEqual(['RUN_STARTED']);

    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(puts).toHaveLength(2);
    const mergedEvents = decodeEvents(puts);
    const contentEvents = mergedEvents.filter((e) => e.type === 'REASONING_MESSAGE_CONTENT');
    expect(contentEvents).toHaveLength(1);
    expect(contentEvents[0].content.delta).toBe('第一段第二段第三段');

    await reporter.push({ kind: 'thought', detail: '第四段' });
    await reporter.push({
      kind: 'tool_start',
      toolCallId: 'call_1',
      title: 'read_file',
      detail: '{}',
    });
    await reporter.finish('completed');

    expect(puts).toHaveLength(3);
    expect(puts[2].length).toBeGreaterThan(1);
    const allEvents = decodeEvents(puts);
    const deltas = allEvents
      .filter((e) => e.type === 'REASONING_MESSAGE_CONTENT')
      .map((e) => e.content.delta)
      .join('');
    expect(deltas).toBe('第一段第二段第三段第四段');
    expect(allEvents.some((e) => e.type === 'TOOL_CALL_START')).toBe(true);
    expect(allEvents.at(-1)?.type).toBe('RUN_FINISHED');
  });
});

describe('TurnCoordinator tool input/output extraction', () => {
  it('formats rawInput JSON and falls back to locations', () => {
    expect(formatToolInput({ command: 'pwd' })).toBe('{\n  "command": "pwd"\n}');
    expect(formatToolInput({}, [{ path: '/tmp/a.ts', line: 42 }])).toBe('/tmp/a.ts:42');
    expect(formatToolInput(undefined, undefined)).toBe('');
  });

  it('extracts ACP content blocks (text, nested content, diff, terminal) and rawOutput', () => {
    const blocks = [
      { type: 'text', text: 'line 1' },
      { type: 'content', content: { type: 'text', text: 'line 2' } },
      { type: 'diff', path: 'src/app.ts', newText: '+hello' },
      { type: 'terminal', terminalId: 'term_9' },
    ];
    expect(extractToolResultText(blocks)).toBe('line 1\nline 2\n[diff] src/app.ts\n+hello\n[terminal:term_9]');
    expect(extractToolResultText(undefined, { exitCode: 0, stdout: 'ok' })).toBe(
      '{\n  "exitCode": 0,\n  "stdout": "ok"\n}',
    );
    expect(extractToolResultText(undefined, 'plain output')).toBe('plain output');
  });
});

function createStreamTimelineClient(options?: { putFailures?: number }) {
  let cardSeq = 0;
  let msgSeq = 0;
  let putAttempts = 0;
  const timeline: string[] = [];
  const puts: Array<Array<{ event_type: string; content: string; timestamp: string }>> = [];
  const createdCards: Array<{ cardId: string; initialSummary: string; initialBody: string }> = [];
  const finishedSettings: Array<{ cardId: string; summary: string; streamingMode: boolean }> = [];

  const client = {
    request: async (req: { method?: string; url?: string; data?: Record<string, unknown> }) => {
      if (req.method === 'POST') {
        timeline.push('cot_create');
        return { code: 0, data: { cot_id: 'cot_1', message_id: 'om_cot_1' } };
      }
      if (req.method === 'PUT') {
        timeline.push('cot_write');
        putAttempts += 1;
        if (options?.putFailures !== undefined && putAttempts <= options.putFailures) {
          return { code: 500, msg: 'put failed' };
        }
        puts.push(
          (req.data?.events ?? []) as Array<{
            event_type: string;
            content: string;
            timestamp: string;
          }>,
        );
        return { code: 0 };
      }
      return { code: 0 };
    },
    cardkit: {
      v1: {
        card: {
          create: async (req: { data: { data: string } }) => {
            const cardId = `card_${++cardSeq}`;
            const json = JSON.parse(req.data.data) as {
              config: { summary: { content: string } };
              body: { elements: Array<{ content: string }> };
            };
            createdCards.push({
              cardId,
              initialSummary: json.config.summary.content,
              initialBody: json.body.elements[0]?.content ?? '',
            });
            timeline.push(`card_create:${cardId}`);
            return { code: 0, data: { card_id: cardId } };
          },
          settings: async (req: { path: { card_id: string }; data: { settings: string } }) => {
            const parsed = JSON.parse(req.data.settings) as {
              config: { streaming_mode: boolean; summary: { content: string } };
            };
            finishedSettings.push({
              cardId: req.path.card_id,
              summary: parsed.config.summary.content,
              streamingMode: parsed.config.streaming_mode,
            });
            timeline.push(`card_finish:${req.path.card_id}`);
            return { code: 0 };
          },
        },
        cardElement: {
          content: async (req: { path: { card_id: string } }) => {
            timeline.push(`card_update:${req.path.card_id}`);
            return { code: 0 };
          },
        },
      },
    },
    im: {
      v1: {
        message: {
          reply: async () => {
            const messageId = `om_card_${++msgSeq}`;
            timeline.push(`card_send:${messageId}`);
            return { code: 0, data: { message_id: messageId } };
          },
          create: async () => {
            const messageId = `om_card_${++msgSeq}`;
            timeline.push(`card_send:${messageId}`);
            return { code: 0, data: { message_id: messageId } };
          },
        },
      },
    },
  };

  return { client: client as unknown as lark.Client, timeline, puts, createdCards, finishedSettings };
}

describe('FeishuStreamSession ordering and summary', () => {
  it('strips markdown cleanly in summaryOf', () => {
    expect(summaryOf('## **你好**，这里有 `[链接](https://example.com)` 的 `结果`')).toBe(
      '你好，这里有 链接 的 结果',
    );
    expect(summaryOf('')).toBe('回答完成');
  });

  it('defers answer card creation until after message_cot opens so reply appears last', async () => {
    const { client, timeline, createdCards, finishedSettings } = createStreamTimelineClient();
    const progress = new FeishuProgressReporter(client, 'oc_chat', 'om_user', true);
    const session = await FeishuStreamSession.create({
      client,
      target: { channelId: 'feishu-1', chatId: 'oc_chat', chatKey: 'feishu:oc_chat', replyToMessageId: 'om_user' },
      progress,
      minUpdateIntervalMs: 0,
    });

    // No answer card created eagerly at start
    expect(createdCards).toHaveLength(0);
    expect(timeline).toEqual([]);

    // Transient tool status must not prematurely create the answer card while live CoT is active
    await session.setContent('🔧 正在调用工具：`read_file`…', { transient: true });
    expect(createdCards).toHaveLength(0);

    await session.pushProgress({
      kind: 'tool_start',
      toolCallId: 'c1',
      title: 'read_file',
      detail: '{"path":"SOUL.md"}',
    });
    await session.pushProgress({
      kind: 'tool_end',
      toolCallId: 'c1',
      title: 'read_file',
      detail: 'ok',
    });

    // Cot was opened before any answer card was sent
    expect(timeline[0]).toBe('cot_create');
    expect(createdCards).toHaveLength(0);

    const res = await session.finish('**已经记下**，以后用中文沟通。');
    expect(res.providerMessageIds).toEqual(['om_card_1']);

    const cotCreateIdx = timeline.indexOf('cot_create');
    const cotLastWriteIdx = timeline.lastIndexOf('cot_write');
    const cardSendIdx = timeline.indexOf('card_send:om_card_1');
    expect(cotCreateIdx).toBeGreaterThanOrEqual(0);
    expect(cardSendIdx).toBeGreaterThan(cotLastWriteIdx);
    expect(finishedSettings[0]).toEqual({
      cardId: 'card_1',
      summary: '已经记下，以后用中文沟通。',
      streamingMode: false,
    });
  });

  it('does not create a transient answer card after CoT write failures trip the breaker', async () => {
    const { client, timeline, puts, createdCards } = createStreamTimelineClient({
      putFailures: 3,
    });
    const logs: string[] = [];
    const progress = new FeishuProgressReporter(client, 'oc_chat', 'om_user', true, {
      flushIntervalMs: 0,
      onLog: (msg) => logs.push(msg),
    });
    const session = await FeishuStreamSession.create({
      client,
      target: {
        channelId: 'feishu-1',
        chatId: 'oc_chat',
        chatKey: 'feishu:oc_chat',
        replyToMessageId: 'om_user',
      },
      progress,
      minUpdateIntervalMs: 0,
    });

    await session.pushProgress({
      kind: 'tool_start',
      toolCallId: 'c1',
      title: 'read_file',
      detail: '{"path":"SOUL.md"}',
    });
    await session.pushProgress({
      kind: 'tool_end',
      toolCallId: 'c1',
      title: 'read_file',
      detail: 'ok',
    });

    expect(progress.hasOpened).toBe(true);
    expect(progress.isEnabled).toBe(false);
    expect(logs.length).toBeGreaterThan(0);
    expect(createdCards).toHaveLength(0);

    await session.setContent('🔧 正在调用工具：`read_file`…', { transient: true });
    expect(createdCards).toHaveLength(0);
    expect(timeline.filter((entry) => entry.startsWith('card_create:'))).toHaveLength(0);

    const res = await session.finish('最终回答');
    expect(res.providerMessageIds).toEqual(['om_card_1']);
    expect(createdCards).toHaveLength(1);
    expect(createdCards[0].initialSummary).toBe('最终回答');

    const events = decodeEvents(puts);
    expect(events.at(-1)?.type).toBe('RUN_FINISHED');
  });

  it('rotates an early preamble card below message_cot once live CoT opens', async () => {
    const { client, timeline, createdCards } = createStreamTimelineClient();
    const progress = new FeishuProgressReporter(client, 'oc_chat', 'om_user', true);
    const session = await FeishuStreamSession.create({
      client,
      target: { channelId: 'feishu-1', chatId: 'oc_chat', chatKey: 'feishu:oc_chat', replyToMessageId: 'om_user' },
      progress,
      minUpdateIntervalMs: 0,
    });

    await session.setContent('我先检查一下配置。');
    expect(createdCards).toHaveLength(1);

    await session.pushProgress({
      kind: 'tool_start',
      toolCallId: 'c1',
      title: 'read_file',
      detail: '{"path":"config.json"}',
    });
    await session.pushProgress({
      kind: 'tool_end',
      toolCallId: 'c1',
      title: 'read_file',
      detail: 'done',
    });

    const res = await session.finish('我先检查一下配置。\n\n配置一切正常。');
    expect(res.providerMessageIds).toEqual(['om_card_1', 'om_card_2']);

    const cotCreateIdx = timeline.indexOf('cot_create');
    const card2SendIdx = timeline.indexOf('card_send:om_card_2');
    expect(card2SendIdx).toBeGreaterThan(cotCreateIdx);
  });

  it('handles rotate() before any card is created (approval before text)', async () => {
    const { client, createdCards, finishedSettings } = createStreamTimelineClient();
    const progress = new FeishuProgressReporter(client, 'oc_chat', 'om_user', true);
    const session = await FeishuStreamSession.create({
      client,
      target: { channelId: 'feishu-1', chatId: 'oc_chat', chatKey: 'feishu:oc_chat', replyToMessageId: 'om_user' },
      progress,
      minUpdateIntervalMs: 0,
    });

    await session.rotate();
    expect(createdCards).toHaveLength(0);
    session.interactionPresented();

    const res = await session.finish('审批已通过，操作完成。');
    expect(res.providerMessageIds).toEqual(['om_card_1']);
    expect(finishedSettings[0].summary).toBe('审批已通过，操作完成。');
  });

  it('does not drop a queued fire-and-forget tool_end when finish() is called immediately', async () => {
    const { client, puts } = createMockLarkClient();
    const reporter = new FeishuProgressReporter(client, 'oc_chat', 'om_user', true, {
      flushIntervalMs: 250,
    });

    void reporter.push({
      kind: 'tool_start',
      toolCallId: 'c_race',
      title: 'edit_file',
      detail: '{"path":"a.ts"}',
    });
    void reporter.push({
      kind: 'tool_end',
      toolCallId: 'c_race',
      title: 'edit_file',
      detail: 'updated',
    });
    await reporter.finish('completed');

    const events = decodeEvents(puts);
    expect(events.map((e) => e.type)).toEqual([
      'RUN_STARTED',
      'TOOL_CALL_START',
      'TOOL_CALL_ARGS',
      'TOOL_CALL_END',
      'TOOL_CALL_RESULT',
      'RUN_FINISHED',
    ]);
  });
});
