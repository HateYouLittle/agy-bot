import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BotRegistry } from '../../src/bots/bot-registry.js';
import { WeixinChannelAdapter } from '../../src/channels/weixin/weixin-adapter.js';
import type { WeixinApi, WeixinMessage } from '../../src/channels/weixin/weixin-api.js';
import type { WeixinPoller } from '../../src/channels/weixin/weixin-poller.js';
import {
  defangWeixinFalseLinks,
  deliverChunkedReply,
  renderWeixinMarkdown,
  splitWeixinBubbles,
  WeixinPaginationStore,
  WeixinSendBudget,
} from '../../src/channels/weixin/weixin-render.js';
import { WeixinChannelStateStore } from '../../src/channels/weixin/weixin-state.js';
import { WeixinChannelBindingSchema } from '../../src/config/schema.js';
import { isBypassCommand } from '../../src/semantic/command-router.js';
import { WEIXIN_MOBILE_FORMATTING_HINT } from '../../src/semantic/turn-coordinator.js';
import type { CardActionEvent, DeliveryTarget, InboundMessage } from '../../src/semantic/types.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const TARGET: DeliveryTarget = {
  channelId: 'weixin-1',
  channelType: 'weixin',
  chatId: 'owner',
  chatType: 'p2p',
  chatKey: 'weixin-1:p2p:owner',
};

function createMockApi(overrides: Partial<WeixinApi> = {}) {
  const sendTextCalls: Array<{ toUserId: string; text: string }> = [];
  const sendTypingCalls: Array<{ status: number }> = [];
  let seq = 0;
  const api: WeixinApi = {
    beginLogin: vi.fn(async () => ({ qrcode: 'q', qrcodeUrl: 'https://ilinkai.weixin.qq.com/q' })),
    pollLogin: vi.fn(async () => ({ status: 'wait' as const })),
    notifyStart: vi.fn(async () => ({})),
    notifyStop: vi.fn(async () => ({})),
    getUpdates: vi.fn(async () => ({ ret: 0, msgs: [], get_updates_buf: '' })),
    getConfig: vi.fn(async () => ({ typingTicket: 'ticket' })),
    sendTyping: vi.fn(async (req) => {
      sendTypingCalls.push({ status: req.status });
      return true;
    }),
    sendText: vi.fn(async (req) => {
      sendTextCalls.push({ toUserId: req.toUserId, text: req.text });
      seq += 1;
      return { providerMessageIds: [`msg-${seq}`] };
    }),
    sendImage: vi.fn(async () => ({ messageId: 'img-1' })),
    sendFile: vi.fn(async () => ({ messageId: 'file-1' })),
    inboundImages: vi.fn(() => []),
    inboundFiles: vi.fn(() => []),
    ...overrides,
  };
  return { api, sendTextCalls, sendTypingCalls };
}

function inboundText(text: string): WeixinMessage {
  return {
    message_id: `m-${Math.random().toString(36).slice(2)}`,
    from_user_id: 'owner',
    message_type: 1,
    context_token: 'ctx-1',
    seq: 1,
    create_time_ms: Date.now(),
    item_list: [{ type: 1, text_item: { text } }],
  };
}

