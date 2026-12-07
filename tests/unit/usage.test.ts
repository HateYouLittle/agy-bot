import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BotRegistry } from '../../src/bots/bot-registry.js';
import { initHomeStorage } from '../../src/config/store.js';
import type { BotRuntimePool } from '../../src/runtime/bot-runtime-pool.js';
import {
  fetchAgyUsage,
  formatUsageMarkdown,
  parseAgyUsageOutput,
  type AgyUsageResult,
} from '../../src/runtime/usage-fetcher.js';
import { BusyTurnDispatcher } from '../../src/semantic/busy-dispatcher.js';
import type { ChannelAdapter } from '../../src/semantic/channel-adapter.js';
import {
  CommandRouter,
  isBypassCommand,
  parseSlashCommand,
} from '../../src/semantic/command-router.js';
import { SessionStore } from '../../src/semantic/session-store.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const SAMPLE_USAGE_JSON = JSON.stringify({
  conversation_id: '',
  status: 'SUCCESS',
  response:
    'Gemini Models\tWeekly Limit Remaining\t74%\t2026-12-13T02:19:13Z\nGemini Models\tFive Hour Limit Remaining\t98%\t2026-12-06T19:08:42Z\nClaude and GPT models\tWeekly Limit Remaining\t99%\t2026-12-09T09:10:37Z\nClaude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z\n',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          description:
            'Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen, Orchestrator (Neon)',
          buckets: [
            {
              id: 'gemini-weekly',
              name: 'Weekly Limit Remaining',
              description: 'You have used some of your weekly limit, it will fully refresh in 6 days, 12 hours.',
              window: 'weekly',
              remaining_fraction: 0.7362136840820312,
              reset_time: '2026-12-13T02:19:13Z',
            },
            {
              id: 'gemini-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 0.9814957976341248,
              reset_time: '2026-12-06T19:08:42Z',
            },
          ],
        },
        {
          name: 'Claude and GPT models',
          description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
          buckets: [
            {
              id: '3p-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 0.9916201233863831,
              reset_time: '2026-12-09T09:10:37Z',
            },
            {
              id: '3p-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 1,
              reset_time: '1970-01-01T00:00:00Z',
            },
          ],
        },
      ],
    },
  },
});

function createStubAgyScript(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'agy-usage-stub-'));
  tempDirs.push(dir);
  const scriptPath = join(dir, 'agy');
  writeFileSync(scriptPath, `#!${process.execPath}\n${body}`, 'utf8');
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

