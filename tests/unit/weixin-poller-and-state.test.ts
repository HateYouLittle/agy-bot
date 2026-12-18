import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WeixinApiError } from '../../src/channels/weixin/weixin-api.js';
import {
  orderWeixinMessages,
  WeixinPoller,
  type WeixinPollerOptions,
} from '../../src/channels/weixin/weixin-poller.js';
import { WeixinChannelStateStore } from '../../src/channels/weixin/weixin-state.js';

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

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('waitUntil timed out');
}

describe('WeixinChannelStateStore', () => {
  it('persists atomically with 0600, dedupes seen LRU, guards context tokens and keeps outbound snapshots', async () => {
    const dir = makeTempDir('agy-wx-state-');
    const file = join(dir, 'state.json');
    const store = new WeixinChannelStateStore(file);
    await store.load();
    await store.bindToken('token-1');
    expect(statSync(file).mode & 0o777).toBe(0o600);

    for (let i = 0; i < 1005; i += 1) {
      await store.markSeenMessage(`m-${i}`);
    }
    expect(store.hasSeenMessage('m-0')).toBe(false);
    expect(store.hasSeenMessage('m-4')).toBe(false);
    expect(store.hasSeenMessage('m-5')).toBe(true);
    expect(store.hasSeenMessage('m-1004')).toBe(true);
    expect(store.snapshot().seenMessageIds).toHaveLength(1_000);

    await store.recordContextToken('user-a', 'ctx-1', 5, 1_000);
    await store.recordContextToken('user-a', 'ctx-stale', 3, 2_000);
    expect(store.getContextToken('user-a')).toBe('ctx-1');
    await store.recordContextToken('user-a', 'ctx-2', 5, 3_000);
    expect(store.getContextToken('user-a')).toBe('ctx-2');

    for (let i = 0; i < 1005; i += 1) {
      await store.recordContextToken(`u-${i}`, `t-${i}`, i, 10_000 + i);
    }
    const entries = store.snapshot().contextTokens;
    expect(Object.keys(entries)).toHaveLength(1_000);
    expect(entries['u-0']).toBeUndefined();
    expect(entries['u-1004']).toBeDefined();
    expect(store.getContextToken('user-a')).toBeUndefined();

    await store.recordOutbound('out-1', 'first outbound', 10_000);
    expect(store.lookupOutboundForQuote({ messageId: 'out-1' })).toBe('first outbound');
    expect(store.lookupOutboundForQuote({ createTimeMs: 12_900 })).toBe('first outbound');
    expect(store.lookupOutboundForQuote({ createTimeMs: 13_500 })).toBeNull();

    for (let i = 0; i < 105; i += 1) {
      await store.recordOutbound(`snap-${i}`, `text-${i}`, 20_000 + i);
    }
    expect(store.snapshot().recentOutbound).toHaveLength(100);
    expect(store.lookupOutboundForQuote({ messageId: 'snap-0' })).toBeNull();
    expect(store.lookupOutboundForQuote({ messageId: 'snap-104' })).toBe('text-104');
  });

  it('resets cursor/context/outbound on token fingerprint change', async () => {
    const dir = makeTempDir('agy-wx-state-token-');
    const file = join(dir, 'state.json');
    const store = new WeixinChannelStateStore(file);
    await store.load();
    await store.bindToken('token-1');
    await store.setUpdatesBuf('cursor-old');
    await store.recordContextToken('u1', 'ctx-old', 1, 100);
    await store.recordOutbound('msg-old', 'old text', 100);
    await store.markSeenMessage('seen-1');

    expect(await store.bindToken('token-2')).toBe(true);
    expect(store.getUpdatesBuf()).toBe('');
    expect(store.getContextToken('u1')).toBeUndefined();
    expect(store.snapshot().recentOutbound).toEqual([]);
    expect(store.hasSeenMessage('seen-1')).toBe(true);

    expect(await store.bindToken('token-2')).toBe(false);

    const reloaded = new WeixinChannelStateStore(file);
    await reloaded.load();
    expect(reloaded.getUpdatesBuf()).toBe('');
    expect(reloaded.getContextToken('u1')).toBeUndefined();
  });

  it('caches typing tickets with a 60s failure cooldown', () => {
    const store = new WeixinChannelStateStore(join(makeTempDir('agy-wx-typing-'), 'state.json'));
    store.setTypingTicket('ticket-abc');
    expect(store.getTypingTicket()).toBe('ticket-abc');
    store.markTypingFailure(1_000);
    expect(store.getTypingTicket()).toBeNull();
    expect(store.isTypingOnCooldown(1_000 + 59_999)).toBe(true);
    expect(store.isTypingOnCooldown(1_000 + 60_000)).toBe(false);
  });
});

