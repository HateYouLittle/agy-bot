import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BotRegistry } from '../../src/bots/bot-registry.js';
import { initHomeStorage } from '../../src/config/store.js';
import type { AcpConfigOption } from '../../src/runtime/acp-protocol.js';
import type { BotRuntimePool } from '../../src/runtime/bot-runtime-pool.js';
import { BusyTurnDispatcher } from '../../src/semantic/busy-dispatcher.js';
import type { ChannelAdapter } from '../../src/semantic/channel-adapter.js';
import { CommandRouter } from '../../src/semantic/command-router.js';
import { SessionStore } from '../../src/semantic/session-store.js';
import {
  applySessionRuntimeConfig,
  readLiveConfigValue,
} from '../../src/semantic/turn-coordinator.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Session runtime config sync', () => {
  it('replays desired model, effort, and mode onto reloaded sessions when live ACP drifts', async () => {
    const calls: Array<{ sessionId: string; configId: string; value: string }> = [];
    let currentOpts: AcpConfigOption[] = [
      { id: 'model', name: 'Model', type: 'select', currentValue: 'gemini-4-neon', options: [] },
      {
        id: 'thought_level',
        name: 'Thinking Level',
        type: 'select',
        currentValue: 'medium',
        options: [],
      },
      { id: 'mode', name: 'Mode', type: 'select', currentValue: 'auto', options: [] },
    ];

    const client = {
      async setConfigOption(sessionId: string, configId: string, value: string) {
        calls.push({ sessionId, configId, value });
        currentOpts = currentOpts.map((o) =>
          o.id === configId ? { ...o, currentValue: value } : o,
        );
        return { configOptions: currentOpts };
      },
    };

    const next = await applySessionRuntimeConfig(client, 'sess-1', currentOpts, {
      model: 'gemini-4-hydrogen',
      effort: 'high',
      mode: 'auto', // already matches live ACP -> should NOT trigger redundant RPC
    });

    expect(calls).toEqual([
      { sessionId: 'sess-1', configId: 'model', value: 'gemini-4-hydrogen' },
      { sessionId: 'sess-1', configId: 'thought_level', value: 'high' },
    ]);
    expect(readLiveConfigValue(next, 'model')).toBe('gemini-4-hydrogen');
    expect(readLiveConfigValue(next, 'thought_level')).toBe('high');
    expect(readLiveConfigValue(next, 'mode')).toBe('auto');
  });

  it('keeps actual live ACP value if setConfigOption rejects an unavailable option', async () => {
    const initialOpts: AcpConfigOption[] = [
      { id: 'model', name: 'Model', type: 'select', currentValue: 'gemini-4-neon', options: [] },
    ];
    const client = {
      async setConfigOption() {
        throw new Error('Model unavailable');
      },
    };

    const next = await applySessionRuntimeConfig(client, 'sess-2', initialOpts, {
      model: 'nonexistent-model',
    });
    expect(readLiveConfigValue(next, 'model')).toBe('gemini-4-neon');
  });

  it('prefers live cached ACP configOptions in /status so /status and /model always agree', async () => {
    const home = mkdtempSync(join(tmpdir(), 'agy-bot-cfg-sync-'));
    tempDirs.push(home);
    initHomeStorage(home);

    const registry = new BotRegistry(home);
    registry.createBot({ id: 'work-bot', name: 'Work Bot', defaultMode: 'auto' });
    registry.updateRuntimeDefaults('work-bot', { defaultModel: 'gemini-4-hydrogen' });

    const sessionStore = new SessionStore(home);
    const chatKey = 'feishu:p2p:oc_1';
    sessionStore.saveSession('work-bot', {
      chatKey,
      channelId: 'feishu-work-bot-1',
      agySessionId: 'sess-live-1',
      model: 'gemini-4-hydrogen',
      effort: null,
      mode: 'auto',
    });

    const router = new CommandRouter({
      customHome: home,
      runtimePool: {} as unknown as BotRuntimePool,
      sessionStore,
      dispatcher: new BusyTurnDispatcher(),
    });

    // Live ACP session is actually on gemini-4-neon / high / auto
    router.cacheConfigOptions(chatKey, [
      { id: 'model', name: 'Model', type: 'select', currentValue: 'gemini-4-neon', options: [] },
      {
        id: 'thought_level',
        name: 'Thinking Level',
        type: 'select',
        currentValue: 'high',
        options: [],
      },
      { id: 'mode', name: 'Mode', type: 'select', currentValue: 'auto', options: [] },
    ]);

    const cards: Array<{ title: string; markdown: string }> = [];
    const adapter = {
      botId: 'work-bot',
      channelId: 'feishu-work-bot-1',
      type: 'feishu',
      getStatus: () => ({ state: 'connected', connected: true }),
      sendStatusCard: async (_target: unknown, title: string, markdown: string) => {
        cards.push({ title, markdown });
        return null;
      },
    } as unknown as ChannelAdapter;

    const target = {
      channelId: 'feishu-work-bot-1',
      channelType: 'feishu' as const,
      chatId: 'oc_1',
      chatType: 'p2p' as const,
      chatKey,
    };

    try {
      await router.handleTextCommand(
        adapter,
        {
          eventId: 'ev1',
          messageId: 'm1',
          channelId: 'feishu-work-bot-1',
          channelType: 'feishu',
          chatId: 'oc_1',
          chatType: 'p2p',
          senderId: 'ou_1',
          text: '/status',
          mentionsBot: true,
          attachments: [],
          receivedAt: Date.now(),
          target,
        },
        async () => ({ sessionId: 'sess-live-1', configOptions: [] }),
      );

      expect(cards).toHaveLength(1);
      expect(cards[0].markdown).toContain('`gemini-4-neon` / `high` / `auto`');
    } finally {
      sessionStore.closeAll();
    }
  });
});