describe('Weixin mobile UX rendering & defanging', () => {
  it('strips local file:// links with line numbers and preserves underscores in identifiers', () => {
    const md = [
      '翻过 [state.json](file:///home/ubuntu/.agy-bot/state.json) 和 [gateway.out.log](file:///home/ubuntu/.agy-bot/gateway.out.log) 破案了。',
      '',
      '3. 先在 [weixin-stream.ts](file:///home/ubuntu/agy-bot/src/channels/weixin/weixin-stream.ts#L249) 阻塞等待，随后触发 `DEFAULT_TIMEOUT_MS = 15_000` 和 bare snake_case_value。',
      '  - 子项一：检查 [weixin-api.ts](file:///home/ubuntu/agy-bot/src/channels/weixin/weixin-api.ts#L20-L35)',
      '  - 子项二：查看 [PR #230911](https://github.com/openclaw/openclaw/pull/230911) 与 [同链接](https://github.com/openclaw/openclaw/pull/230911)',
    ].join('\n');

    const out = renderWeixinMarkdown(md);
    expect(out).not.toContain('file:///');
    expect(out).toContain('state\u200B.json');
    expect(out).toContain('gateway\u200B.out\u200B.log');
    expect(out).toContain('weixin-stream\u200B.ts:249');
    expect(out).toContain('weixin-api\u200B.ts:20-35');
    // Regression: underscores in identifiers must never be eaten as italics
    expect(out).toContain('DEFAULT_TIMEOUT_MS = 15_000');
    expect(out).toContain('snake_case_value');
    // Nested bullets keep indentation
    expect(out).toContain('  ◦ 子项一：');
    expect(out).toContain('  ◦ 子项二：');
    // External links deduplicated into footnotes
    expect(out).toContain('PR #230911 [1]');
    expect(out).toContain('同链接 [1]');
    expect(out).toContain('📎 参考链接\n[1] https://github.com/openclaw/openclaw/pull/230911');
  });

  it('defangs false filename links outside code blocks while keeping URLs, emails, and code blocks intact', () => {
    const md = [
      '查看 src/weixin-render.ts 与 wang@example.com 以及 https://github.com/HateYouLittle/agy-bot/blob/main/package.json',
      '',
      '```bash',
      'cat /home/ubuntu/.agy-bot/state.json && node dist/index.js',
      '```',
    ].join('\n');

    const out = renderWeixinMarkdown(md);
    expect(out).toContain('src/weixin-render\u200B.ts');
    expect(out).toContain('wang@example.com');
    expect(out).toContain('https://github.com/HateYouLittle/agy-bot/blob/main/package.json');
    // Fenced code block must remain copy-paste clean with zero ZWSP
    expect(out).toContain('cat /home/ubuntu/.agy-bot/state.json && node dist/index.js');
    expect(defangWeixinFalseLinks('v0.2.2 保持不变')).toBe('v0.2.2 保持不变');
  });

  it('renders 3+ column tables as mobile card blocks and standalone bold lines as subheadings', () => {
    const md = [
      '**重点模块**',
      '',
      '| 模块 | 状态 | 说明 |',
      '| --- | --- | --- |',
      '| weixin-render | 完成 | 精排与防蓝链 |',
      '| weixin-stream | 完成 | 非阻塞 stopTyping |',
    ].join('\n');

    const out = renderWeixinMarkdown(md);
    expect(out).toContain('▸ 重点模块');
    expect(out).toContain('▸ weixin-render\n  状态：完成\n  说明：精排与防蓝链');
    expect(out).toContain('▸ weixin-stream\n  状态：完成\n  说明：非阻塞 stopTyping');
  });

  it('respects inline linkMode while still stripping local file:// URLs', () => {
    const md = '读 [docs](https://example.com/docs) 与 [local.ts](file:///tmp/local.ts#L5)';
    const out = renderWeixinMarkdown(md, { linkMode: 'inline', preventFalseLinks: false });
    expect(out).toContain('docs (https://example.com/docs)');
    expect(out).not.toContain('📎 参考链接');
    expect(out).toContain('local.ts:5');
    expect(out).not.toContain('file://');
  });
});

describe('Weixin semantic multi-bubble split & failure recovery', () => {
  it('splits multi-section replies into readable bubbles without forcing unnecessary /more', () => {
    const rendered = [
      '▎ 结论',
      '这是第一段核心结论内容。'.repeat(18),
      '',
      '▎ 排查过程',
      '这是第二段详细排查步骤。'.repeat(18),
      '',
      '▎ 下一步建议',
      '这是第三段操作建议说明。'.repeat(18),
    ].join('\n');

    const bubbles = splitWeixinBubbles(rendered, {
      maxChars: 1800,
      targetBubbleChars: 300,
      maxBubbles: 3,
      bubbleSplit: 'auto',
    });
    expect(bubbles.length).toBeGreaterThanOrEqual(2);
    expect(bubbles.length).toBeLessThanOrEqual(3);
    expect(bubbles[0]).toContain('▎ 结论');
  });

  it('preserves unsent chunks in pagination queue when sendChunk throws a transient error', async () => {
    const budget = new WeixinSendBudget(8);
    budget.reset('chat', 8);
    const pagination = new WeixinPaginationStore();
    let attempt = 0;

    await expect(
      deliverChunkedReply({
        chatId: 'chat',
        chunks: ['第一泡', '第二泡', '第三泡'],
        maxChars: 1800,
        maxChunksPerTurn: 3,
        budget,
        pagination,
        sendChunk: async () => {
          attempt += 1;
          if (attempt === 2) throw new Error('微信服务请求超时。');
          return { providerMessageIds: [`id-${attempt}`] };
        },
      }),
    ).rejects.toThrow('微信服务请求超时');

    // Unsent bubbles (2 & 3) stay recoverable via /more or 继续
    expect(pagination.get('chat')).toEqual(['第二泡', '第三泡']);
  });
});

