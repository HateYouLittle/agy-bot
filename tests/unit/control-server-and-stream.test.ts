import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as lark from '@larksuiteoapi/node-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { ControlPlaneServer } from '../../src/api/control-server.js';
import {
  FeishuStreamSession,
  isStreamingModeClosedError,
} from '../../src/channels/feishu/feishu-stream-card.js';
import { initHomeStorage, saveGlobalConfig } from '../../src/config/store.js';
import { EvolutionEngine } from '../../src/evolution/evolution-engine.js';
import { ChannelManager } from '../../src/semantic/channel-adapter.js';
import { SessionStore } from '../../src/semantic/session-store.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('ControlPlaneServer & FeishuStreamSession', () => {
  it('enforces Bearer auth and supports bot CRUD via HTTP API', async () => {
    const home = mkdtempSync(join(tmpdir(), 'agy-bot-api-'));
    tempDirs.push(home);
    const cfg = initHomeStorage(home);
    saveGlobalConfig(
      {
        ...cfg,
        controlPlane: { ...cfg.controlPlane, port: 0 },
      },
      home,
    );

    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const evolutionEngine = new EvolutionEngine({ customHome: home, sessionStore, channelManager });
    const server = new ControlPlaneServer({
      customHome: home,
      sessionStore,
      channelManager,
      evolutionEngine,
    });

    await server.start();
    try {
      const health = await fetch(`${server.baseUrl}/api/v1/health`);
      expect(health.status).toBe(200);

      const unauth = await fetch(`${server.baseUrl}/api/v1/bots`);
      expect(unauth.status).toBe(401);

      const headers = {
        authorization: `Bearer ${cfg.controlPlane.token}`,
        'content-type': 'application/json',
      };
      const createResp = await fetch(`${server.baseUrl}/api/v1/bots`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ id: 'api-bot', name: 'API Bot' }),
      });
      expect(createResp.status).toBe(201);

      const listResp = await fetch(`${server.baseUrl}/api/v1/bots`, { headers });
      const listed = (await listResp.json()) as { bots: Array<{ id: string }> };
      expect(listed.bots.map((b) => b.id)).toEqual(['api-bot']);
    } finally {
      await server.stop();
      evolutionEngine.stop();
      sessionStore.closeAll();
    }
  });

  it('rotates stream card on interaction and deduplicates frozen prefix', async () => {
    let cardSeq = 0;
    let msgSeq = 0;
    const ops: Array<{ op: string; cardId?: string; content?: string; seq?: number }> = [];

    const mockClient = {
      cardkit: {
        v1: {
          card: {
            create: async () => {
              const cardId = `card_${++cardSeq}`;
              ops.push({ op: 'create', cardId });
              return { code: 0, data: { card_id: cardId } };
            },
            settings: async (req: { path: { card_id: string }; data: { sequence: number } }) => {
              ops.push({ op: 'finish', cardId: req.path.card_id, seq: req.data.sequence });
              return { code: 0 };
            },
          },
          cardElement: {
            content: async (req: {
              path: { card_id: string };
              data: { content: string; sequence: number };
            }) => {
              ops.push({
                op: 'update',
                cardId: req.path.card_id,
                content: req.data.content,
                seq: req.data.sequence,
              });
              return { code: 0 };
            },
          },
        },
      },
      im: {
        v1: {
          message: {
            create: async () => ({ code: 0, data: { message_id: `msg_${++msgSeq}` } }),
            reply: async () => ({ code: 0, data: { message_id: `msg_${++msgSeq}` } }),
          },
        },
      },
    } as unknown as lark.Client;

    const stream = await FeishuStreamSession.create({
      client: mockClient,
      minUpdateIntervalMs: 0,
      target: {
        channelId: 'fs-1',
        channelType: 'feishu',
        chatId: 'oc_1',
        chatType: 'p2p',
        chatKey: 'fs-1:p2p:oc_1',
      },
    });

    await stream.setContent('Step 1 done.');
    await stream.rotate();
    // Writes while awaiting presentation are held
    await stream.setContent('Step 1 done. Still thinking...');
    stream.interactionPresented();
    // New card created below interaction card, frozen prefix stripped
    await stream.setContent('Step 1 done. Final answer!');
    const res = await stream.finish('Step 1 done. Final answer!');

    expect(res.providerMessageIds).toEqual(['msg_1', 'msg_2']);
    const rotatedUpdate = ops.find((o) => o.op === 'update' && o.cardId === 'card_1' && o.content?.includes('⤵️'));
    expect(rotatedUpdate).toBeTruthy();
    const card2Updates = ops.filter((o) => o.op === 'update' && o.cardId === 'card_2');
    expect(card2Updates.some((u) => u.content === ' Final answer!' || u.content === 'Final answer!')).toBe(true);
    expect(card2Updates.every((u) => !u.content?.includes('Step 1 done.'))).toBe(true);
  });

  it('recovers in-place via cardElement.patch on 300309 streaming-closed without splitting cards', async () => {
    expect(isStreamingModeClosedError({ code: 200850, msg: 'timeout' })).toBe(true);
    expect(isStreamingModeClosedError({ code: 300309, msg: 'streaming mode is closed' })).toBe(true);
    expect(
      isStreamingModeClosedError({
        response: { data: { code: 300309, msg: 'Card streaming mode is closed' } },
      }),
    ).toBe(true);
    expect(isStreamingModeClosedError({ code: 300309, msg: 'invalid card schema' })).toBe(false);

    const ops: Array<{ op: string; content?: string; settings?: Record<string, unknown>; seq?: number }> = [];
    let contentCalls = 0;

    const mockClient = {
      cardkit: {
        v1: {
          card: {
            create: async () => {
              ops.push({ op: 'create' });
              return { code: 0, data: { card_id: 'card_long_1' } };
            },
            settings: async (req: { data: { settings: string; sequence: number } }) => {
              const parsed = JSON.parse(req.data.settings) as Record<string, unknown>;
              ops.push({ op: 'settings', settings: parsed, seq: req.data.sequence });
              const cfg = (parsed.config ?? {}) as Record<string, unknown>;
              if (cfg.streaming_mode === true) {
                return { code: 300309, msg: 'streaming mode is closed' };
              }
              return { code: 0 };
            },
          },
          cardElement: {
            content: async (req: { data: { content: string; sequence: number } }) => {
              contentCalls += 1;
              ops.push({ op: 'content', content: req.data.content, seq: req.data.sequence });
              if (contentCalls === 1) {
                return { code: 0 };
              }
              return { code: 300309, msg: 'streaming mode is closed' };
            },
            patch: async (req: { data: { partial_element: string; sequence: number } }) => {
              const parsed = JSON.parse(req.data.partial_element) as { content?: string };
              ops.push({ op: 'patch', content: parsed.content, seq: req.data.sequence });
              return { code: 0 };
            },
          },
        },
      },
      im: {
        v1: {
          message: {
            create: async () => ({ code: 0, data: { message_id: 'msg_long_1' } }),
            reply: async () => ({ code: 0, data: { message_id: 'msg_long_1' } }),
          },
        },
      },
    } as unknown as lark.Client;

    const stream = await FeishuStreamSession.create({
      client: mockClient,
      minUpdateIntervalMs: 0,
      target: {
        channelId: 'fs-1',
        channelType: 'feishu',
        chatId: 'oc_1',
        chatType: 'p2p',
        chatKey: 'fs-1:p2p:oc_1',
      },
    });

    await stream.setContent('Phase 1');
    // Server closes streaming mode after 10 min -> triggers reopen attempt -> fallback to PATCH
    await stream.setContent('Phase 2 after 10m');
    // Subsequent updates go straight to PATCH without calling content() again
    await stream.setContent('Phase 3');
    const res = await stream.finish('Final long answer');

    expect(res.providerMessageIds).toEqual(['msg_long_1']);
    expect(contentCalls).toBe(2);
    const patches = ops.filter((o) => o.op === 'patch').map((o) => o.content);
    expect(patches).toEqual(['Phase 2 after 10m', 'Phase 3', 'Final long answer']);
    // Final settings call should omit streaming_mode: false because server already closed it
    const lastSettings = ops.filter((o) => o.op === 'settings').at(-1)?.settings as
      | { config?: Record<string, unknown> }
      | undefined;
    expect(lastSettings?.config?.streaming_mode).toBeUndefined();
    expect(lastSettings?.config?.summary).toEqual({ content: 'Final long answer' });
  });

  it('reopens streaming mode when allowed and retries sequence conflicts (300317)', async () => {
    const seqs: number[] = [];
    let attempt = 0;

    const mockClient = {
      cardkit: {
        v1: {
          card: {
            create: async () => ({ code: 0, data: { card_id: 'card_seq_1' } }),
            settings: async () => ({ code: 0 }),
          },
          cardElement: {
            content: async (req: { data: { content: string; sequence: number } }) => {
              seqs.push(req.data.sequence);
              attempt += 1;
              if (attempt === 1) {
                return { code: 300317, msg: 'sequence conflict' };
              }
              if (attempt === 2) {
                return { code: 200850, msg: 'stream timeout closed' };
              }
              return { code: 0 };
            },
            patch: async () => {
              throw new Error('patch should not be needed when reopen succeeds');
            },
          },
        },
      },
      im: {
        v1: {
          message: {
            create: async () => ({ code: 0, data: { message_id: 'msg_seq_1' } }),
            reply: async () => ({ code: 0, data: { message_id: 'msg_seq_1' } }),
          },
        },
      },
    } as unknown as lark.Client;

    const stream = await FeishuStreamSession.create({
      client: mockClient,
      minUpdateIntervalMs: 0,
      target: {
        channelId: 'fs-1',
        channelType: 'feishu',
        chatId: 'oc_1',
        chatType: 'p2p',
        chatKey: 'fs-1:p2p:oc_1',
      },
    });

    await stream.setContent('Recovered after conflict & reopen');
    const res = await stream.finish('Recovered after conflict & reopen');
    expect(res.providerMessageIds).toEqual(['msg_seq_1']);
    expect(seqs.length).toBe(3);
    expect(seqs[1]).toBeGreaterThan(seqs[0]);
    expect(seqs[2]).toBeGreaterThan(seqs[1]);
  });
});
