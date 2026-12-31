import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type * as lark from '@larksuiteoapi/node-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { BotRegistry } from '../../src/bots/bot-registry.js';
import { downloadFeishuMedia, MAX_FEISHU_MEDIA_BYTES } from '../../src/channels/feishu/feishu-media.js';
import { getBotPaths, getHomePaths } from '../../src/config/paths.js';
import {
  initHomeStorage,
  saveGlobalConfig,
  upsertHomeEnvSecret,
  writeTextAtomic,
} from '../../src/config/store.js';
import { validateArtifactPath } from '../../src/mcp/hermes-mcp-server.js';
import { AcpClient } from '../../src/runtime/acp-client.js';
import { BotRuntimePool } from '../../src/runtime/bot-runtime-pool.js';
import { buildHeadlessArgs } from '../../src/runtime/headless-runner.js';
import { BusyTurnDispatcher } from '../../src/semantic/busy-dispatcher.js';
import { ChannelManager, type ChannelAdapter } from '../../src/semantic/channel-adapter.js';
import { SessionStore } from '../../src/semantic/session-store.js';
import { TurnCoordinator } from '../../src/semantic/turn-coordinator.js';
import type { InboundMessage } from '../../src/semantic/types.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Security, Concurrency & Resource Hardening Audit', () => {
  it('enforces operator authorization on card actions via TurnCoordinator', async () => {
    const home = createTempDir('agy-audit-card-auth-');
    initHomeStorage(home);
    const registry = new BotRegistry(home);
    registry.createBot({ id: 'secure-bot', name: 'Secure Bot' });
    registry.addChannel('secure-bot', {
      id: 'feishu-sec-1',
      type: 'feishu',
      enabled: true,
      appId: 'cli_test',
      appSecret: 'secret_test',
      domain: 'feishu',
      access: {
        dmPolicy: 'allowlist',
        allowedUsers: ['ou_owner_only'],
        groupPolicy: 'disabled',
        allowedGroups: [],
        mentionFreeGroups: [],
      },
      ux: {
        enableLiveCot: true,
        enableSlashPanelSync: false,
        showToolDetails: true,
        showStopButton: true,
        showFooterStats: true,
        completionNotify: false,
        completionNotifyMinSeconds: 30,
      },
    });

    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const runtimePool = new BotRuntimePool({ customHome: home });
    const coordinator = new TurnCoordinator({
      customHome: home,
      runtimePool,
      sessionStore,
      channelManager,
    });

    const mockAdapter: ChannelAdapter = {
      channelId: 'feishu-sec-1',
      botId: 'secure-bot',
      type: 'feishu',
      async start() {},
      async stop() {},
      getStatus: () => ({ connected: true, state: 'connected' }),
      async openStream() {
        throw new Error('not used');
      },
      async sendText() {
        return 'm1';
      },
      async sendApprovalCard() {
        throw new Error('not used');
      },
      async updateApprovalCard() {},
      async sendQuestionCard() {
        throw new Error('not used');
      },
      async updateQuestionCard() {},
      async sendEvolutionProposalCard() {
        throw new Error('not used');
      },
      async updateEvolutionProposalCard() {},
      async sendMenuCard() {},
      async sendStatusCard() {
        return 'c1';
      },
      async sendArtifact() {},
    };

    try {
      const denied = (await coordinator.handleCardAction(mockAdapter, {
        actionId: 'a1',
        channelId: 'feishu-sec-1',
        chatId: 'oc_dm_1',
        messageId: 'om_1',
        operatorId: 'ou_attacker',
        value: { kind: 'stream_stop' },
      })) as { toast?: { type: string; content: string } };
      expect(denied?.toast?.type).toBe('error');
      expect(denied?.toast?.content).toContain('无权限');

      const allowed = (await coordinator.handleCardAction(mockAdapter, {
        actionId: 'a2',
        channelId: 'feishu-sec-1',
        chatId: 'oc_dm_1',
        messageId: 'om_1',
        operatorId: 'ou_owner_only',
        value: { kind: 'stream_stop' },
      })) as { toast?: { type: string; content: string } };
      expect(allowed?.toast?.type).toBe('info');
      expect(allowed?.toast?.content).toContain('没有正在运行');
    } finally {
      sessionStore.closeAll();
    }
  });

  it('rejects missing ACP binary cleanly without crashing on unhandled ChildProcess error', async () => {
    const dir = createTempDir('agy-audit-acp-');
    const client = new AcpClient({
      agyBinary: join(dir, 'nonexistent-agy-binary-xyz'),
      cwd: dir,
      requestTimeoutMs: 2000,
    });

    await expect(Promise.all([client.start(), client.start()])).rejects.toThrow(
      /spawn error|exited/i,
    );
    expect(client.isRunning).toBe(false);
  });

  it('writes config.json and .env with strict 0600 permissions and collision-free atomic writes', () => {
    const home = createTempDir('agy-audit-perms-');
    const cfg = initHomeStorage(home);
    const paths = getHomePaths(home);

    const cfgMode = statSync(paths.configFile).mode & 0o777;
    expect(cfgMode).toBe(0o600);

    saveGlobalConfig(cfg, home);
    expect(statSync(paths.configFile).mode & 0o777).toBe(0o600);

    upsertHomeEnvSecret('AUDIT_TEST_SECRET', 'super-secret-value', home);
    const envPath = join(home, '.env');
    expect(statSync(envPath).mode & 0o777).toBe(0o600);

    // Rapid repeated atomic writes in the same millisecond must not collide
    const target = join(home, 'rapid.txt');
    for (let i = 0; i < 25; i += 1) {
      writeTextAtomic(target, `iteration-${i}`);
    }
    expect(statSync(target).isFile()).toBe(true);
  });

  it('rejects directory paths and escapes in validateArtifactPath', () => {
    const home = createTempDir('agy-audit-artifact-');
    initHomeStorage(home);
    const registry = new BotRegistry(home);
    registry.createBot({ id: 'art-bot', name: 'Art Bot' });
    const botPaths = getBotPaths('art-bot', home);

    const subDir = join(botPaths.workspaceDir, 'subdir');
    mkdirSync(subDir, { recursive: true });
    const okFile = join(subDir, 'report.txt');
    writeFileSync(okFile, 'ok', 'utf8');

    expect(validateArtifactPath('art-bot', 'subdir/report.txt', home)).toBe(okFile);
    expect(() => validateArtifactPath('art-bot', 'subdir', home)).toThrow(/regular file/i);
    expect(() => validateArtifactPath('art-bot', '../bot.json', home)).toThrow(/outside/i);
  });

  it('caps Feishu inbound media download size to prevent OOM', async () => {
    const inbox = createTempDir('agy-audit-feishu-media-');
    const hugeChunk = Buffer.alloc(1024 * 1024, 0x41); // 1 MB
    const mockClient = {
      im: {
        v1: {
          messageResource: {
            get: async () => ({
              getReadableStream: () => {
                let count = 0;
                return new Readable({
                  read() {
                    if (count++ < 60) {
                      this.push(hugeChunk);
                    } else {
                      this.push(null);
                    }
                  },
                });
              },
            }),
          },
        },
      },
    } as unknown as lark.Client;

    expect(MAX_FEISHU_MEDIA_BYTES).toBe(50 * 1024 * 1024);
    const warnings: string[] = [];
    const attachments = await downloadFeishuMedia(mockClient, {
      inboxRootDir: inbox,
      chatKey: 'fs:p2p:oc_1',
      messageId: 'om_1',
      imageKeys: [],
      files: [{ fileKey: 'file_huge', fileName: 'huge.bin' }],
      onWarning: (w) => warnings.push(w),
    });

    expect(attachments).toHaveLength(0);
    expect(warnings.some((w) => w.includes('超过上限'))).toBe(true);
  });

  it('enforces per-chat queue cap in BusyTurnDispatcher', async () => {
    const dispatcher = new BusyTurnDispatcher({ maxQueuePerChat: 2 });
    let releaseFirst!: () => void;
    const firstTurnBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const makeMsg = (id: string): InboundMessage => ({
      eventId: id,
      messageId: id,
      channelId: 'ch-1',
      channelType: 'feishu',
      chatId: 'oc_1',
      chatType: 'p2p',
      senderId: 'u1',
      text: id,
      mentionsBot: true,
      isReplyToBot: false,
      attachments: [],
      receivedAt: Date.now(),
      target: {
        channelId: 'ch-1',
        channelType: 'feishu',
        chatId: 'oc_1',
        chatType: 'p2p',
        chatKey: 'ch-1:p2p:oc_1',
      },
    });

    const executed: string[] = [];
    const runTurn = async (msg: InboundMessage) => {
      executed.push(msg.messageId);
      if (msg.messageId === 'm1') await firstTurnBlocked;
    };
    const first = dispatcher.dispatch(makeMsg('m1'), runTurn);

    const q1 = dispatcher.dispatch(makeMsg('m2'), runTurn);
    const q2 = dispatcher.dispatch(makeMsg('m3'), runTurn);
    const q3 = dispatcher.dispatch(makeMsg('m4'), runTurn);

    expect(q1.queued).toBe(true);
    expect(q1.dropped).toBeUndefined();
    expect(q2.queued).toBe(true);
    expect(q2.dropped).toBeUndefined();
    expect(q3.queued).toBe(true);
    expect(q3.dropped).toBe(true);
    expect(dispatcher.queueDepth('ch-1:p2p:oc_1')).toBe(2);

    releaseFirst();
    await first.done;
    expect(executed).toEqual(['m1', 'm2', 'm3']);
  });

  it('builds headless args with --dangerously-skip-permissions only when explicitly enabled', () => {
    const safeArgs = buildHeadlessArgs({ botId: 'b1', prompt: 'reflect' });
    expect(safeArgs).toContain('--mode');
    expect(safeArgs[safeArgs.indexOf('--mode') + 1]).toBe('plan');
    expect(safeArgs).not.toContain('--dangerously-skip-permissions');

    const cronArgs = buildHeadlessArgs({
      botId: 'b1',
      prompt: 'check calendar',
      skipPermissions: true,
      model: 'gemini-helium-medium',
    });
    expect(cronArgs[cronArgs.indexOf('--mode') + 1]).toBe('accept-edits');
    expect(cronArgs).toContain('--dangerously-skip-permissions');
    expect(cronArgs).toContain('--model');
    expect(cronArgs[cronArgs.indexOf('--model') + 1]).toBe('gemini-helium-medium');
  });
});
