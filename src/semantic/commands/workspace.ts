import { existsSync, readdirSync } from 'node:fs';
import { BotRegistry } from '../../bots/bot-registry.js';
import { GitVersioner } from '../../bots/git-versioner.js';
import { auditBotSkills, formatSkillAuditMarkdown } from '../../bots/skill-auditor.js';
import { getBotPaths } from '../../config/paths.js';
import {
  analyzeMemoryHealth,
  formatMemoryHealthMarkdown,
} from '../../evolution/memory-consolidator.js';
import type { ChannelAdapter } from '../channel-adapter.js';
import type { DeliveryTarget } from '../types.js';
import type { CommandHandlerContext } from './types.js';

export async function handleMemoryCommand(
  ctx: CommandHandlerContext,
  adapter: ChannelAdapter,
  target: DeliveryTarget,
  args: string,
): Promise<void> {
  const botId = adapter.botId;
  const store = ctx.deps.sessionStore.getStore(botId);
  const trimmedArgs = args.trim();
  const lowerArgs = trimmedArgs.toLowerCase();

  if (lowerArgs === 'stats' || lowerArgs === 'health') {
    const report = analyzeMemoryHealth(botId, store, { customHome: ctx.deps.customHome });
    await adapter.sendStatusCard(
      target,
      `🧠 长期记忆健康度 · ${report.botName}`,
      formatMemoryHealthMarkdown(report),
    );
    return;
  }

  if (lowerArgs === 'compact' || lowerArgs.startsWith('compact ')) {
    if (!ctx.deps.onMemoryCompactRequested) {
      await adapter.sendText(target, 'ℹ️ 当前未启用记忆整理引擎。');
      return;
    }
    const tokens = lowerArgs.split(/\s+/).slice(1);
    const dryRun = tokens.includes('--dry-run') || tokens.includes('dry-run');
    const force = tokens.includes('--force') || tokens.includes('force');
    await adapter.sendText(
      target,
      dryRun
        ? '🧠 正在预演长期记忆去重合并（Dry-Run，不会修改数据）…'
        : '🧠 正在执行长期记忆去重合并与瘦身，请稍候…',
    );
    try {
      const { markdown } = await ctx.deps.onMemoryCompactRequested(botId, {
        dryRun,
        force,
      });
      await adapter.sendStatusCard(
        target,
        dryRun ? '长期记忆整理预演' : '长期记忆整理完成',
        markdown,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await adapter.sendText(target, `❌ 记忆整理失败：${msg}`);
    }
    return;
  }

  const notes = trimmedArgs
    ? store.searchMemoryNotes(trimmedArgs, 10)
    : store.listMemoryNotes().slice(0, 12);
  if (notes.length === 0) {
    await adapter.sendText(
      target,
      trimmedArgs ? `未找到匹配「${trimmedArgs}」的记忆条目。` : '当前 Bot 尚无长期记忆条目。',
    );
    return;
  }
  const lines = notes
    .map(
      (n) =>
        `- **[${n.scope}/${n.category}] ${n.key}** (权重 ${n.salience.toFixed(2)}): ${n.content}`,
    )
    .join('\n');
  const footer = trimmedArgs
    ? ''
    : '\n\n_提示：发送 `/memory stats` 查看容量健康度，`/memory compact [--dry-run]` 执行去重合并与瘦身。_';
  await adapter.sendStatusCard(
    target,
    trimmedArgs ? `记忆检索：${trimmedArgs}` : `长期记忆概览（共 ${notes.length} 条）`,
    `${lines}${footer}`,
  );
}

export async function handleSkillsCommand(
  ctx: CommandHandlerContext,
  adapter: ChannelAdapter,
  target: DeliveryTarget,
  args: string,
): Promise<void> {
  const botId = adapter.botId;
  const sub = args.trim().toLowerCase();
  const store = ctx.deps.sessionStore.getStore(botId);
  if (sub === 'audit' || sub === 'check') {
    const report = auditBotSkills(botId, store, { customHome: ctx.deps.customHome });
    await adapter.sendStatusCard(
      target,
      `🩺 技能健康体检 · ${report.botName}`,
      formatSkillAuditMarkdown(report),
    );
    return;
  }

  const bot = new BotRegistry(ctx.deps.customHome).getBot(botId);
  const paths = getBotPaths(botId, ctx.deps.customHome);
  const usageMap = new Map(store.listSkillUsage().map((u) => [u.skillName, u]));
  const formatSkillLine = (name: string) => {
    const u = usageMap.get(name);
    return u && u.callCount > 0 ? `- \`${name}\`（已调用 ${u.callCount} 次）` : `- \`${name}\``;
  };

  const localSkills = existsSync(paths.skillsDir)
    ? readdirSync(paths.skillsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && existsSync(`${paths.skillsDir}/${d.name}/SKILL.md`))
        .map((d) => d.name)
    : [];
  const mounted = bot.isolation.mountedSharedSkills;
  const md = [
    `**私有 / 自进化技能 (${localSkills.length})**:`,
    localSkills.length ? localSkills.map(formatSkillLine).join('\n') : '_暂无_',
    '',
    `**挂载公共池技能 (${mounted.length})**:`,
    mounted.length ? mounted.map(formatSkillLine).join('\n') : '_暂无_',
    '',
    '_提示：发送 `/skills audit` 可执行只读健康体检与调用统计分析。_',
  ].join('\n');
  await adapter.sendStatusCard(target, `Bot「${bot.name}」技能清单`, md);
}

export async function handleRollbackCommand(
  ctx: CommandHandlerContext,
  adapter: ChannelAdapter,
  target: DeliveryTarget,
  args: string,
): Promise<void> {
  const git = new GitVersioner(adapter.botId, ctx.deps.customHome);
  try {
    if (!args || args === 'log') {
      const commits = git.log(8);
      if (commits.length === 0) {
        await adapter.sendText(target, '暂无 Git 快照记录。');
        return;
      }
      const list = commits
        .map((c, i) => `${i}. \`${c.shortSha}\` ${c.message} (${c.date.slice(0, 16)})`)
        .join('\n');
      await adapter.sendStatusCard(
        target,
        '演化快照历史（发送 /rollback <序号或SHA> 回滚）',
        list,
      );
      return;
    }
    const { targetSha, commitSha } = git.rollback(args);
    await adapter.sendText(
      target,
      `⏪ 已回滚 Bot 状态至 \`${targetSha.slice(0, 7)}\`${commitSha ? `（新快照 \`${commitSha.slice(0, 7)}\`）` : ''}。\n建议发送 \`/new\` 以全新上下文加载回滚后的技能与记忆。`,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await adapter.sendText(target, `❌ 回滚失败：${msg}`);
  }
}
