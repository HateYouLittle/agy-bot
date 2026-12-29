import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BotRegistry } from '../../src/bots/bot-registry.js';
import { GitVersioner } from '../../src/bots/git-versioner.js';
import { initHomeStorage } from '../../src/config/store.js';
import { EvolutionEngine } from '../../src/evolution/evolution-engine.js';
import {
  analyzeMemoryHealth,
  compactBotMemory,
  formatMemoryHealthMarkdown,
} from '../../src/evolution/memory-consolidator.js';
import { syncBotMemoryMarkdown } from '../../src/memory/markdown-sync.js';
import { BotSqliteStore } from '../../src/memory/sqlite-store.js';
import { BusyTurnDispatcher } from '../../src/semantic/busy-dispatcher.js';
import { ChannelManager, type ChannelAdapter } from '../../src/semantic/channel-adapter.js';
import { CommandRouter } from '../../src/semantic/command-router.js';
import { SessionStore } from '../../src/semantic/session-store.js';
import type { DeliveryTarget, InboundMessage } from '../../src/semantic/types.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function setupBot(memoryMaxChars = 1200) {
  const home = mkdtempSync(join(tmpdir(), 'agy-bot-memgov-'));
  tempDirs.push(home);
  initHomeStorage(home);
  const registry = new BotRegistry(home);
  registry.createBot({ id: 'mem-bot', name: 'Memory Bot' });
  registry.updateBot('mem-bot', (b) => ({
    ...b,
    evolution: {
      ...b.evolution,
      memoryMaxChars,
      memoryDecayDays: 30,
      memoryAutoCompactThresholdPct: 80,
    },
  }));
  return { home, registry };
}

