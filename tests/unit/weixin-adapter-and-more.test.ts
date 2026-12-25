import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WeixinChannelAdapter } from '../../src/channels/weixin/weixin-adapter.js';
import {
  WeixinApiError,
  type WeixinApi,
  type WeixinMessage,
} from '../../src/channels/weixin/weixin-api.js';
import {
  deliverChunkedReply,
  renderWeixinMarkdown,
  splitWeixinText,
  WeixinPaginationStore,
  WeixinSendBudget,
} from '../../src/channels/weixin/weixin-render.js';
import { WeixinChannelStateStore } from '../../src/channels/weixin/weixin-state.js';
import { WeixinChannelBindingSchema, type WeixinChannelBinding } from '../../src/config/schema.js';
import type { WeixinPoller } from '../../src/channels/weixin/weixin-poller.js';
import { evaluateChannelAccess } from '../../src/semantic/router.js';
import type {
  ApprovalPrompt,
  CardActionEvent,
  DeliveryTarget,
  InboundMessage,
  QuestionPrompt,
} from '../../src/semantic/types.js';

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

interface MockApiState {
  api: WeixinApi;
  sendTextCalls: Array<{ toUserId: string; text: string; contextToken?: string }>;
  sendTypingCalls: Array<{ status: number; toUserId: string }>;
  failSendText?: (text: string, index: number) => Error | undefined;
}

function createMockApi(): MockApiState {
  const state: MockApiState = {
    api: null as unknown as WeixinApi,
    sendTextCalls: [],
    sendTypingCalls: [],
  };
  let messageSeq = 0;
  state.api = {
    beginLogin: vi.fn(async () => ({
      qrcode: 'qr',
      qrcodeUrl: 'https://ilinkai.weixin.qq.com/qr',
    })),
    pollLogin: vi.fn(async () => ({ status: 'wait' as const })),
    notifyStart: vi.fn(async () => ({})),
    notifyStop: vi.fn(async () => ({})),
    getUpdates: vi.fn(async () => ({ ret: 0, msgs: [], get_updates_buf: '' })),
    getConfig: vi.fn(async () => ({ typingTicket: 'typing-ticket' })),
    sendTyping: vi.fn(async (req) => {
      state.sendTypingCalls.push({ status: req.status, toUserId: req.toUserId });
      return true;
    }),
    sendText: vi.fn(async (req) => {
      const index = state.sendTextCalls.length;
      const failure = state.failSendText?.(req.text, index);
      if (failure) throw failure;
      state.sendTextCalls.push({
        toUserId: req.toUserId,
        text: req.text,
        contextToken: req.contextToken,
      });
      messageSeq += 1;
      return { providerMessageIds: [`msg-${messageSeq}`] };
    }),
    sendImage: vi.fn(async () => ({ messageId: 'img-1' })),
    sendFile: vi.fn(async () => ({ messageId: 'file-1' })),
    inboundImages: vi.fn(() => []),
    inboundFiles: vi.fn(() => []),
  };
  return state;
}

async function createTestAdapter(options: {
  ux?: Partial<WeixinChannelBinding['ux']>;
  access?: Partial<WeixinChannelBinding['access']>;
  ownerUserId?: string;
} = {}) {
  const home = makeTempDir('agy-wx-adapter-');
  const binding = WeixinChannelBindingSchema.parse({
    id: 'weixin-1',
    type: 'weixin',
    enabled: true,
    accountId: 'bot@im.bot',
    ownerUserId: options.ownerUserId ?? 'owner',
    botToken: 'plain-token',
    baseUrl: 'https://ilinkai.weixin.qq.com/',
    access: {
      dmPolicy: options.access?.dmPolicy ?? 'allowlist',
      allowedUsers: options.access?.allowedUsers ?? ['owner'],
      groupPolicy: 'disabled',
      allowedGroups: options.access?.allowedGroups ?? [],
    },
    ux: {
      progress: options.ux?.progress ?? 'typing',
      maxChars: options.ux?.maxChars ?? 300,
      maxChunksPerTurn: options.ux?.maxChunksPerTurn ?? 3,
      sendBudget: options.ux?.sendBudget ?? 8,
    },
  });
  const state = new WeixinChannelStateStore(join(home, 'state.json'));
  const mock = createMockApi();
  const fakePoller = {
    start: async () => {},
    stop: async () => {},
    getStatus: () => ({ connected: true, state: 'connected', lastError: null }),
  } as unknown as WeixinPoller;
  const adapter = new WeixinChannelAdapter('bot-1', binding, {
    customHome: home,
    api: mock.api,
    stateStore: state,
    poller: fakePoller,
    onLog: () => {},
  });
  const handlers = {
    onMessage: vi.fn(async (_message: InboundMessage) => {}),
    onCardAction: vi.fn(async (_action: CardActionEvent) => ({})),
  };
  await adapter.start(handlers);
  return { adapter, binding, mock, handlers, state, home };
}