describe('WeixinStreamHandle non-blocking stopTyping, /wx config, natural 继续 & sendUsageCard', () => {
  it('does not block finish() final message delivery on a slow sendTyping(2) call', async () => {
    const home = makeTempDir('agy-wx-nonblock-');
    let releaseStopTyping!: () => void;
    const stopTypingPromise = new Promise<boolean>((resolve) => {
      releaseStopTyping = () => resolve(true);
    });
    const mock = createMockApi({
      sendTyping: vi.fn(async (req) => {
        if (req.status === 2) return await stopTypingPromise;
        return true;
      }),
    });

    const binding = WeixinChannelBindingSchema.parse({
      id: 'weixin-1',
      type: 'weixin',
      accountId: 'bot@im.bot',
      ownerUserId: 'owner',
      botToken: 'token',
    });
    const state = new WeixinChannelStateStore(join(home, 'state.json'));
    const adapter = new WeixinChannelAdapter('bot-1', binding, {
      customHome: home,
      api: mock.api,
      stateStore: state,
      poller: {
        start: async () => {},
        stop: async () => {},
        getStatus: () => ({ connected: true, state: 'connected', lastError: null }),
      } as unknown as WeixinPoller,
    });
    await adapter.start({
      onMessage: async (_m: InboundMessage) => {},
      onCardAction: async (_a: CardActionEvent) => ({}),
    });

    const stream = await adapter.openStream(TARGET);
    // finish() should complete immediately even though sendTyping(2) is still pending!
    const res = await stream.finish('正文立刻送达');
    expect(res.providerMessageIds).toHaveLength(1);
    expect(mock.sendTextCalls[0]?.text).toContain('正文立刻送达');
    releaseStopTyping();
  });

  it('handles /wx settings persistence, natural-language 继续 pagination, and mobile sendUsageCard', async () => {
    const home = makeTempDir('agy-wx-cmd-');
    const registry = new BotRegistry(home);
    registry.createBot({ id: 'bot-1', name: 'Test Bot' });
    const binding = WeixinChannelBindingSchema.parse({
      id: 'weixin-1',
      type: 'weixin',
      accountId: 'bot@im.bot',
      ownerUserId: 'owner',
      botToken: 'token',
      ux: { maxChars: 300, maxChunksPerTurn: 2 },
    });
    registry.updateBot('bot-1', (b) => ({ ...b, channels: [binding] }));

    const mock = createMockApi();
    const state = new WeixinChannelStateStore(join(home, 'state.json'));
    const adapter = new WeixinChannelAdapter('bot-1', binding, {
      customHome: home,
      api: mock.api,
      stateStore: state,
      poller: {
        start: async () => {},
        stop: async () => {},
        getStatus: () => ({ connected: true, state: 'connected', lastError: null }),
      } as unknown as WeixinPoller,
    });
    const onMessage = vi.fn(async (_m: InboundMessage) => {});
    await adapter.start({
      onMessage,
      onCardAction: async (_a: CardActionEvent) => ({}),
    });

    const deliver = (msg: WeixinMessage) =>
      (adapter as unknown as { handleInboundMessage(m: WeixinMessage): Promise<void> }).handleInboundMessage(msg);

    // 1. /wx status and mutation persisted to bot.json
    await deliver(inboundText('/wx'));
    expect(mock.sendTextCalls.at(-1)?.text).toContain('▎ 微信体验设置');

    await deliver(inboundText('/wx bubble off'));
    expect(mock.sendTextCalls.at(-1)?.text).toContain('已关闭多气泡拆分');
    const saved = registry.getBot('bot-1').channels[0];
    expect(saved.type === 'weixin' && saved.ux.bubbleSplit).toBe('off');

    await deliver(inboundText('/wx links inline'));
    expect(registry.getBot('bot-1').channels[0].type === 'weixin' && (registry.getBot('bot-1').channels[0] as typeof binding).ux.linkMode).toBe('inline');

    // 2. Natural-language "继续" resumes queued long-reply chunks
    await adapter.sendText(TARGET, `${'甲'.repeat(280)}\n\n${'乙'.repeat(280)}\n\n${'丙'.repeat(280)}`);
    const beforeCount = mock.sendTextCalls.length;
    await deliver(inboundText('继续'));
    expect(mock.sendTextCalls.length).toBeGreaterThan(beforeCount);
    expect(onMessage).not.toHaveBeenCalled();

    // Once pagination is empty, "继续" passes through to normal chat
    await deliver(inboundText('继续'));
    expect(onMessage).toHaveBeenCalledTimes(1);

    // 3. Mobile sendUsageCard formatting
    await adapter.sendUsageCard(TARGET, {
      status: 'SUCCESS',
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            {
              id: 'weekly',
              name: 'Weekly',
              window: 'weekly',
              remaining_fraction: 0.85,
              reset_time: new Date(Date.now() + 24 * 3600_000).toISOString(),
            },
            {
              id: '5h',
              name: '5h',
              window: '5h',
              remaining_fraction: 0.15,
              reset_time: new Date(Date.now() + 2 * 3600_000).toISOString(),
            },
          ],
        },
      ],
    });
    const usageMsg = mock.sendTextCalls.at(-1)?.text ?? '';
    expect(usageMsg).toContain('▎ 订阅额度速览');
    expect(usageMsg).toContain('🟢 每周额度：85%');
    expect(usageMsg).toContain('🔴 5 小时额度：15%');
  });

  it('registers mobile short command aliases as bypass commands and exposes Weixin prompt hint', () => {
    for (const cmd of ['/s', '/u', '/x', '/h', '/next', '/wx']) {
      expect(isBypassCommand(cmd)).toBe(true);
    }
    expect(WEIXIN_MOBILE_FORMATTING_HINT).toContain('Weixin Mobile');
    expect(WEIXIN_MOBILE_FORMATTING_HINT).toContain('file://');
  });
});
