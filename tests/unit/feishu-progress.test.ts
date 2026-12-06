import { describe, expect, it } from 'vitest';
import { FeishuProgressReporter, inferToolIcon } from '../../src/channels/feishu/feishu-progress.js';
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