describe('WeixinPoller', () => {
  it('orders by seq/create_time_ms, drops own messages, dedupes seen, and persists cursor after dispatch', async () => {
    const dir = makeTempDir('agy-wx-poller-');
    const store = new WeixinChannelStateStore(join(dir, 'state.json'));
    await store.load();
    await store.bindToken('token');
    await store.markSeenMessage('seen-id');

    const dispatched: string[] = [];
    let resolveAll!: () => void;
    const allDispatched = new Promise<void>((resolve) => {
      resolveAll = resolve;
    });
    let calls = 0;

    const api: WeixinPollerOptions['api'] = {
      notifyStart: async () => ({}),
      notifyStop: async () => ({}),
      getUpdates: async ({ signal }) => {
        calls += 1;
        if (calls === 1) {
          return {
            ret: 0,
            get_updates_buf: 'cursor-1',
            msgs: [
              {
                message_id: 'id-2',
                from_user_id: 'u1',
                message_type: 1,
                seq: 2,
                item_list: [{ type: 1, text_item: { text: 'second' } }],
              },
              {
                message_id: 'own-id',
                from_user_id: 'u1',
                message_type: 2,
                seq: 5,
                item_list: [{ type: 1, text_item: { text: 'own' } }],
              },
              {
                message_id: 'id-1',
                from_user_id: 'u1',
                message_type: 1,
                seq: 1,
                item_list: [{ type: 1, text_item: { text: 'first' } }],
              },
              {
                message_id: 'seen-id',
                from_user_id: 'u1',
                message_type: 1,
                seq: 0,
                item_list: [{ type: 1, text_item: { text: 'seen' } }],
              },
            ],
          };
        }
        return await new Promise<Record<string, unknown>>((_resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      },
    };

    const poller = new WeixinPoller({
      api,
      baseUrl: 'https://ilinkai.weixin.qq.com/',
      token: 'token',
      state: store,
      onMessage: async (message) => {
        // Cursor must not be persisted until every message in the batch is handled.
        expect(store.getUpdatesBuf()).toBe('');
        dispatched.push(String(message.message_id));
        if (dispatched.length === 2) resolveAll();
      },
    });

    await poller.start();
    await allDispatched;
    await waitUntil(() => store.getUpdatesBuf() === 'cursor-1');
    expect(dispatched).toEqual(['id-1', 'id-2']);
    expect(store.hasSeenMessage('id-1')).toBe(true);
    expect(store.hasSeenMessage('id-2')).toBe(true);
    expect(store.hasSeenMessage('own-id')).toBe(false);
    expect(store.hasSeenMessage('seen-id')).toBe(true);
    await poller.stop();
    expect(poller.getStatus().state).toBe('stopped');
  });

  it('orders messages by seq or create_time_ms fallback', () => {
    expect(
      orderWeixinMessages([
        { message_id: 'b', seq: 2 },
        { message_id: 'a', seq: 1 },
      ]).map((m) => m.message_id),
    ).toEqual(['a', 'b']);
    expect(
      orderWeixinMessages([
        { message_id: 'c', create_time_ms: 300 },
        { message_id: 'd', create_time_ms: 100 },
      ]).map((m) => m.message_id),
    ).toEqual(['d', 'c']);
    expect(orderWeixinMessages(undefined)).toEqual([]);
  });

  it('backs off exponentially on transient errors, flags reconnecting after 3, then recovers', async () => {
    const dir = makeTempDir('agy-wx-backoff-');
    const store = new WeixinChannelStateStore(join(dir, 'state.json'));
    await store.load();
    await store.bindToken('token');

    const sleeps: number[] = [];
    const sleepResolvers: Array<() => void> = [];
    const sleep = (ms: number, signal?: AbortSignal) => {
      sleeps.push(ms);
      return new Promise<void>((resolve, reject) => {
        sleepResolvers.push(() => resolve());
        signal?.addEventListener(
          'abort',
          () => reject(new DOMException('Aborted', 'AbortError')),
          { once: true },
        );
      });
    };

    let calls = 0;
    let notifyStopCalls = 0;
    const api: WeixinPollerOptions['api'] = {
      notifyStart: async () => ({}),
      notifyStop: async () => {
        notifyStopCalls += 1;
        return {};
      },
      getUpdates: async ({ signal }) => {
        calls += 1;
        if (calls <= 5) {
          throw new WeixinApiError('network-error', `network down ${calls}`);
        }
        if (calls === 6) {
          return { ret: 0, msgs: [], get_updates_buf: 'cursor-ok' };
        }
        return await new Promise<Record<string, unknown>>((_resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      },
    };

    const poller = new WeixinPoller({
      api,
      baseUrl: 'https://ilinkai.weixin.qq.com/',
      token: 'token',
      state: store,
      onMessage: () => {},
      sleep,
    });

    await poller.start();
    await waitUntil(() => sleeps.length === 1);
    expect(poller.getStatus()).toMatchObject({ connected: true, state: 'connected' });
    sleepResolvers.shift()!();

    await waitUntil(() => sleeps.length === 2);
    expect(poller.getStatus()).toMatchObject({ connected: true, state: 'connected' });
    sleepResolvers.shift()!();

    await waitUntil(() => sleeps.length === 3);
    expect(poller.getStatus()).toMatchObject({
      connected: false,
      state: 'reconnecting',
      lastError: 'network down 3',
    });
    sleepResolvers.shift()!();

    await waitUntil(() => sleeps.length === 4);
    sleepResolvers.shift()!();

    await waitUntil(() => sleeps.length === 5);
    expect(sleeps).toEqual([2_000, 4_000, 8_000, 15_000, 30_000]);
    sleepResolvers.shift()!();

    await waitUntil(() => poller.getStatus().state === 'connected');
    expect(poller.getStatus()).toMatchObject({
      connected: true,
      state: 'connected',
      lastError: null,
    });

    await poller.stop();
    expect(notifyStopCalls).toBe(1);
  });

  it('stops permanently with stale-token on business -14 without retrying', async () => {
    const dir = makeTempDir('agy-wx-stale-');
    const store = new WeixinChannelStateStore(join(dir, 'state.json'));
    await store.load();
    await store.bindToken('token');

    let getUpdatesCalls = 0;
    const sleeps: number[] = [];
    const api: WeixinPollerOptions['api'] = {
      notifyStart: async () => ({}),
      notifyStop: async () => ({}),
      getUpdates: async () => {
        getUpdatesCalls += 1;
        return { errcode: -14 };
      },
    };
    const poller = new WeixinPoller({
      api,
      baseUrl: 'https://ilinkai.weixin.qq.com/',
      token: 'token',
      state: store,
      onMessage: () => {},
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    await poller.start();
    await waitUntil(() => poller.getStatus().state === 'stale-token');
    expect(poller.getStatus().connected).toBe(false);
    expect(poller.getStatus().lastError).toContain('-14');
    expect(getUpdatesCalls).toBe(1);
    expect(sleeps).toEqual([]);
    await poller.stop();
    expect(getUpdatesCalls).toBe(1);
  });

  it('treats notifyStart -14 as stale-token without starting getUpdates', async () => {
    const dir = makeTempDir('agy-wx-stale-start-');
    const store = new WeixinChannelStateStore(join(dir, 'state.json'));
    await store.load();
    await store.bindToken('token');

    let getUpdatesCalls = 0;
    const api: WeixinPollerOptions['api'] = {
      notifyStart: async () => {
        throw new WeixinApiError('stale-token', 'stale', { providerCode: '-14' });
      },
      notifyStop: async () => ({}),
      getUpdates: async () => {
        getUpdatesCalls += 1;
        return { ret: 0 };
      },
    };
    const poller = new WeixinPoller({
      api,
      baseUrl: 'https://ilinkai.weixin.qq.com/',
      token: 'token',
      state: store,
      onMessage: () => {},
    });
    await poller.start();
    expect(poller.getStatus()).toMatchObject({ connected: false, state: 'stale-token' });
    expect(getUpdatesCalls).toBe(0);
    expect(vi.isMockFunction(api.notifyStart)).toBe(false);
  });
});
