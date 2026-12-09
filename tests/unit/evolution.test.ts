import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BotRegistry } from '../../src/bots/bot-registry.js';
import { GitVersioner } from '../../src/bots/git-versioner.js';
import { getBotPaths } from '../../src/config/paths.js';
import { BotConfigSchema } from '../../src/config/schema.js';
import {
  buildReflectionPrompt,
  detectDominantUserLanguage,
  EvolutionEngine,
  resolveReflectionModel,
} from '../../src/evolution/evolution-engine.js';
import { ProposalManager } from '../../src/evolution/proposal-manager.js';
import { composeSystemPromptAppend } from '../../src/runtime/prompt-composer.js';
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

  it('defaults evolution.language to auto and preserves explicit overrides', () => {
    const defaultParsed = BotConfigSchema.parse({ id: 'lang-default', name: 'Lang Default' });
    expect(defaultParsed.evolution.language).toBe('auto');

    const zhParsed = BotConfigSchema.parse({
      id: 'lang-zh',
      name: 'Lang Zh',
      evolution: { language: 'zh-CN' },
    });
    expect(zhParsed.evolution.language).toBe('zh-CN');

    const enParsed = BotConfigSchema.parse({
      id: 'lang-en',
      name: 'Lang En',
      evolution: { language: 'en' },
    });
    expect(enParsed.evolution.language).toBe('en');
  });

  it('detects dominant user language while ignoring assistant turns, commands, and code', () => {
    expect(
      detectDominantUserLanguage([
        { role: 'user', content: '给 agy-bot 项目加一个 /usage 命令，查看 session/prompt 超时' },
      ]),
    ).toBe('Chinese (简体中文)');

    expect(detectDominantUserLanguage([{ role: 'user', content: '要' }])).toBe(
      'Chinese (简体中文)',
    );

    expect(
      detectDominantUserLanguage([
        { role: 'user', content: 'Please add a /usage command to agy-bot' },
      ]),
    ).toBe('English');

    expect(
      detectDominantUserLanguage([
        { role: 'user', content: "Rename the card label '订阅额度' to Quota" },
      ]),
    ).toBe('English');

    expect(
      detectDominantUserLanguage([
        { role: 'user', content: '新しいルールを追加してください' },
      ]),
    ).toBe('Japanese (日本語)');

    expect(
      detectDominantUserLanguage([
        { role: 'user', content: '새로운 규칙을 추가해 주세요' },
      ]),
    ).toBe('Korean (한국어)');

    expect(
      detectDominantUserLanguage([
        { role: 'assistant', content: '这是一段很长的中文助手回复，但应当被忽略。' },
        { role: 'user', content: '/usage' },
        { role: 'user', content: '/status' },
      ]),
    ).toBeNull();
  });

  it('builds reflection and system prompts honoring auto detection, USER.md, and explicit overrides', () => {
    const zhAutoPrompt = buildReflectionPrompt({
      botName: 'Demo',
      botId: 'demo',
      configuredLanguage: 'auto',
      existingSkills: [],
      userMd: '# USER',
      memoryMd: '# MEMORY',
      recentMessages: [{ role: 'user', content: '帮我加一个查看订阅额度的命令' }],
    });
    expect(zhAutoPrompt).toContain('Chinese (简体中文)');
    expect(zhAutoPrompt).toContain('USER.md');

    const enAutoPrompt = buildReflectionPrompt({
      botName: 'Demo',
      botId: 'demo',
      configuredLanguage: 'auto',
      existingSkills: [],
      userMd: '# USER',
      memoryMd: '# MEMORY',
      recentMessages: [{ role: 'user', content: 'Please add a /usage command for subscription quota' }],
    });
    expect(enAutoPrompt).toContain('English');
    expect(enAutoPrompt).toContain('USER.md');

    const explicitEnPrompt = buildReflectionPrompt({
      botName: 'Demo',
      botId: 'demo',
      configuredLanguage: 'en',
      existingSkills: [],
      userMd: '# USER',
      memoryMd: '# MEMORY',
      recentMessages: [{ role: 'user', content: '帮我加一个查看订阅额度的命令' }],
    });
    expect(explicitEnPrompt).toContain('explicitly configured');
    expect(explicitEnPrompt).toContain('in en.');

    const explicitZhPrompt = buildReflectionPrompt({
      botName: 'Demo',
      botId: 'demo',
      configuredLanguage: 'zh-CN',
      existingSkills: [],
      userMd: '# USER',
      memoryMd: '# MEMORY',
      recentMessages: [{ role: 'user', content: 'Please add a /usage command' }],
    });
    expect(explicitZhPrompt).toContain('explicitly configured');
    expect(explicitZhPrompt).toContain('in zh-CN.');

    const home = makeTempHome();
    const registry = new BotRegistry(home);
    registry.createBot({ id: 'prompt-bot', name: 'Prompt Bot' });

    const autoSystemAppend = composeSystemPromptAppend('prompt-bot', { customHome: home });
    expect(autoSystemAppend).toContain('follow any explicit language preference in USER.md');
    expect(autoSystemAppend).toContain('match the language the user uses in the conversation');

    registry.updateBot('prompt-bot', (bot) => ({
      ...bot,
      evolution: { ...bot.evolution, language: 'ja' },
    }));
    const jaSystemAppend = composeSystemPromptAppend('prompt-bot', { customHome: home });
    expect(jaSystemAppend).toContain('in ja');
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

  it('defaults evolution.reflectionModel to auto, trims overrides, and resolves model fallback', () => {
    const defaultParsed = BotConfigSchema.parse({ id: 'refl-default', name: 'Refl Default' });
    expect(defaultParsed.evolution.reflectionModel).toBe('auto');

    const trimmedParsed = BotConfigSchema.parse({
      id: 'refl-trimmed',
      name: 'Refl Trimmed',
      runtime: { defaultModel: 'gemini-pro-orchestrator-neon' },
      evolution: { reflectionModel: '  gemini-4-hydrogen-medium  ' },
    });
    expect(trimmedParsed.evolution.reflectionModel).toBe('gemini-4-hydrogen-medium');

    expect(() =>
      BotConfigSchema.parse({
        id: 'refl-blank',
        name: 'Refl Blank',
        evolution: { reflectionModel: '   ' },
      }),
    ).toThrow();

    expect(
      resolveReflectionModel({
        runtime: { ...defaultParsed.runtime, defaultModel: 'gemini-pro-orchestrator-neon' },
        evolution: { ...defaultParsed.evolution, reflectionModel: 'auto' },
      }),
    ).toBe('gemini-pro-orchestrator-neon');

    expect(
      resolveReflectionModel({
        runtime: { ...defaultParsed.runtime, defaultModel: 'gemini-pro-orchestrator-neon' },
        evolution: { ...defaultParsed.evolution, reflectionModel: 'AUTO' },
      }),
    ).toBe('gemini-pro-orchestrator-neon');

    expect(
      resolveReflectionModel({
        runtime: { ...defaultParsed.runtime, defaultModel: undefined },
        evolution: { ...defaultParsed.evolution, reflectionModel: 'auto' },
      }),
    ).toBeUndefined();

    expect(
      resolveReflectionModel({
        runtime: { ...defaultParsed.runtime, defaultModel: '   ' },
        evolution: { ...defaultParsed.evolution, reflectionModel: 'auto' },
      }),
    ).toBeUndefined();

    expect(resolveReflectionModel(trimmedParsed)).toBe('gemini-4-hydrogen-medium');
  });

  it('passes configured reflectionModel (or defaultModel fallback for auto) to runHeadless', async () => {
    const home = makeTempHome();
    const registry = new BotRegistry(home);
    registry.createBot({
      id: 'refl-bot',
      name: 'Refl Bot',
      defaultModel: 'gemini-pro-orchestrator-neon',
    });
    registry.updateBot('refl-bot', (bot) => ({
      ...bot,
      evolution: { ...bot.evolution, reflectionModel: 'gemini-4-hydrogen-medium' },
    }));

    const sessionStore = new SessionStore(home);
    sessionStore.getStore('refl-bot').appendMessage({
      sessionId: 's1',
      role: 'user',
      content: '测试后台反思模型',
    });

    const channelManager = new ChannelManager();
    const runHeadlessSpy = vi.fn(async () => ({
      conversation_id: 'c1',
      status: 'SUCCESS',
      response: '{}',
      structured_output: {
        summary: 'ok',
        memory_ops: [],
        user_profile_ops: [],
        skill_proposals: [],
        rule_proposals: [],
      },
    }));

    const engine = new EvolutionEngine({
      customHome: home,
      sessionStore,
      channelManager,
      runHeadless: runHeadlessSpy,
    });

    try {
      await engine.runReflection('refl-bot');
      expect(runHeadlessSpy).toHaveBeenCalledTimes(1);
      expect(runHeadlessSpy.mock.calls[0]?.[0]).toMatchObject({
        botId: 'refl-bot',
        model: 'gemini-4-hydrogen-medium',
      });

      registry.updateBot('refl-bot', (bot) => ({
        ...bot,
        evolution: { ...bot.evolution, reflectionModel: 'auto' },
      }));

      await engine.runReflection('refl-bot');
      expect(runHeadlessSpy).toHaveBeenCalledTimes(2);
      expect(runHeadlessSpy.mock.calls[1]?.[0]).toMatchObject({
        botId: 'refl-bot',
        model: 'gemini-pro-orchestrator-neon',
      });
    } finally {
      engine.stop();
      sessionStore.closeAll();
    }
  });
});
