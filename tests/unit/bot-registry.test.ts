import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BotRegistry } from '../../src/bots/bot-registry.js';
import { GitVersioner } from '../../src/bots/git-versioner.js';
import { SharedPoolManager } from '../../src/bots/shared-pool.js';
import { WorkspaceSync, resolveHermesMcpServerCommand } from '../../src/bots/workspace-sync.js';
import { getBotPaths } from '../../src/config/paths.js';
import { ensureDir } from '../../src/config/store.js';

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bot-unit-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('BotRegistry & Isolation', () => {
  it('creates isolated bot directories with SOUL/USER/MEMORY and git repo', () => {
    const home = makeTempHome();
    const registry = new BotRegistry(home);

    const botA = registry.createBot({ id: 'alpha', name: 'Alpha Bot', description: 'Code helper' });
    const botB = registry.createBot({ id: 'beta', name: 'Beta Bot' });

    expect(botA.isolation.includeDefaultCustomizations).toBe(false);
    expect(botA.isolation.shieldHostGeminiConfig).toBe(true);
    expect(registry.listBots().map((b) => b.id)).toEqual(['alpha', 'beta']);

    const pathsA = getBotPaths('alpha', home);
    const pathsB = getBotPaths('beta', home);
    expect(existsSync(pathsA.soulFile)).toBe(true);
    expect(existsSync(pathsA.userFile)).toBe(true);
    expect(existsSync(pathsA.memoryFile)).toBe(true);
    expect(existsSync(join(pathsA.rootDir, '.git'))).toBe(true);
    expect(pathsA.workspaceDir).not.toBe(pathsB.workspaceDir);
  });

  it('mounts shared pool skills/rules/mcp selectively via allowlist', () => {
    const home = makeTempHome();
    const pool = new SharedPoolManager(home);
    const registry = new BotRegistry(home);

    const srcSkillDir = mkdtempSync(join(tmpdir(), 'agy-skill-src-'));
    tempDirs.push(srcSkillDir);
    writeFileSync(join(srcSkillDir, 'SKILL.md'), '---\nname: shared-x\ndescription: x\n---\n# X\n', 'utf8');
    pool.addSkill(srcSkillDir, 'shared-x');

    const srcRuleFile = join(srcSkillDir, 'strict-ts.md');
    writeFileSync(srcRuleFile, '# Strict TS\n', 'utf8');
    pool.addRule(srcRuleFile);

    pool.addMcpServer('github-pool', { command: 'echo', args: ['hi'], env: {} });

    registry.createBot({ id: 'worker-1' });
    registry.createBot({ id: 'worker-2' });
    registry.mountSharedAssets('worker-1', {
      skills: ['shared-x'],
      rules: ['strict-ts.md'],
      mcp: ['github-pool'],
    });

    const paths1 = getBotPaths('worker-1', home);
    const paths2 = getBotPaths('worker-2', home);

    const skills1 = JSON.parse(readFileSync(paths1.skillsManifestFile, 'utf8'));
    const skills2 = JSON.parse(readFileSync(paths2.skillsManifestFile, 'utf8'));
    expect(skills1.entries).toHaveLength(1);
    expect(skills1.entries[0].include_only).toEqual(['shared-x']);
    expect(skills2.entries).toEqual([]);

    const mcps1 = new WorkspaceSync(home).buildAcpMcpServers(registry.getBot('worker-1'));
    const mcps2 = new WorkspaceSync(home).buildAcpMcpServers(registry.getBot('worker-2'));
    expect(mcps1.map((m) => m.name)).toEqual(['hermes-memory', 'github-pool']);
    expect(mcps2.map((m) => m.name)).toEqual(['hermes-memory']);

    const hermesCmd = resolveHermesMcpServerCommand();
    expect(hermesCmd.command).toBe(process.execPath);
    expect(hermesCmd.args[0]).toMatch(/hermes-mcp-server\.js$/);
    expect(existsSync(hermesCmd.args[0])).toBe(true);
  });

  it('snapshots and rolls back bot workspace changes via GitVersioner', () => {
    const home = makeTempHome();
    const registry = new BotRegistry(home);
    registry.createBot({ id: 'evo-bot' });
    const paths = getBotPaths('evo-bot', home);
    const git = new GitVersioner('evo-bot', home);

    const skillDir = join(paths.skillsDir, 'custom-skill');
    ensureDir(skillDir);
    writeFileSync(join(skillDir, 'SKILL.md'), 'v1', 'utf8');
    const sha1 = git.snapshot('[skill] add v1');
    expect(sha1).toBeTruthy();

    writeFileSync(join(skillDir, 'SKILL.md'), 'v2', 'utf8');
    git.snapshot('[skill] update v2');
    expect(readFileSync(join(skillDir, 'SKILL.md'), 'utf8')).toBe('v2');

    git.rollback(1);
    expect(readFileSync(join(skillDir, 'SKILL.md'), 'utf8')).toBe('v1');
  });
});
