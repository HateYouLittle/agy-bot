import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BotRegistry } from '../../src/bots/bot-registry.js';
import { HindsightConfigSchema } from '../../src/config/schema.js';
import { initHomeStorage } from '../../src/config/store.js';
import {
  formatHindsightRecallBlock,
  recallHindsight,
  retainHindsightTurn,
} from '../../src/memory/hindsight-client.js';
import { composeSystemPromptAppend } from '../../src/runtime/prompt-composer.js';
import { buildInboundPromptBlocks } from '../../src/semantic/turn-coordinator.js';
import type { InboundMessage } from '../../src/semantic/types.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Hindsight Semantic Memory Integration', () => {
  it('recalls and formats bounded deduplicated graph context', async () => {
    const requests: Array<{ url: string; body: Record<string, unknown>; auth: string | null }> = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      requests.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
        auth: headers.get('authorization'),
      });
      return new Response(
        JSON.stringify({
          results: [
            { id: '1', text: 'User works at Pingxiang hospital 08:00-17:30.', type: 'world' },
            { id: '2', text: 'User works at Pingxiang hospital 08:00-17:30.', type: 'world' },
            { id: '3', text: 'Prefers Simplified Chinese and Feishu proactive alerts.', type: 'experience' },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    const cfg = HindsightConfigSchema.parse({
      enabled: true,
      baseUrl: 'http://127.0.0.1:9177/',
      bankId: 'hermes',
      apiKey: 'hs-secret-token',
      autoRecall: true,
      recallBudget: 'low',
      recallMaxTokens: 512,
      recallMaxChars: 500,
    });

    // Slash commands and very short text skip recall
    expect(await recallHindsight(cfg, '/status', { fetchImpl: mockFetch })).toEqual([]);
    expect(await recallHindsight(cfg, 'hi', { fetchImpl: mockFetch })).toEqual([]);
    expect(requests).toHaveLength(0);

    const items = await recallHindsight(cfg, '什么时候下班？', { fetchImpl: mockFetch });
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe('http://127.0.0.1:9177/v1/default/banks/hermes/memories/recall');
    expect(requests[0].auth).toBe('Bearer hs-secret-token');
    expect(requests[0].body.budget).toBe('low');
    expect(items).toHaveLength(3);

    const block = formatHindsightRecallBlock(items, 500);
    expect(block).toContain('[Hindsight 语义图谱召回]');
    expect(block).toContain('Pingxiang hospital');
    expect(block).toContain('Simplified Chinese');
    // Deduplicated identical text
    expect(block.split('Pingxiang hospital').length - 1).toBe(1);
  });

  it('retains substantive turns asynchronously and skips slash or trivial turns', async () => {
    const retainedBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      retainedBodies.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }) as typeof fetch;

    const cfg = HindsightConfigSchema.parse({
      enabled: true,
      baseUrl: 'http://127.0.0.1:9177',
      bankId: 'bestie',
      autoRetain: true,
      retainMinChars: 30,
    });

    const skippedSlash = await retainHindsightTurn(
      cfg,
      {
        botId: 'bestie',
        sessionId: 's1',
        chatKey: 'wx:p2p:u1',
        userText: '/help',
        assistantText: 'Here is the help menu with many commands.',
      },
      { fetchImpl: mockFetch },
    );
    expect(skippedSlash.retained).toBe(false);

    const skippedShort = await retainHindsightTurn(
      cfg,
      {
        botId: 'bestie',
        sessionId: 's1',
        chatKey: 'wx:p2p:u1',
        userText: '好',
        assistantText: '收到',
      },
      { fetchImpl: mockFetch },
    );
    expect(skippedShort.retained).toBe(false);
    expect(retainedBodies).toHaveLength(0);

    const ok = await retainHindsightTurn(
      cfg,
      {
        botId: 'bestie',
        sessionId: 's1',
        chatKey: 'wx:p2p:u1',
        userText: '记住我下周三想去买一本新出的历史书',
        assistantText: '好的，已经记下你下周三想买新历史书的计划啦！',
      },
      { fetchImpl: mockFetch },
    );
    expect(ok.retained).toBe(true);
    expect(retainedBodies).toHaveLength(1);
    expect(retainedBodies[0].url).toBe('http://127.0.0.1:9177/v1/default/banks/bestie/memories');
    expect(retainedBodies[0].body.async).toBe(true);
    const items = retainedBodies[0].body.items as Array<{ content: string; document_id: string }>;
    expect(items[0].content).toContain('下周三想去买一本新出的历史书');
    expect(items[0].document_id).toBe('agy-bestie-s1');
  });

  it('injects recalled context into inbound prompt blocks and system prompt protocol', () => {
    const home = mkdtempSync(join(tmpdir(), 'agy-hindsight-prompt-'));
    tempDirs.push(home);
    initHomeStorage(home);
    const registry = new BotRegistry(home);
    registry.createBot({ id: 'hs-bot', name: 'HS Bot' });

    const before = composeSystemPromptAppend('hs-bot', { customHome: home });
    expect(before).not.toContain('Hindsight Semantic Graph Memory');

    registry.updateBot('hs-bot', (b) => ({
      ...b,
      hindsight: {
        ...b.hindsight,
        enabled: true,
        bankId: 'hermes',
      },
    }));

    const after = composeSystemPromptAppend('hs-bot', { customHome: home });
    expect(after).toContain('Hindsight Semantic Graph Memory');
    expect(after).toContain('bank `hermes`');

    const msg: InboundMessage = {
      eventId: 'e1',
      messageId: 'm1',
      channelId: 'fs-1',
      channelType: 'feishu',
      chatId: 'oc_1',
      chatType: 'p2p',
      senderId: 'ou_1',
      text: '提醒我下班后去取快递',
      mentionsBot: true,
      isReplyToBot: false,
      attachments: [],
      receivedAt: Date.now(),
      target: {
        channelId: 'fs-1',
        channelType: 'feishu',
        chatId: 'oc_1',
        chatType: 'p2p',
        chatKey: 'fs-1:p2p:oc_1',
      },
    };
    const blocks = buildInboundPromptBlocks(
      msg,
      null,
      '[Hindsight 语义图谱召回]\n- (world) 下班时间 17:30',
    );
    expect(blocks[0].type).toBe('text');
    expect((blocks[0] as { text: string }).text).toContain('[Hindsight 语义图谱召回]');
    expect((blocks[0] as { text: string }).text).toContain('提醒我下班后去取快递');
  });
});
