import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BotRegistry } from '../../src/bots/bot-registry.js';
import { GitVersioner } from '../../src/bots/git-versioner.js';
import { getBotPaths } from '../../src/config/paths.js';
import { EvolutionEngine } from '../../src/evolution/evolution-engine.js';
import { ProposalManager } from '../../src/evolution/proposal-manager.js';
import { ChannelManager } from '../../src/semantic/channel-adapter.js';
import { SessionStore } from '../../src/semantic/session-store.js';

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bot-evo-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Self-Evolution Engine & Governance', () => {
  it('blocks path traversal in skill/rule target names', () => {
    const home = makeTempHome();
    new BotRegistry(home).createBot({ id: 'sec-bot' });
    const pm = new ProposalManager(home);

    expect(() => pm.resolveTargetPath('sec-bot', 'skill_create', '../escape')).not.toThrow();
    // Sanitized slug removes '..' and slashes, keeping target strictly inside skillsDir
    const resolved = pm.resolveTargetPath('sec-bot', 'skill_create', '../../evil/skill');
    const paths = getBotPaths('sec-bot', home);
    expect(resolved.absPath.startsWith(paths.skillsDir)).toBe(true);
  });

  it('requires approval by default, writes skill on approve, and supports rollback', async () => {
    const home = makeTempHome();
    new BotRegistry(home).createBot({ id: 'gov-bot', skillGovernance: 'approval' });
    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const engine = new EvolutionEngine({ customHome: home, sessionStore, channelManager });
    const pm = new ProposalManager(home);

    try {
      await engine.applyReflectionOutput('gov-bot', {
        summary: 'Learned deployment checklist',
        memory_ops: [
          {
            op: 'upsert',
            category: 'infra',
            key: 'staging-host',
            content: 'Always run smoke checks before promoting staging.',
            salience: 0.9,
          },
        ],
        user_profile_ops: [],
        skill_proposals: [
          {
            action: 'create',
            name: 'deploy-smoke',
            description: 'Staging smoke test skill',
            rationale: 'Repeated 3 times',
            content: '# Deploy Smoke\n1. Run healthcheck\n',
          },
        ],
        rule_proposals: [],
      });

      const paths = getBotPaths('gov-bot', home);
      // Memory auto-applied
      expect(readFileSync(paths.memoryFile, 'utf8')).toContain('staging-host');

      // Skill is still pending approval
      const skillFile = join(paths.skillsDir, 'deploy-smoke', 'SKILL.md');
      expect(existsSync(skillFile)).toBe(false);

      const store = sessionStore.getStore('gov-bot');
      const pending = store.listProposals('pending');
      expect(pending).toHaveLength(1);

      // Approve proposal
      const applied = pm.applyProposal('gov-bot', pending[0].id, store);
      expect(applied.status).toBe('applied');
      expect(applied.gitCommit).toBeTruthy();
      expect(existsSync(skillFile)).toBe(true);

      // Rollback 1 step removes the newly added skill
      new GitVersioner('gov-bot', home).rollback(1);
      expect(existsSync(skillFile)).toBe(false);
    } finally {
      engine.stop();
      sessionStore.closeAll();
    }
  });

  it('auto-applies skills immediately when skillGovernance is auto', async () => {
    const home = makeTempHome();
    new BotRegistry(home).createBot({ id: 'auto-bot', skillGovernance: 'auto' });
    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const engine = new EvolutionEngine({ customHome: home, sessionStore, channelManager });

    try {
      await engine.applyReflectionOutput('auto-bot', {
        summary: 'Auto skill',
        memory_ops: [],
        user_profile_ops: [],
        skill_proposals: [
          {
            action: 'create',
            name: 'auto-skill',
            description: 'Auto',
            rationale: 'Fast mode',
            content: '# Auto Skill\n',
          },
        ],
        rule_proposals: [],
      });

      const paths = getBotPaths('auto-bot', home);
      expect(existsSync(join(paths.skillsDir, 'auto-skill', 'SKILL.md'))).toBe(true);
    } finally {
      engine.stop();
      sessionStore.closeAll();
    }
  });
});