async function deliverInbound(adapter: WeixinChannelAdapter, message: WeixinMessage): Promise<void> {
  await (
    adapter as unknown as { handleInboundMessage(msg: WeixinMessage): Promise<void> }
  ).handleInboundMessage(message);
}

function inboundMessage(
  senderId: string,
  text: string,
  extra: Partial<WeixinMessage> = {},
): WeixinMessage {
  return {
    message_id: `in-${Math.random().toString(36).slice(2)}`,
    from_user_id: senderId,
    message_type: 1,
    context_token: 'context-token',
    seq: 1,
    create_time_ms: Date.now(),
    item_list: [{ type: 1, text_item: { text } }],
    ...extra,
  };
}

describe('Weixin rendering, splitting, budget and pagination', () => {
  it('renders Markdown to readable Weixin plain text', () => {
    const md = [
      '# 标题',
      '',
      '**粗体** 与 *斜体* 与 ~~删除线~~ 与 `inline`',
      '',
      '[链接](https://example.test)',
      '',
      '> 引用内容',
      '',
      '- 项目一',
      '- 项目二',
      '',
      '```ts',
      'const x = 1;',
      '```',
      '',
      '| 列1 | 列2 |',
      '| --- | --- |',
      '| 值1 | 值2 |',
      '',
      '',
      '',
      '结束',
    ].join('\n');
    const out = renderWeixinMarkdown(md, { renderMode: 'plain' });
    expect(out).toContain('▎ 标题');
    expect(out).toContain('粗体 与 斜体 与 删除线 与 inline');
    expect(out).not.toContain('**');
    expect(out).toContain('链接 [1]');
    expect(out).toContain('📎 参考链接');
    expect(out).toContain('[1] https://example.test');
    expect(out).toContain('｜ 引用内容');
    expect(out).toContain('• 项目一');
    expect(out).toContain('【ts 代码】');
    expect(out).toContain('const x = 1;');
    expect(out).toContain('────────');
    expect(out).toContain('• 值1：值2');
    expect(out).not.toMatch(/\n{3,}/);
  });

  it('splits long text preferring newlines, sentence boundaries and avoiding surrogate splits', () => {
    const newlineText = `${'a'.repeat(100)}\n${'b'.repeat(100)}`;
    const newlineChunks = splitWeixinText(newlineText, 150);
    expect(newlineChunks).toEqual(['a'.repeat(100), 'b'.repeat(100)]);

    const sentenceText = `${'甲'.repeat(100)}。${'乙'.repeat(100)}`;
    const sentenceChunks = splitWeixinText(sentenceText, 150);
    expect(sentenceChunks[0]).toBe(`${'甲'.repeat(100)}。`);
    expect(sentenceChunks[1]).toBe('乙'.repeat(100));

    const emojiText = `${'a'.repeat(149)}😀${'b'.repeat(20)}`;
    const emojiChunks = splitWeixinText(emojiText, 150);
    expect(emojiChunks.every((chunk) => chunk.length <= 150)).toBe(true);
    expect(emojiChunks[0]).toBe('a'.repeat(149));
    expect(emojiChunks.join('')).toBe(emojiText);
  });

  it('enforces send budget and stops at maxChunksPerTurn with /more notice', async () => {
    const budget = new WeixinSendBudget(8);
    budget.reset('chat', 2);
    const pagination = new WeixinPaginationStore();
    const sent: string[] = [];
    const result = await deliverChunkedReply({
      chatId: 'chat',
      chunks: ['c0', 'c1', 'c2', 'c3', 'c4'],
      maxChars: 300,
      maxChunksPerTurn: 5,
      budget,
      pagination,
      sendChunk: async (chunk) => {
        sent.push(chunk);
        return { providerMessageIds: [`id-${sent.length}`] };
      },
    });
    expect(result.sentChunks).toBe(2);
    expect(result.providerMessageIds).toEqual(['id-1', 'id-2']);
    expect(sent[0]).toBe('c0');
    expect(sent[1]).toContain('/more');
    expect(budget.remaining('chat')).toBe(0);
    expect(pagination.get('chat')).toEqual(['c1', 'c2', 'c3', 'c4']);
  });

  it('preserves unsent chunks (including failed one) on ret=-2', async () => {
    const budget = new WeixinSendBudget(8);
    budget.reset('chat', 8);
    const pagination = new WeixinPaginationStore();
    const warnings: string[] = [];
    let calls = 0;
    const result = await deliverChunkedReply({
      chatId: 'chat',
      chunks: ['a', 'b', 'c'],
      maxChars: 300,
      maxChunksPerTurn: 3,
      budget,
      pagination,
      onWarn: (msg) => warnings.push(msg),
      sendChunk: async () => {
        calls += 1;
        if (calls === 2) {
          throw new WeixinApiError('send-rejected', '微信服务拒绝了回复消息。', {
            providerCode: '-2',
          });
        }
        return { providerMessageIds: [`id-${calls}`] };
      },
    });
    expect(calls).toBe(2);
    expect(result.quotaExhausted).toBe(true);
    expect(result.sentChunks).toBe(1);
    expect(pagination.get('chat')).toEqual(['b', 'c']);
    expect(warnings.some((w) => w.includes('ret=-2'))).toBe(true);
  });
});