describe('Memory Governance & Consolidation', () => {
  it('supports scope-isolated deletion in BotSqliteStore', () => {
    const { home } = setupBot();
    const store = BotSqliteStore.forBot('mem-bot', home);
    try {
      store.upsertMemoryNote({
        scope: 'memory',
        category: 'project',
        key: 'shared_key',
        content: 'project fact',
      });
      store.upsertMemoryNote({
        scope: 'user',
        category: 'preference',
        key: 'shared_key',
        content: 'user preference',
      });

      expect(store.deleteMemoryNote('shared_key', 'memory')).toBe(true);
      expect(store.listMemoryNotes('memory')).toHaveLength(0);
      expect(store.listMemoryNotes('user')).toHaveLength(1);
      expect(store.listMemoryNotes('user')[0].content).toBe('user preference');
    } finally {
      store.close();
    }
  });

  it('analyzes memory budget, omitted notes, and stale decay candidates', () => {
    const { home } = setupBot(1000);
    const store = BotSqliteStore.forBot('mem-bot', home);
    try {
      const now = Date.now();
      for (let i = 1; i <= 5; i += 1) {
        store.upsertMemoryNote({
          scope: 'memory',
          category: 'project',
          key: `note_${i}`,
          content: `Detailed milestone ${i}: ${'x'.repeat(240)}`,
          salience: 0.9 - i * 0.1,
        });
      }

      // Fast-forward 45 days to test stale low-salience candidate detection
      const report = analyzeMemoryHealth('mem-bot', store, {
        customHome: home,
        nowMs: now + 45 * 86_400_000,
      });

      expect(report.memoryCount).toBe(5);
      expect(report.memoryOmittedCount).toBeGreaterThan(0);
      expect(report.memoryUtilizationPct).toBeGreaterThan(100);
      expect(report.staleCandidates.length).toBeGreaterThanOrEqual(2);
      expect(report.recommendCompact).toBe(true);

      const md = formatMemoryHealthMarkdown(report);
      expect(md).toContain('被截断隐藏');
      expect(md).toContain('/memory compact');
    } finally {
      store.close();
    }
  });

  it('supports dry-run preview without mutating SQLite or disk', async () => {
    const { home } = setupBot(2000);
    const store = BotSqliteStore.forBot('mem-bot', home);
    try {
      store.upsertMemoryNote({
        scope: 'memory',
        category: 'project',
        key: 'proj_old',
        content: 'Old draft progress not committed yet.',
        salience: 0.8,
      });
      store.upsertMemoryNote({
        scope: 'memory',
        category: 'project',
        key: 'proj_new',
        content: 'Shipped commit abc1234 with full test suite.',
        salience: 0.9,
      });
      store.upsertMemoryNote({
        scope: 'user',
        category: 'preference',
        key: 'lang',
        content: 'Prefers Simplified Chinese.',
        salience: 0.95,
      });

      const res = await compactBotMemory('mem-bot', store, {
        customHome: home,
        dryRun: true,
        runHeadless: async () => ({
          structured_output: {
            summary: '合并旧草稿到权威项目记录',
            upserts: [
              {
                scope: 'memory',
                category: 'project',
                key: 'proj_new',
                content: 'Shipped commit abc1234 (merged draft context).',
                salience: 0.92,
              },
            ],
            deletes: [{ scope: 'memory', key: 'proj_old', reason: 'superseded by proj_new' }],
          },
          rawText: '{}',
        }),
      });

      expect(res.dryRun).toBe(true);
      expect(res.beforeCount).toBe(3);
      expect(res.afterCount).toBe(2);
      expect(res.deletedKeys).toHaveLength(1);
      // SQLite must remain untouched in dry-run
      expect(store.listMemoryNotes()).toHaveLength(3);
      expect(res.backupPath).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it('applies scoped merges/deletes, writes pre-compact JSON backup, and creates Git snapshot', async () => {
    const { home } = setupBot(2000);
    const store = BotSqliteStore.forBot('mem-bot', home);
    try {
      store.upsertMemoryNote({
        scope: 'memory',
        category: 'project',
        key: 'weixin_draft',
        content: 'Not committed yet.',
        salience: 0.8,
      });
      store.upsertMemoryNote({
        scope: 'memory',
        category: 'project',
        key: 'weixin_repo',
        content: 'Committed dca077b.',
        salience: 0.95,
      });
      store.upsertMemoryNote({
        scope: 'user',
        category: 'preference',
        key: 'weixin_draft',
        content: 'User preference note sharing key name.',
        salience: 0.9,
      });
      syncBotMemoryMarkdown('mem-bot', store, { customHome: home, commitGit: true });

      const res = await compactBotMemory('mem-bot', store, {
        customHome: home,
        runHeadless: async () => ({
          structured_output: {
            summary: '清理过期微信草稿条目',
            upserts: [
              {
                scope: 'memory',
                category: 'project',
                key: 'weixin_repo',
                content: 'Committed dca077b with native markdown & video/voice.',
                salience: 0.95,
              },
            ],
            deletes: [
              { scope: 'memory', key: 'weixin_draft', reason: 'superseded' },
              // Conflicting delete on same key as upsert should be safely skipped
              { scope: 'memory', key: 'weixin_repo', reason: 'accidental conflict' },
            ],
          },
          rawText: '{}',
        }),
      });

      expect(res.dryRun).toBe(false);
      expect(res.beforeCount).toBe(3);
      expect(res.afterCount).toBe(2);
      expect(res.deletedKeys.map((d) => d.key)).toEqual(['weixin_draft']);
      expect(res.skippedDeletes).toContain('memory:weixin_repo');
      expect(res.backupPath && existsSync(res.backupPath)).toBe(true);
      const backup = JSON.parse(readFileSync(res.backupPath!, 'utf8')) as { noteCount: number };
      expect(backup.noteCount).toBe(3);
      expect(res.gitCommit).toBeTruthy();

      // User-scope note with the same key name must survive intact
      const userNotes = store.listMemoryNotes('user');
      expect(userNotes).toHaveLength(1);
      expect(userNotes[0].key).toBe('weixin_draft');

      const commits = new GitVersioner('mem-bot', home).log(5);
      expect(commits.some((c) => c.message.includes('Compact memory'))).toBe(true);
    } finally {
      store.close();
    }
  });

  it('triggers safety guardrail when compaction attempts to wipe >65% of notes without force', async () => {
    const { home } = setupBot(2000);
    const store = BotSqliteStore.forBot('mem-bot', home);
    try {
      for (let i = 1; i <= 6; i += 1) {
        store.upsertMemoryNote({
          scope: 'memory',
          category: 'project',
          key: `item_${i}`,
          content: `Fact ${i}`,
          salience: 0.8,
        });
      }

      const res = await compactBotMemory('mem-bot', store, {
        customHome: home,
        runHeadless: async () => ({
          structured_output: {
            summary: 'Over-aggressive cleanup',
            upserts: [],
            deletes: [1, 2, 3, 4, 5].map((i) => ({
              scope: 'memory' as const,
              key: `item_${i}`,
              reason: 'too aggressive',
            })),
          },
          rawText: '{}',
        }),
      });

      expect(res.guardrailTriggered).toBeTruthy();
      expect(store.listMemoryNotes()).toHaveLength(6);
    } finally {
      store.close();
    }
  });

  it('automatically runs a strict 2nd pass when pass 1 still exceeds 90% of memory budget', async () => {
    const { home } = setupBot(1000);
    const store = BotSqliteStore.forBot('mem-bot', home);
    try {
      for (let i = 1; i <= 4; i += 1) {
        store.upsertMemoryNote({
          scope: 'memory',
          category: 'project',
          key: `mega_${i}`,
          content: `Verbose project changelog ${i}: ${'a'.repeat(320)}`,
          salience: 0.9 - i * 0.05,
        });
      }

      const seenPrompts: string[] = [];
      const res = await compactBotMemory('mem-bot', store, {
        customHome: home,
        runHeadless: async (opts) => {
          seenPrompts.push(opts.prompt);
          if (seenPrompts.length === 1) {
            // Pass 1 trims one note slightly, still > 900 chars total
            return {
              conversation_id: 'c1',
              status: 'SUCCESS',
              response: '{}',
              structured_output: {
                summary: '第一轮初步合并',
                upserts: [
                  {
                    scope: 'memory',
                    category: 'project',
                    key: 'mega_1',
                    content: `Still long note 1: ${'b'.repeat(280)}`,
                    salience: 0.9,
                  },
                ],
                deletes: [{ scope: 'memory', key: 'mega_4', reason: 'merged' }],
              },
            };
          }
          // Pass 2 strictly compresses remaining oversized notes below 70%
          return {
            conversation_id: 'c2',
            status: 'SUCCESS',
            response: '{}',
            structured_output: {
              summary: '第二轮严格预算瘦身',
              upserts: [
                {
                  scope: 'memory',
                  category: 'project',
                  key: 'mega_1',
                  content: 'Compact summary 1',
                  salience: 0.9,
                },
                {
                  scope: 'memory',
                  category: 'project',
                  key: 'mega_2',
                  content: 'Compact summary 2',
                  salience: 0.85,
                },
                {
                  scope: 'memory',
                  category: 'project',
                  key: 'mega_3',
                  content: 'Compact summary 3',
                  salience: 0.8,
                },
              ],
              deletes: [],
            },
          };
        },
      });

      expect(seenPrompts).toHaveLength(2);
      expect(seenPrompts[0]).toContain('[OVERSIZED]');
      expect(seenPrompts[1]).toContain('PASS 2');
      expect(res.passes).toBe(2);
      expect(res.afterMemoryChars).toBeLessThan(900);
      expect(store.listMemoryNotes('memory')).toHaveLength(3);
    } finally {
      store.close();
    }
  });

  it('handles /memory stats and /memory compact --dry-run via CommandRouter', async () => {
    const { home } = setupBot(2000);
    new BotRegistry(home).addChannel('mem-bot', {
      id: 'ch-1',
      type: 'feishu',
      enabled: true,
      appId: 'cli_mem',
      appSecret: 'sec_mem',
      domain: 'feishu',
      access: {
        dmPolicy: 'allowlist',
        allowedUsers: ['ou_1'],
        groupPolicy: 'disabled',
        allowedGroups: [],
      },
      ux: {
        enableLiveCot: false,
        enableSlashPanelSync: false,
        showToolDetails: false,
      },
    });
    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const evolutionEngine = new EvolutionEngine({
      customHome: home,
      sessionStore,
      channelManager,
      runHeadless: async () => ({
        structured_output: {
          summary: '预演合并 1 条冗余记忆',
          upserts: [],
          deletes: [{ scope: 'memory', key: 'dup_note', reason: 'duplicate' }],
        },
        rawText: '{}',
      }),
    });

    try {
      const store = sessionStore.getStore('mem-bot');
      store.upsertMemoryNote({
        scope: 'memory',
        category: 'project',
        key: 'main_note',
        content: 'Authoritative fact',
        salience: 0.9,
      });
      store.upsertMemoryNote({
        scope: 'memory',
        category: 'project',
        key: 'dup_note',
        content: 'Duplicate fact',
        salience: 0.5,
      });

      const router = new CommandRouter({
        customHome: home,
        runtimePool: {} as never,
        sessionStore,
        dispatcher: new BusyTurnDispatcher(),
        onMemoryCompactRequested: (botId, opts) => evolutionEngine.compactMemory(botId, opts),
      });

      const cards: Array<{ title: string; md: string }> = [];
      const texts: string[] = [];
      const adapter = {
        botId: 'mem-bot',
        channelId: 'ch-1',
        type: 'feishu',
        sendText: async (_t: DeliveryTarget, text: string) => {
          texts.push(text);
          return 'm1';
        },
        sendStatusCard: async (_t: DeliveryTarget, title: string, md: string) => {
          cards.push({ title, md });
          return 'm2';
        },
      } as unknown as ChannelAdapter;

      const makeMsg = (text: string): InboundMessage => ({
        eventId: 'e1',
        messageId: 'm1',
        channelId: 'ch-1',
        channelType: 'feishu',
        chatId: 'oc_1',
        chatType: 'p2p',
        senderId: 'ou_1',
        text,
        mentionsBot: false,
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

      const ensureSession = async () => ({ sessionId: 's1', configOptions: [] });
      await router.handleTextCommand(adapter, makeMsg('/memory stats'), ensureSession);
      expect(cards[0]?.title).toContain('长期记忆健康度');
      expect(cards[0]?.md).toContain('MEMORY.md');

      await router.handleTextCommand(adapter, makeMsg('/memory compact --dry-run'), ensureSession);
      expect(texts.some((t) => t.includes('Dry-Run'))).toBe(true);
      expect(cards[1]?.title).toContain('预演');
      expect(cards[1]?.md).toContain('dup_note');
    } finally {
      evolutionEngine.stop();
      sessionStore.closeAll();
    }
  });
});
