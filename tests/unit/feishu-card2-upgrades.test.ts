import type * as lark from '@larksuiteoapi/node-sdk';
import { describe, expect, it, vi } from 'vitest';
import { FeishuChannelAdapter } from '../../src/channels/feishu/feishu-adapter.js';
import {
  FeishuStreamSession,
  FOOTER_ELEMENT_ID,
  formatRuntimeFooter,
  isTransientCardKitError,
  MAX_STREAM_BYTES,
  splitStreamContent,
  STOP_BAR_ELEMENT_ID,
  streamPreview,
  streamTextPrefix,
} from '../../src/channels/feishu/feishu-stream-card.js';
import type { FeishuChannelBinding } from '../../src/config/schema.js';
import {
  evaluateChannelAccess,
  evaluateInboundPreflightAccess,
} from '../../src/semantic/router.js';
import type { InboundMessage } from '../../src/semantic/types.js';

describe('Feishu Card 2.0 Upgrades (ported from hermes-feishu-card2 v0.2.2)', () => {
  it('enforces UTF-8 byte budget for CJK text and preserves emoji surrogate pairs', () => {
    const cjk = '中文测试内容'.repeat(3000); // 18,000 chars = 54,000 UTF-8 bytes
    const chunks = splitStreamContent(cjk);
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    for (const chunk of chunks) {
      expect(Buffer.byteLength(chunk, 'utf8')).toBeLessThanOrEqual(MAX_STREAM_BYTES);
    }
    expect(chunks.join('')).toBe(cjk);

    const preview = streamPreview(cjk);
    expect(Buffer.byteLength(preview, 'utf8')).toBeLessThanOrEqual(MAX_STREAM_BYTES);
    expect(preview).toContain('分段发送完整回答');

    // Emoji takes 4 UTF-8 bytes (2 UTF-16 code units); slicing at 6 bytes should keep 1 emoji intact
    const emojiStr = '😀😃😄';
    const sliced = streamTextPrefix(emojiStr, 6);
    expect(sliced).toBe('😀');
    expect(Buffer.byteLength(sliced, 'utf8')).toBeLessThanOrEqual(6);
  });

  it('formats runtime footer stats cleanly and sanitizes <digit', () => {
    expect(
      formatRuntimeFooter({
        durationMs: 12_400,
        toolCallCount: 4,
        model: 'gemini-4-neon',
      }),
    ).toBe('⏱ 12.4s · 🔧 4 次工具 · 🤖 gemini-4-neon');

    expect(
      formatRuntimeFooter({
        durationMs: 75_000,
        toolCallCount: 0,
        model: 'model<2',
      }),
    ).toBe('⏱ 1m 15s · 🤖 model≤2');

    expect(formatRuntimeFooter({})).toBeNull();
  });

  it('embeds Stop button on active cards, deletes it on finish, appends footer stats, and retries transient 5xx', async () => {
    expect(isTransientCardKitError({ response: { status: 503 }, message: 'Service Unavailable' })).toBe(true);
    expect(isTransientCardKitError({ code: 99991400, msg: 'rate limit' })).toBe(true);
    expect(isTransientCardKitError({ code: 300309, msg: 'invalid schema' })).toBe(false);

    let createdCardJson: Record<string, unknown> | null = null;
    let deletedElementId: string | null = null;
    let insertedFooterElements: Array<Record<string, unknown>> = [];
    let contentAttempts = 0;
    const sentTexts: Array<{ text: string; replyInThread?: boolean }> = [];

    const mockClient = {
      cardkit: {
        v1: {
          card: {
            create: async (req: { data: { data: string } }) => {
              createdCardJson = JSON.parse(req.data.data) as Record<string, unknown>;
              return { code: 0, data: { card_id: 'card_up_1' } };
            },
            settings: async () => ({ code: 0 }),
          },
          cardElement: {
            content: async () => {
              contentAttempts += 1;
              if (contentAttempts === 1) {
                return { code: 99991400, msg: 'rate limit exceeded' };
              }
              return { code: 0 };
            },
            delete: async (req: { path: { element_id: string } }) => {
              deletedElementId = req.path.element_id;
              return { code: 0 };
            },
            create: async (req: { data: { elements: string } }) => {
              insertedFooterElements = JSON.parse(req.data.elements) as Array<Record<string, unknown>>;
              return { code: 0 };
            },
          },
        },
      },
      im: {
        v1: {
          message: {
            create: async (req: { data: { msg_type: string; content: string } }) => {
              if (req.data.msg_type === 'text') {
                sentTexts.push({ text: (JSON.parse(req.data.content) as { text: string }).text });
              }
              return { code: 0, data: { message_id: 'msg_up_1' } };
            },
            reply: async (req: { data: { msg_type: string; content: string; reply_in_thread?: boolean } }) => {
              if (req.data.msg_type === 'text') {
                sentTexts.push({
                  text: (JSON.parse(req.data.content) as { text: string }).text,
                  replyInThread: req.data.reply_in_thread,
                });
              }
              return { code: 0, data: { message_id: 'msg_up_1' } };
            },
          },
        },
      },
    } as unknown as lark.Client;

    const stream = await FeishuStreamSession.create({
      client: mockClient,
      minUpdateIntervalMs: 0,
      transientRetryBaseDelayMs: 0,
      showStopButton: true,
      showFooterStats: true,
      completionNotify: true,
      completionNotifyMinSeconds: 30,
      target: {
        channelId: 'fs-1',
        channelType: 'feishu',
        chatId: 'oc_1',
        chatType: 'p2p',
        replyToMessageId: 'om_origin',
        replyInThread: true,
        chatKey: 'fs-1:p2p:oc_1',
      },
    });

    // Verify Stop button bar is embedded in the initial card JSON
    const body = (createdCardJson as { body?: { elements?: Array<{ element_id?: string }> } } | null)?.body;
    expect(body?.elements?.some((el) => el.element_id === STOP_BAR_ELEMENT_ID)).toBe(true);

    // Content update should recover after transient 99991400 rate-limit error
    await stream.setContent('Hello upgraded Feishu card!');
    expect(contentAttempts).toBe(2);

    await stream.finish('Hello upgraded Feishu card!', {
      durationMs: 42_500,
      toolCallCount: 3,
      model: 'gemini-4-neon',
    });

    // Stop button deleted, footer stats appended, completion push sent in thread
    expect(deletedElementId).toBe(STOP_BAR_ELEMENT_ID);
    expect(insertedFooterElements).toHaveLength(1);
    expect(insertedFooterElements[0].element_id).toBe(FOOTER_ELEMENT_ID);
    expect(String(insertedFooterElements[0].content)).toContain('42.5s');
    expect(String(insertedFooterElements[0].content)).toContain('3 次工具');
    expect(sentTexts).toHaveLength(1);
    expect(sentTexts[0].text).toContain('回复已完成');
    expect(sentTexts[0].replyInThread).toBe(true);
  });

  it('respects per-group mentionFreeGroups exemption in preflight and channel access', () => {
    const binding: FeishuChannelBinding = {
      id: 'fs-1',
      type: 'feishu',
      enabled: true,
      appId: 'cli_test',
      appSecret: 'secret',
      domain: 'feishu',
      access: {
        dmPolicy: 'open',
        allowedUsers: [],
        groupPolicy: 'mention',
        allowedGroups: [],
        mentionFreeGroups: ['oc_free_group'],
      },
      ux: {
        enableLiveCot: true,
        enableSlashPanelSync: false,
        showToolDetails: true,
      },
    };

    // Normal group without @mention is denied
    expect(
      evaluateInboundPreflightAccess(binding, {
        chatType: 'group',
        chatId: 'oc_other_group',
        senderId: 'ou_1',
        mentionsBot: false,
      }).allowed,
    ).toBe(false);

    // Exempt group without @mention is allowed
    expect(
      evaluateInboundPreflightAccess(binding, {
        chatType: 'group',
        chatId: 'oc_free_group',
        senderId: 'ou_1',
        mentionsBot: false,
      }).allowed,
    ).toBe(true);

    const msg: InboundMessage = {
      eventId: 'e1',
      messageId: 'm1',
      channelId: 'fs-1',
      channelType: 'feishu',
      chatId: 'oc_free_group',
      chatType: 'group',
      senderId: 'ou_1',
      text: 'hello without mention',
      mentionsBot: false,
      isReplyToBot: false,
      attachments: [],
      receivedAt: Date.now(),
      target: {
        channelId: 'fs-1',
        channelType: 'feishu',
        chatId: 'oc_free_group',
        chatType: 'group',
        chatKey: 'fs-1:group:oc_free_group',
      },
    };
    expect(evaluateChannelAccess(binding, msg).allowed).toBe(true);

    // groupPolicy: disabled still overrides mentionFreeGroups
    const disabledBinding: FeishuChannelBinding = {
      ...binding,
      access: { ...binding.access, groupPolicy: 'disabled' },
    };
    expect(evaluateChannelAccess(disabledBinding, msg).allowed).toBe(false);
  });

  it('tracks reaction_id in FeishuChannelAdapter so removeReaction deletes THINKING cleanly', async () => {
    const createMock = vi.fn(async () => ({ code: 0, data: { reaction_id: 'rxn_12345' } }));
    const deleteMock = vi.fn(async () => ({ code: 0 }));

    const adapter = new FeishuChannelAdapter('bot-1', {
      id: 'fs-1',
      type: 'feishu',
      enabled: true,
      appId: 'cli_test',
      appSecret: 'secret',
      domain: 'feishu',
      access: { dmPolicy: 'open', allowedUsers: [], groupPolicy: 'mention', allowedGroups: [] },
      ux: { enableLiveCot: false, enableSlashPanelSync: false, showToolDetails: false },
    });

    // Inject mock SDK client on internal transport for unit testing
    (adapter as unknown as { transport: { client: unknown } }).transport = {
      client: {
        im: {
          v1: {
            messageReaction: {
              create: createMock,
              delete: deleteMock,
            },
          },
        },
      },
    };

    await adapter.addReaction('om_msg_1', 'THINKING');
    expect(createMock).toHaveBeenCalledTimes(1);

    await adapter.removeReaction('om_msg_1', 'THINKING');
    expect(deleteMock).toHaveBeenCalledWith({
      path: { message_id: 'om_msg_1', reaction_id: 'rxn_12345' },
    });

    // Second remove is a safe no-op
    await adapter.removeReaction('om_msg_1', 'THINKING');
    expect(deleteMock).toHaveBeenCalledTimes(1);
  });
});