describe('WeixinChannelAdapter long reply + /more', () => {
  it('batches long replies by maxChunksPerTurn and serves /more locally without ACP', async () => {
    const { adapter, mock, handlers } = await createTestAdapter({
      ux: { maxChars: 300, maxChunksPerTurn: 2, sendBudget: 8 },
    });
    const longText = Array.from({ length: 5 }, (_, i) => `${i}:${'x'.repeat(248)}`).join('\n\n');
    const firstId = await adapter.sendText(TARGET, longText);
    expect(firstId).toBe('msg-1');
    expect(mock.sendTextCalls).toHaveLength(2);
    expect(mock.sendTextCalls[1].text).toContain('/more');

    for (let i = 0; i < 6; i += 1) {
      await deliverInbound(adapter, inboundMessage('owner', '/more'));
      if (mock.sendTextCalls.some((call) => call.text.includes('已全部发送完毕'))) break;
    }
    expect(mock.sendTextCalls.some((call) => call.text.includes('已全部发送完毕'))).toBe(true);
    expect(handlers.onMessage).not.toHaveBeenCalled();
    expect(mock.sendTextCalls.every((call) => call.toUserId === 'owner')).toBe(true);
  });

  it('replies locally when /more has no queued chunks', async () => {
    const { adapter, mock, handlers } = await createTestAdapter();
    await deliverInbound(adapter, inboundMessage('owner', '/more'));
    expect(mock.sendTextCalls).toHaveLength(1);
    expect(mock.sendTextCalls[0].text).toContain('当前没有待续发的长回复内容');
    expect(handlers.onMessage).not.toHaveBeenCalled();
  });
});

