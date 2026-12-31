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

  it('includes full existing memory keys index and durable/in-place guardrails in reflection prompt', () => {
    const prompt = buildReflectionPrompt({
      botName: 'Demo',
      botId: 'demo',
      configuredLanguage: 'auto',
      existingSkills: [],
      existingMemoryNotes: [
        { scope: 'memory', category: 'project', key: 'agy_bot_repository' },
        { scope: 'user', category: 'preference', key: 'preferred_language' },
      ],
      userMd: '# USER',
      memoryMd: 'x'.repeat(8000) + '\nTAIL_SENTINEL',
      recentMessages: [{ role: 'user', content: '更新 agy-bot 现状' }],
    });
    expect(prompt).toContain('DURABLE FACTS ONLY — SKIP VOLATILE & EPHEMERAL DATA');
    expect(prompt).toContain('UPDATE IN PLACE — NEVER FORK DUPLICATE KEYS');
    expect(prompt).toContain('- [memory/project] agy_bot_repository');
    expect(prompt).toContain('- [user/preference] preferred_language');
    // MEMORY.md is capped at 6000 chars so the tail is truncated, while the key index stays complete
    expect(prompt).not.toContain('TAIL_SENTINEL');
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

  it('deduplicates repeated rule proposals across different slugs and passes rules/watermark to reflection prompt', async () => {
    const home = makeTempHome();
    new BotRegistry(home).createBot({ id: 'dedup-bot', skillGovernance: 'approval' });
    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const pm = new ProposalManager(home);

    try {
      const store = sessionStore.getStore('dedup-bot');

      // 1. First rule proposal succeeds
      const first = pm.createOrApplyProposal({
        botId: 'dedup-bot',
        targetType: 'rule_update',
        targetName: 'agy-bot-self-restart-delay',
        rationale: '在对话中安排 8 秒延迟重启 agy-bot.service 导致飞书流式回复卡片未吐完即被中断。',
        fullContent:
          '需要重启 agy-bot.service 加载新版本时，若当前仍在通过飞书流式回复用户，禁止使用过短延迟（如 8s），应至少预留 25 秒延迟缓冲再重启。',
        store,
      });
      expect(first.skipped).toBeUndefined();
      expect(first.proposal).not.toBeNull();

      // 2. Near-duplicate under a different slug while still pending -> blocked
      const secondPending = pm.createOrApplyProposal({
        botId: 'dedup-bot',
        targetType: 'rule_update',
        targetName: 'graceful_self_restart_delay',
        rationale: '回复末尾仅预留 8 秒延迟重启 agy-bot.service，导致飞书流式卡片尚未吐完即被中断。',
        fullContent:
          '在飞书流式回复未结束前重启 agy-bot.service，禁止使用 8 秒等过短延迟，必须至少预留 25 秒延迟缓冲确保完整送达后再重启。',
        store,
      });
      expect(secondPending.skipped).toBe(true);
      expect(secondPending.proposal).toBeNull();
      expect(secondPending.skipReason).toContain('duplicate_pending');

      // 3. Approve first proposal -> third variant under yet another slug is still blocked
      pm.applyProposal('dedup-bot', first.proposal!.id, store);
      const thirdAfterApplied = pm.createOrApplyProposal({
        botId: 'dedup-bot',
        targetType: 'rule_update',
        targetName: 'agy-bot-deferred-restart',
        rationale: '在飞书流式回复未结束前使用 8 秒延迟重启 agy-bot.service 会导致卡片输出被截断，提高到 25 秒可完整送达。',
        fullContent:
          '需要重启 agy-bot.service 加载新版本时，若当前仍在通过飞书等流式渠道回复用户，禁止立即重启或使用 8s 延迟，应使用至少 25 秒延迟确保回复送达。',
        store,
      });
      expect(thirdAfterApplied.skipped).toBe(true);
      expect(thirdAfterApplied.proposal).toBeNull();

      // 4. Completely unrelated rule is NOT blocked
      const unrelated = pm.createOrApplyProposal({
        botId: 'dedup-bot',
        targetType: 'rule_update',
        targetName: 'sql-migration-safety',
        rationale: '修改数据库表结构时应先检查列是否已存在再执行 ALTER TABLE。',
        fullContent: '执行 SQLite schema 变更时必须先查 PRAGMA table_info，避免重复 ADD COLUMN 报错。',
        store,
      });
      expect(unrelated.skipped).toBeUndefined();
      expect(unrelated.proposal).not.toBeNull();

      // 5. Rejecting a proposal blocks re-proposing the same idea
      pm.rejectProposal('dedup-bot', unrelated.proposal!.id, store);
      const retryRejected = pm.createOrApplyProposal({
        botId: 'dedup-bot',
        targetType: 'rule_update',
        targetName: 'sqlite-alter-guard',
        rationale: '修改数据库表结构时应先检查列是否已存在再执行 ALTER TABLE。',
        fullContent: '执行 SQLite schema 变更时必须先查 PRAGMA table_info，避免重复 ADD COLUMN 报错。',
        store,
      });
      expect(retryRejected.skipped).toBe(true);
      expect(retryRejected.skipReason).toContain('recently_rejected');

      // 6. Reflection prompt includes existingRules, recentProposals, and [ALREADY_REFLECTED]/[NEW] markers
      store.appendMessage({ sessionId: 'sess_1', role: 'user', content: '旧消息内容' });
      store.appendMessage({ sessionId: 'sess_1', role: 'assistant', content: '旧回复内容' });
      const capturedPrompts: string[] = [];
      const engine = new EvolutionEngine({
        customHome: home,
        sessionStore,
        channelManager,
        runHeadless: async (opts) => {
          capturedPrompts.push(opts.prompt);
          return {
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
          };
        },
      });
      try {
        await engine.runReflection('dedup-bot');
        expect(capturedPrompts[0]).toContain('agy-bot-self-restart-delay');
        expect(capturedPrompts[0]).toContain('Recent Proposals');
        expect(Number(store.getKv('last_reflected_message_id'))).toBeGreaterThan(0);

        store.appendMessage({ sessionId: 'sess_1', role: 'user', content: '新消息内容' });
        await engine.runReflection('dedup-bot');
        expect(capturedPrompts[1]).toContain('[ALREADY_REFLECTED]');
        expect(capturedPrompts[1]).toContain('[NEW]');
      } finally {
        engine.stop();
      }
    } finally {
      sessionStore.closeAll();
    }
  });
});
