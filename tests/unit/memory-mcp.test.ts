import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BotRegistry } from '../../src/bots/bot-registry.js';
import { getBotPaths } from '../../src/config/paths.js';
import { ensureDir } from '../../src/config/store.js';
import { validateArtifactPath } from '../../src/mcp/hermes-mcp-server.js';
import { syncBotMemoryMarkdown } from '../../src/memory/markdown-sync.js';
import { BotSqliteStore } from '../../src/memory/sqlite-store.js';

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bot-mem-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Hermes Memory Store, FTS5, MarkdownSync & Artifact Security', () => {
  it('supports FTS5 English search and CJK substring fallback isolated per bot', () => {
    const home = makeTempHome();
    const registry = new BotRegistry(home);
    registry.createBot({ id: 'bot-1' });
    registry.createBot({ id: 'bot-2' });

    const store1 = BotSqliteStore.forBot('bot-1', home);
    const store2 = BotSqliteStore.forBot('bot-2', home);

    try {
      store1.appendMessage({
        sessionId: 's1',
        role: 'user',
        content: 'We deployed the Kubernetes ingress controller for payments.',
      });
      store1.appendMessage({
        sessionId: 's1',
        role: 'assistant',
        content: '已配置飞书流式卡片与长连接模式。',
      });

      expect(store1.searchMessages('Kubernetes').length).toBe(1);
      expect(store1.searchMessages('飞书流式卡片').length).toBe(1);
      expect(store2.searchMessages('Kubernetes').length).toBe(0);
      expect(store2.searchMessages('飞书流式卡片').length).toBe(0);
    } finally {
      store1.close();
      store2.close();
    }
  });

  it('renders MEMORY.md and USER.md within character budget sorted by salience', () => {
    const home = makeTempHome();
    const registry = new BotRegistry(home);
    registry.createBot({ id: 'mem-bot' });
    registry.updateBot('mem-bot', (b) => ({
      ...b,
      evolution: { ...b.evolution, memoryMaxChars: 1000 },
    }));

    const store = BotSqliteStore.forBot('mem-bot', home);
    try {
      store.upsertMemoryNote({
        scope: 'user',
        category: 'preferences',
        key: 'language',
        content: 'Prefer Chinese replies with concise bullet points.',
        salience: 0.95,
      });
      for (let i = 0; i < 30; i += 1) {
        store.upsertMemoryNote({
          scope: 'memory',
          category: 'facts',
          key: `fact_${i}`,
          content: `Long memory entry number ${i}: ${'x'.repeat(60)}`,
          salience: i === 0 ? 0.99 : 0.3,
        });
      }

      const res = syncBotMemoryMarkdown('mem-bot', store, { customHome: home, commitGit: true });
      const paths = getBotPaths('mem-bot', home);
      const memMd = readFileSync(paths.memoryFile, 'utf8');
      const userMd = readFileSync(paths.userFile, 'utf8');

      expect(userMd).toContain('Prefer Chinese replies');
      expect(memMd).toContain('fact_0');
      expect(memMd.length).toBeLessThanOrEqual(1150);
      expect(res.memoryChars).toBe(memMd.length);
    } finally {
      store.close();
    }
  });

  it('blocks artifact_send path traversal outside bot workspace', () => {
    const home = makeTempHome();
    const registry = new BotRegistry(home);
    registry.createBot({ id: 'safe-bot' });
    const paths = getBotPaths('safe-bot', home);

    ensureDir(paths.outboxDir);
    const validFile = join(paths.outboxDir, 'report.txt');
    writeFileSync(validFile, 'ok', 'utf8');

    const outsideFile = join(home, 'secret.txt');
    writeFileSync(outsideFile, 'top-secret', 'utf8');

    expect(validateArtifactPath('safe-bot', 'outbox/report.txt', home)).toBeTruthy();
    expect(() => validateArtifactPath('safe-bot', '../../../secret.txt', home)).toThrow(
      /Security check failed/,
    );
    expect(() => validateArtifactPath('safe-bot', outsideFile, home)).toThrow(
      /Security check failed/,
    );
  });
});