describe('WeixinChannelAdapter interactions', () => {
  it('renders approval text and maps numeric / y / n replies to CardActionEvent', async () => {
    const { adapter, mock, handlers } = await createTestAdapter();
    const options = [
      { optionId: 'allow_once', name: '允许一次', kind: 'allow_once' },
      { optionId: 'allow_always', name: '总是允许', kind: 'allow_always' },
      { optionId: 'reject_once', name: '拒绝', kind: 'reject_once' },
    ];
    const baseReq = (requestId: string): ApprovalPrompt => ({
      requestId,
      botId: 'bot-1',
      toolTitle: '执行命令',
      inputSummary: 'ls -la',
      options,
    });

    const req1 = baseReq('perm_1');
    await adapter.sendApprovalCard(TARGET, req1);
    expect(mock.sendTextCalls[0].text).toContain('⚠️ 需要工具执行审批');
    expect(mock.sendTextCalls[0].text).toContain('操作：执行命令');
    expect(mock.sendTextCalls[0].text).toContain('1. 允许一次');
    expect(mock.sendTextCalls[0].text).toContain('3. 拒绝');

    await deliverInbound(adapter, inboundMessage('owner', '1'));
    expect(handlers.onMessage).not.toHaveBeenCalled();
    expect(handlers.onCardAction).toHaveBeenCalledTimes(1);
    expect(handlers.onCardAction.mock.calls[0][0]).toMatchObject({
      channelId: 'weixin-1',
      chatId: 'owner',
      operatorId: 'owner',
      value: { kind: 'approval', requestId: 'perm_1', optionId: 'allow_once' },
    });

    await adapter.sendApprovalCard(TARGET, baseReq('perm_y'));
    await deliverInbound(adapter, inboundMessage('owner', 'y'));
    expect(handlers.onCardAction.mock.calls[1][0].value).toMatchObject({
      requestId: 'perm_y',
      optionId: 'allow_once',
    });

    await adapter.sendApprovalCard(TARGET, baseReq('perm_n'));
    await deliverInbound(adapter, inboundMessage('owner', 'n'));
    expect(handlers.onCardAction.mock.calls[2][0].value).toMatchObject({
      requestId: 'perm_n',
      optionId: 'reject_once',
    });
  });

  it('keeps unmatched approval pending, hints user, and lets /stop pass through', async () => {
    const { adapter, mock, handlers } = await createTestAdapter();
    const req: ApprovalPrompt = {
      requestId: 'perm_hint',
      botId: 'bot-1',
      toolTitle: '写文件',
      inputSummary: 'write file',
      options: [{ optionId: 'allow_once', name: '允许', kind: 'allow_once' }],
    };
    const ref = await adapter.sendApprovalCard(TARGET, req);
    const sendCountAfterCard = mock.sendTextCalls.length;
    await deliverInbound(adapter, inboundMessage('owner', '随便说点什么'));
    expect(handlers.onMessage).not.toHaveBeenCalled();
    expect(handlers.onCardAction).not.toHaveBeenCalled();
    expect(mock.sendTextCalls.length).toBe(sendCountAfterCard + 1);
    expect(mock.sendTextCalls.at(-1)?.text).toContain('当前有待处理的工具审批');

    // Slash commands bypass interaction interception and go to TurnCoordinator.
    await deliverInbound(adapter, inboundMessage('owner', '/stop'));
    expect(handlers.onMessage).toHaveBeenCalledTimes(1);
    expect(handlers.onMessage.mock.calls[0][0].text).toBe('/stop');

    // TurnCoordinator finally clears the pending state silently (no extra Weixin message).
    const beforeClear = mock.sendTextCalls.length;
    await adapter.updateApprovalCard(ref, req, { outcome: 'cancelled' });
    expect(mock.sendTextCalls.length).toBe(beforeClear);
    await deliverInbound(adapter, inboundMessage('owner', '1'));
    expect(handlers.onCardAction).not.toHaveBeenCalled();
    expect(handlers.onMessage).toHaveBeenCalledTimes(2);
  });

  it('maps question replies (option index, free text, cancel) and clears silently on update', async () => {
    const { adapter, mock, handlers } = await createTestAdapter();
    const withOptions: QuestionPrompt = {
      requestId: 'q_1',
      botId: 'bot-1',
      title: '选择方案',
      prompt: '请选择一个部署方案',
      options: [
        { id: 'opt-a', label: '方案 A', description: '描述 A' },
        { id: 'opt-b', label: '方案 B' },
      ],
    };
    await adapter.sendQuestionCard(TARGET, withOptions);
    expect(mock.sendTextCalls[0].text).toContain('❓ 选择方案');
    expect(mock.sendTextCalls[0].text).toContain('1. 方案 A — 描述 A');
    await deliverInbound(adapter, inboundMessage('owner', '2'));
    expect(handlers.onCardAction).toHaveBeenCalledTimes(1);
    expect(handlers.onCardAction.mock.calls[0][0]).toMatchObject({
      value: { kind: 'question', requestId: 'q_1', optionId: 'opt-b' },
      selectedOption: 'opt-b',
    });

    const freeQuestion: QuestionPrompt = {
      requestId: 'q_2',
      botId: 'bot-1',
      title: '补充说明',
      prompt: '请输入部署目录',
      options: [],
    };
    await adapter.sendQuestionCard(TARGET, freeQuestion);
    await deliverInbound(adapter, inboundMessage('owner', 'opt/app'));
    expect(handlers.onCardAction.mock.calls[1][0]).toMatchObject({
      actionId: 'question_text',
      selectedOption: 'opt/app',
      value: { kind: 'question', requestId: 'q_2', text: 'opt/app' },
    });

    const cancelQuestion: QuestionPrompt = {
      requestId: 'q_3',
      botId: 'bot-1',
      title: '确认删除',
      prompt: '是否继续？',
      options: [{ id: 'yes', label: '继续' }],
    };
    const cancelRef = await adapter.sendQuestionCard(TARGET, cancelQuestion);
    await deliverInbound(adapter, inboundMessage('owner', '0'));
    expect(handlers.onCardAction.mock.calls[2][0]).toMatchObject({
      actionId: 'question_cancel',
      value: { kind: 'question', requestId: 'q_3' },
    });
    expect(handlers.onCardAction.mock.calls[2][0].selectedOption).toBeUndefined();

    const beforeUpdate = mock.sendTextCalls.length;
    await adapter.updateQuestionCard(cancelRef, cancelQuestion, { action: 'cancel' });
    expect(mock.sendTextCalls.length).toBe(beforeUpdate);
    expect(handlers.onMessage).not.toHaveBeenCalled();
  });
});