describe('Usage Fetcher, Formatter & /usage Command', () => {
  it('parses structured agy usage JSON, multi-line output, fallback rawText, and errors', () => {
    const parsed = parseAgyUsageOutput(SAMPLE_USAGE_JSON);
    expect(parsed.status).toBe('SUCCESS');
    expect(parsed.groups).toHaveLength(2);
    expect(parsed.groups[0].name).toBe('Gemini Models');
    expect(parsed.groups[0].buckets).toHaveLength(2);
    expect(parsed.groups[1].buckets[1].reset_time).toBe('1970-01-01T00:00:00Z');

    const multiline = parseAgyUsageOutput(`debug notice\n${SAMPLE_USAGE_JSON}\n`);
    expect(multiline.groups).toHaveLength(2);

    const fallback = parseAgyUsageOutput(
      JSON.stringify({ status: 'SUCCESS', response: 'Quota\t100%' }),
    );
    expect(fallback.groups).toEqual([]);
    expect(fallback.rawText).toBe('Quota\t100%');

    expect(() =>
      parseAgyUsageOutput(JSON.stringify({ status: 'FAILED', error: 'Not signed in' })),
    ).toThrow('Not signed in');
    expect(() => parseAgyUsageOutput('   ')).toThrow('agy usage returned empty output');
    expect(() => parseAgyUsageOutput('not-json')).toThrow('Failed to parse agy usage JSON output');
  });

  it('formats fallback usage markdown cleanly without block progress glyphs or epoch sentinel', () => {
    const now = new Date('2026-12-06T14:15:00Z');
    const parsed = parseAgyUsageOutput(SAMPLE_USAGE_JSON);
    const md = formatUsageMarkdown(parsed, { now, timeZone: 'Asia/Shanghai' });

    expect(md).toContain('**Gemini Models**');
    expect(md).toContain('模型：Gemini 4 Neon · Gemini 4 Carbon · Gemini 4 Hydrogen · Orchestrator (Neon)');
    expect(md).toContain('**每周额度**：**74%**（6天12小时后刷新，12-13 10:19）');
    expect(md).toContain('**5 小时额度**：**98%**（4小时53分后刷新，12-07 03:08）');
    expect(md).toContain('**5 小时额度**：**100%**（满额未消耗，暂未计时）');
    expect(md).not.toContain('1970-01-01');
    expect(md).not.toContain('█');

    const thresholdUsage: AgyUsageResult = {
      status: 'SUCCESS',
      groups: [
        {
          name: 'Thresholds',
          buckets: [
            {
              id: 'warn',
              name: 'Warn',
              window: 'weekly',
              remaining_fraction: 0.35,
              reset_time: '2026-12-06T14:10:00Z',
            },
            {
              id: 'low',
              name: 'Low',
              window: '5h',
              remaining_fraction: 0.1,
            },
          ],
        },
      ],
    };
    const thresholdMd = formatUsageMarkdown(thresholdUsage, { now, timeZone: 'Asia/Shanghai' });
    expect(thresholdMd).toContain('**每周额度**：**35%**（即将刷新，12-06 22:10）');
    expect(thresholdMd).toContain('**5 小时额度**：**10%**（周期信息暂无）');

    expect(
      formatUsageMarkdown({ status: 'SUCCESS', groups: [], rawText: 'Plain quota text' }),
    ).toBe('```text\nPlain quota text\n```');
    expect(formatUsageMarkdown({ status: 'SUCCESS', groups: [] })).toBe('暂无订阅额度数据。');
  });

  it('spawns agy usage --json, handles auth failures, and enforces timeouts', async () => {
    const okBin = createStubAgyScript(`
      const args = process.argv.slice(2);
      if (args.join(' ') !== 'usage --json') {
        process.stderr.write('unexpected args: ' + args.join(' '));
        process.exit(2);
      }
      process.stdout.write(${JSON.stringify(SAMPLE_USAGE_JSON)});
    `);
    const result = await fetchAgyUsage({ agyBinary: okBin, timeoutMs: 5000 });
    expect(result.groups).toHaveLength(2);
    expect(result.groups[0].buckets[0].id).toBe('gemini-weekly');

    const unauthBin = createStubAgyScript(`
      process.stderr.write('Error: Please sign in to view account usage.\\n');
      process.exit(1);
    `);
    await expect(fetchAgyUsage({ agyBinary: unauthBin, timeoutMs: 5000 })).rejects.toThrow(
      'Error: Please sign in to view account usage.',
    );

    const slowBin = createStubAgyScript(`
      setTimeout(() => process.exit(0), 5000);
    `);
    await expect(fetchAgyUsage({ agyBinary: slowBin, timeoutMs: 120 })).rejects.toThrow(
      'agy usage timed out after 120ms',
    );
  });

  it('routes /usage, /help, menu_usage, and usage_refresh via CommandRouter', async () => {
    expect(isBypassCommand('/usage')).toBe(true);
    expect(parseSlashCommand('/usage')).toEqual({ name: 'usage', args: '' });

    const home = mkdtempSync(join(tmpdir(), 'agy-bot-usage-cmd-'));
    tempDirs.push(home);
    initHomeStorage(home);
    new BotRegistry(home).createBot({ id: 'work-bot', name: 'Work Bot' });
    const sessionStore = new SessionStore(home);

    const cards: Array<{ title: string; markdown: string }> = [];
    const usageCards: AgyUsageResult[] = [];
    const updatedUsageCards: Array<{ messageId: string; usage: AgyUsageResult }> = [];
    const texts: string[] = [];
    const adapterWithCard = {
      botId: 'work-bot',
      channelId: 'fs-1',
      type: 'feishu',
      getStatus: () => ({ state: 'connected', connected: true }),
      sendStatusCard: async (_target: unknown, title: string, markdown: string) => {
        cards.push({ title, markdown });
      },
      sendUsageCard: async (_target: unknown, usage: AgyUsageResult) => {
        usageCards.push(usage);
        return { channelId: 'fs-1', messageId: 'm_usage_sent', chatId: 'oc_1' };
      },
      updateUsageCard: async (ref: { messageId: string }, usage: AgyUsageResult) => {
        updatedUsageCards.push({ messageId: ref.messageId, usage });
      },
      sendText: async (_target: unknown, text: string) => {
        texts.push(text);
        return null;
      },
    } as unknown as ChannelAdapter;

    const adapterFallbackOnly = {
      botId: 'work-bot',
      channelId: 'fs-1',
      type: 'feishu',
      getStatus: () => ({ state: 'connected', connected: true }),
      sendStatusCard: async (_target: unknown, title: string, markdown: string) => {
        cards.push({ title, markdown });
      },
      sendText: async (_target: unknown, text: string) => {
        texts.push(text);
        return null;
      },
    } as unknown as ChannelAdapter;

    const target = {
      channelId: 'fs-1',
      channelType: 'feishu' as const,
      chatId: 'oc_1',
      chatType: 'p2p' as const,
      chatKey: 'fs-1:p2p:oc_1',
    };

    const sampleUsage = parseAgyUsageOutput(SAMPLE_USAGE_JSON);
    let shouldFail = false;

    const router = new CommandRouter({
      customHome: home,
      runtimePool: {} as unknown as BotRuntimePool,
      sessionStore,
      dispatcher: new BusyTurnDispatcher(),
      fetchUsage: async () => {
        if (shouldFail) throw new Error('Please sign in first');
        return sampleUsage;
      },
    });

    const ensureSession = async () => ({ sessionId: 'sess-1', configOptions: [] });

    try {
      const handledUsage = await router.handleTextCommand(
        adapterWithCard,
        {
          eventId: 'e1',
          messageId: 'm1',
          channelId: 'fs-1',
          channelType: 'feishu',
          chatId: 'oc_1',
          chatType: 'p2p',
          senderId: 'ou_1',
          text: '/usage',
          mentionsBot: true,
          attachments: [],
          receivedAt: Date.now(),
          target,
        },
        ensureSession,
      );
      expect(handledUsage).toBe(true);
      expect(usageCards).toHaveLength(1);
      expect(usageCards[0]).toEqual(sampleUsage);

      // Fallback to sendStatusCard when adapter has no sendUsageCard
      await router.handleTextCommand(
        adapterFallbackOnly,
        {
          eventId: 'e1b',
          messageId: 'm1b',
          channelId: 'fs-1',
          channelType: 'feishu',
          chatId: 'oc_1',
          chatType: 'p2p',
          senderId: 'ou_1',
          text: '/usage',
          mentionsBot: true,
          attachments: [],
          receivedAt: Date.now(),
          target,
        },
        ensureSession,
      );
      expect(cards).toHaveLength(1);
      expect(cards[0].title).toBe('订阅额度使用情况');
      expect(cards[0].markdown).toContain('**Gemini Models**');
      expect(cards[0].markdown).not.toContain('1970-01-01');

      shouldFail = true;
      await router.handleTextCommand(
        adapterWithCard,
        {
          eventId: 'e2',
          messageId: 'm2',
          channelId: 'fs-1',
          channelType: 'feishu',
          chatId: 'oc_1',
          chatType: 'p2p',
          senderId: 'ou_1',
          text: '/usage',
          mentionsBot: true,
          attachments: [],
          receivedAt: Date.now(),
          target,
        },
        ensureSession,
      );
      expect(texts).toContain('❌ 查询订阅额度失败：Please sign in first');

      await router.handleTextCommand(
        adapterWithCard,
        {
          eventId: 'e3',
          messageId: 'm3',
          channelId: 'fs-1',
          channelType: 'feishu',
          chatId: 'oc_1',
          chatType: 'p2p',
          senderId: 'ou_1',
          text: '/help',
          mentionsBot: true,
          attachments: [],
          receivedAt: Date.now(),
          target,
        },
        ensureSession,
      );
      expect(cards.at(-1)?.markdown).toContain('/usage');

      shouldFail = false;
      const usageCountBefore = usageCards.length;
      const toast = await router.handleMenuCardAction(
        adapterWithCard,
        {
          actionId: 'button',
          channelId: 'fs-1',
          chatId: 'oc_1',
          messageId: 'm_menu',
          operatorId: 'ou_1',
          value: { kind: 'menu', action: 'menu_usage' },
        },
        target,
        ensureSession,
      );
      expect(toast).toBe('📈 正在查询订阅额度…');

      await new Promise<void>((resolve, reject) => {
        const start = Date.now();
        const check = () => {
          if (usageCards.length > usageCountBefore) {
            resolve();
            return;
          }
          if (Date.now() - start > 2000) {
            reject(new Error('menu_usage did not send usage card in time'));
            return;
          }
          setTimeout(check, 20);
        };
        check();
      });
      expect(usageCards).toHaveLength(2);

      const refreshToast = router.handleUsageCardAction(
        adapterWithCard,
        {
          actionId: 'button',
          channelId: 'fs-1',
          chatId: 'oc_1',
          messageId: 'm_usage',
          operatorId: 'ou_1',
          value: { kind: 'usage', action: 'usage_refresh' },
        },
        target,
      );
      expect(refreshToast).toBe('🔄 正在刷新订阅额度…');

      await new Promise<void>((resolve, reject) => {
        const start = Date.now();
        const check = () => {
          if (updatedUsageCards.length > 0) {
            resolve();
            return;
          }
          if (Date.now() - start > 2000) {
            reject(new Error('usage_refresh did not update usage card in time'));
            return;
          }
          setTimeout(check, 20);
        };
        check();
      });
      expect(updatedUsageCards[0]).toEqual({ messageId: 'm_usage', usage: sampleUsage });
    } finally {
      sessionStore.closeAll();
    }
  });

  it('parses multi-line pretty JSON preceded by warning lines', () => {
    const pretty = JSON.stringify(JSON.parse(SAMPLE_USAGE_JSON), null, 2);
    const parsed = parseAgyUsageOutput(
      `[warn] using fallback endpoint\nNotice: cache stale\n${pretty}\n`,
    );
    expect(parsed.status).toBe('SUCCESS');
    expect(parsed.groups).toHaveLength(2);
    expect(parsed.groups[0].name).toBe('Gemini Models');
  });

  it('deduplicates concurrent usage_refresh clicks and concurrent /usage loads', async () => {
    const home = mkdtempSync(join(tmpdir(), 'agy-bot-usage-dedup-'));
    tempDirs.push(home);
    initHomeStorage(home);
    const registry = new BotRegistry(home);
    registry.createBot({ id: 'bot-a', name: 'Bot A', defaultMode: 'auto' });

    const sessionStore = new SessionStore(home);
    let fetchCalls = 0;
    let resolveFetch!: (val: AgyUsageResult) => void;
    const sample: AgyUsageResult = { status: 'SUCCESS', groups: [] };

    const router = new CommandRouter({
      customHome: home,
      runtimePool: {} as unknown as BotRuntimePool,
      sessionStore,
      dispatcher: new BusyTurnDispatcher(),
      fetchUsage: async () => {
        fetchCalls += 1;
        return await new Promise<AgyUsageResult>((resolve) => {
          resolveFetch = resolve;
        });
      },
    });

    const updated: string[] = [];
    const adapter = {
      botId: 'bot-a',
      channelId: 'fs-1',
      type: 'feishu',
      updateUsageCard: async (ref: { messageId: string }) => {
        updated.push(ref.messageId);
      },
    } as unknown as ChannelAdapter;

    const target = {
      channelId: 'fs-1',
      channelType: 'feishu' as const,
      chatId: 'oc_1',
      chatType: 'p2p' as const,
      chatKey: 'fs-1:p2p:oc_1',
    };

    try {
      const action = {
        actionId: 'button',
        channelId: 'fs-1',
        chatId: 'oc_1',
        messageId: 'msg_1',
        operatorId: 'ou_1',
        value: { kind: 'usage', action: 'usage_refresh' },
      };

      expect(router.handleUsageCardAction(adapter, action, target)).toBe('🔄 正在刷新订阅额度…');
      expect(router.handleUsageCardAction(adapter, action, target)).toBe(
        '🔄 刷新正在进行中，请稍候…',
      );
      expect(fetchCalls).toBe(1);

      resolveFetch(sample);
      await new Promise((r) => setTimeout(r, 30));
      expect(updated).toEqual(['msg_1']);

      // Once settled, subsequent clicks work normally again
      expect(router.handleUsageCardAction(adapter, action, target)).toBe('🔄 正在刷新订阅额度…');
      expect(fetchCalls).toBe(2);
      resolveFetch(sample);
      await new Promise((r) => setTimeout(r, 30));
      expect(updated).toEqual(['msg_1', 'msg_1']);
    } finally {
      sessionStore.closeAll();
    }
  });

  it('falls back to SIGKILL if timed-out usage child process ignores SIGTERM', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-bot-usage-sigkill-'));
    tempDirs.push(dir);
    const pidFile = join(dir, 'child.pid');
    const fakeBin = join(dir, 'agy-stub');
    writeFileSync(
      fakeBin,
      `#!/bin/sh
trap '' TERM
echo $$ > ${JSON.stringify(pidFile)}
exec sleep 10
`,
    );
    chmodSync(fakeBin, 0o755);

    await expect(fetchAgyUsage({ agyBinary: fakeBin, timeoutMs: 1000 })).rejects.toThrow(
      /timed out/i,
    );

    const pid = Number(readFileSync(pidFile, 'utf8'));
    // Wait up to 3s for the 2s SIGKILL escalation timer to reap the stub child
    const deadline = Date.now() + 3000;
    let alive = true;
    while (Date.now() < deadline) {
      try {
        process.kill(pid, 0);
        await new Promise((r) => setTimeout(r, 100));
      } catch {
        alive = false;
        break;
      }
    }
    if (alive) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // ignore
      }
    }
    expect(alive).toBe(false);
  });
});