describe('WeixinStreamHandle and access policy', () => {
  it('stream.abort only stops typing and never sends text', async () => {
    const { adapter, mock } = await createTestAdapter();
    const stream = await adapter.openStream(TARGET);
    expect(mock.sendTypingCalls.some((call) => call.status === 1)).toBe(true);
    const sendTextBefore = mock.sendTextCalls.length;
    await stream.abort('执行失败但不应重发');
    expect(mock.sendTextCalls.length).toBe(sendTextBefore);
    expect(mock.sendTypingCalls.at(-1)?.status).toBe(2);
  });

  it('finish stops typing, appends proposal reminder and sends chunked reply', async () => {
    const { adapter, mock } = await createTestAdapter();
    await adapter.sendEvolutionProposalCard(TARGET, {
      id: 'prop-1',
      botId: 'bot-1',
      targetType: 'skill_create',
      targetName: 'demo',
      rationale: 'r',
      diffText: 'd',
      fullContent: 'c',
    });
    expect(mock.sendTextCalls).toHaveLength(0);

    const stream = await adapter.openStream(TARGET);
    const res = await stream.finish('普通回复');
    expect(res.providerMessageIds).toHaveLength(1);
    expect(mock.sendTextCalls[0].text).toContain('普通回复');
    expect(mock.sendTextCalls[0].text).toContain('🧬 有 1 条待审自进化提案，发送 /evo list 查看');
    expect(mock.sendTypingCalls.at(-1)?.status).toBe(2);
    expect(typeof adapter.sendUsageCard).toBe('function');
    expect(adapter.addReaction).toBeUndefined();
    expect(adapter.removeReaction).toBeUndefined();
  });

  it('allows ownerUserId as privileged bypass and silently blocks strangers', async () => {
    const binding = WeixinChannelBindingSchema.parse({
      id: 'weixin-1',
      type: 'weixin',
      accountId: 'bot@im.bot',
      ownerUserId: 'owner',
      botToken: 'token',
      access: {
        dmPolicy: 'allowlist',
        allowedUsers: ['friend'],
        groupPolicy: 'disabled',
        allowedGroups: [],
      },
    });
    const baseMessage: InboundMessage = {
      eventId: 'e1',
      messageId: 'm1',
      channelId: 'weixin-1',
      channelType: 'weixin',
      chatId: 'owner',
      chatType: 'p2p',
      senderId: 'owner',
      text: 'hello',
      mentionsBot: true,
      attachments: [],
      receivedAt: Date.now(),
      target: TARGET,
    };
    expect(evaluateChannelAccess(binding, baseMessage)).toEqual({ allowed: true });
    expect(evaluateChannelAccess(binding, { ...baseMessage, senderId: 'friend' })).toEqual({
      allowed: true,
    });
    const stranger = evaluateChannelAccess(binding, { ...baseMessage, senderId: 'stranger' });
    expect(stranger.allowed).toBe(false);
    expect(stranger.reason).toContain('not in allowedUsers');
    expect(
      evaluateChannelAccess(binding, { ...baseMessage, chatType: 'group', senderId: 'friend' })
        .allowed,
    ).toBe(false);

    const { adapter, mock, handlers } = await createTestAdapter({
      access: { dmPolicy: 'allowlist', allowedUsers: [] },
      ownerUserId: 'owner',
    });
    await deliverInbound(adapter, inboundMessage('stranger', 'hello'));
    expect(handlers.onMessage).not.toHaveBeenCalled();
    expect(mock.sendTextCalls).toHaveLength(0);
  });
});
