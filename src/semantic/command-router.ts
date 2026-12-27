import { existsSync, readdirSync } from 'node:fs';
import { BotRegistry } from '../bots/bot-registry.js';
import { GitVersioner } from '../bots/git-versioner.js';
import { auditBotSkills, formatSkillAuditMarkdown } from '../bots/skill-auditor.js';
import { getBotPaths } from '../config/paths.js';
import type { BotConfig, QuotaAlertConfig } from '../config/schema.js';
import { ProposalManager } from '../evolution/proposal-manager.js';
import {
  analyzeMemoryHealth,
  formatMemoryHealthMarkdown,
  type MemoryCompactionResult,
} from '../evolution/memory-consolidator.js';
import type { CronJobType, EvolutionProposalRecord, TaskRunRecord } from '../memory/sqlite-store.js';
import type { AcpConfigOption } from '../runtime/acp-protocol.js';
import type { BotRuntimePool } from '../runtime/bot-runtime-pool.js';
import {
  fetchAgyUsage,
  formatUsageMarkdown,
  type AgyUsageResult,
} from '../runtime/usage-fetcher.js';
import { formatScheduledTime } from '../scheduler/cron-expr.js';
import {
  formatCronJobListMarkdown,
  formatQuotaAlertConfigMarkdown,
  type SchedulerService,
} from '../scheduler/cron-service.js';
import type { ApprovalPolicyMode } from './approval-policy.js';
import type { BusyTurnDispatcher } from './busy-dispatcher.js';
import type { ChannelAdapter } from './channel-adapter.js';
import type { SessionStore } from './session-store.js';
import type { CardActionEvent, DeliveryTarget, InboundMessage, MenuState } from './types.js';

export interface CommandDependencies {
  customHome?: string;
  runtimePool: BotRuntimePool;
  sessionStore: SessionStore;
  dispatcher: BusyTurnDispatcher;
  scheduler?: SchedulerService;
  onCompactRequested?: (botId: string, target: DeliveryTarget) => Promise<void>;
  onEvolveRequested?: (botId: string, target: DeliveryTarget) => Promise<string>;
  onMemoryCompactRequested?: (
    botId: string,
    opts?: { dryRun?: boolean; force?: boolean },
  ) => Promise<{ result: MemoryCompactionResult; markdown: string }>;
  onCancelTask?: (botId: string, taskId: string) => Promise<boolean> | boolean;
  fetchUsage?: (botId: string) => Promise<AgyUsageResult>;
}

export interface ParsedSlashCommand {
  name: string;
  args: string;
}

const BYPASS_COMMANDS = new Set([
  'm',
  'menu',
  'stop',
  'x',
  'steer',
  'status',
  's',
  'usage',
  'u',
  'help',
  'h',
  'permission',
  'mode',
  'approval',
  'turbo',
  'smart',
  'model',
  'effort',
  'history',
  'memory',
  'skills',
  'rollback',
  'evo',
  'more',
  'next',
  'wx',
  'cron',
  'quota',
  'tasks',
]);

export interface ParsedCronAddInput {
  schedule: string;
  prompt: string;
  jobType: CronJobType;
  model?: string;
  name?: string;
  timezone?: string;
  preflightCmd?: string;
  silentToken?: string;
}

export function parseCronAddArgs(rawArgs: string): ParsedCronAddInput {
  let rest = rawArgs.trim();
  if (!rest) {
    throw new Error(
      '用法：`/cron add <5段cron或@daily> [--type=prompt|text|usage] [--model=<模型>] [--name=<名称>] [--tz=<时区>] <任务内容>`',
    );
  }

  let schedule = '';
  if (rest.startsWith('"') || rest.startsWith("'")) {
    const quote = rest[0];
    const closeIdx = rest.indexOf(quote, 1);
    if (closeIdx === -1) {
      throw new Error('Cron 表达式引号未闭合。');
    }
    schedule = rest.slice(1, closeIdx).trim();
    rest = rest.slice(closeIdx + 1).trim();
  } else if (rest.startsWith('@')) {
    const m = /^(@\S+)(?:\s+([\s\S]*))?$/.exec(rest);
    if (!m) throw new Error('无效的 Cron 快捷表达式。');
    schedule = m[1];
    rest = (m[2] ?? '').trim();
  } else {
    const m = /^(\S+\s+\S+\s+\S+\s+\S+\s+\S+)(?:\s+([\s\S]*))?$/.exec(rest);
    if (!m) {
      throw new Error(
        'Cron 表达式需为 5 段（分 时 日 月 周，如 `0 9 * * *`）或快捷别名（`@hourly`/`@daily`/`@weekly`）。',
      );
    }
    schedule = m[1];
    rest = (m[2] ?? '').trim();
  }

  let jobType: CronJobType = 'prompt';
  let model: string | undefined;
  let name: string | undefined;
  let timezone: string | undefined;
  let preflightCmd: string | undefined;
  let silentToken: string | undefined;

  while (rest.startsWith('--')) {
    const flagMatch =
      /^--([a-zA-Z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|(\S+))|\s+(?:"([^"]*)"|'([^']*)'|(\S+)))?(?:\s+([\s\S]*))?$/.exec(
        rest,
      );
    if (!flagMatch) break;
    const key = flagMatch[1].toLowerCase();
    const val =
      flagMatch[2] ??
      flagMatch[3] ??
      flagMatch[4] ??
      flagMatch[5] ??
      flagMatch[6] ??
      flagMatch[7] ??
      '';
    const nextRest = (flagMatch[8] ?? '').trim();

    if (key === 'type') {
      const normalized = val.toLowerCase();
      if (normalized === 'usage' || normalized === 'usage_report') {
        jobType = 'usage_report';
      } else if (normalized === 'text') {
        jobType = 'text';
      } else if (normalized === 'prompt') {
        jobType = 'prompt';
      } else {
        throw new Error(`不支持的任务类型 \`${val}\`，可选：prompt、text、usage`);
      }
      rest = nextRest;
      continue;
    }
    if (key === 'model') {
      if (!val) throw new Error('`--model` 需要指定模型名称。');
      model = val;
      rest = nextRest;
      continue;
    }
    if (key === 'name') {
      if (!val) throw new Error('`--name` 需要指定任务名称。');
      name = val;
      rest = nextRest;
      continue;
    }
    if (key === 'tz' || key === 'timezone') {
      if (!val) throw new Error('`--tz` 需要指定 IANA 时区（如 Asia/Shanghai 或 auto）。');
      timezone = val;
      rest = nextRest;
      continue;
    }
    if (key === 'preflight') {
      if (!val) throw new Error('`--preflight` 需要指定预检命令。');
      preflightCmd = val;
      rest = nextRest;
      continue;
    }
    if (key === 'silent' || key === 'silent-token') {
      if (!val) throw new Error('`--silent` 需要指定静默标记（如 [NO_ALERT]）。');
      silentToken = val;
      rest = nextRest;
      continue;
    }
    break;
  }

  return {
    schedule,
    prompt: rest,
    jobType,
    model,
    name,
    timezone,
    preflightCmd,
    silentToken,
  };
}

export function parseQuotaSetArgs(rawArgs: string): Partial<QuotaAlertConfig> {
  const patch: Partial<QuotaAlertConfig> = {};
  const tokens = rawArgs.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) {
    throw new Error(
      '用法：`/quota set low=20 critical=10 prereset=24 minpct=30 interval=30 windows=weekly,5h`',
    );
  }

  for (const token of tokens) {
    const eqIdx = token.indexOf('=');
    if (eqIdx === -1) {
      throw new Error(`无法解析参数 \`${token}\`，请使用 \`key=value\` 格式。`);
    }
    const key = token.slice(0, eqIdx).trim().toLowerCase();
    const val = token.slice(eqIdx + 1).trim();

    if (key === 'low') {
      const n = Number(val);
      if (!Number.isInteger(n) || n < 1 || n > 95) {
        throw new Error('`low` 需为 1–95 的整数百分比。');
      }
      patch.lowThresholdPct = n;
    } else if (key === 'critical') {
      const n = Number(val);
      if (!Number.isInteger(n) || n < 1 || n > 90) {
        throw new Error('`critical` 需为 1–90 的整数百分比。');
      }
      patch.criticalThresholdPct = n;
    } else if (key === 'prereset' || key === 'preresethours') {
      const n = Number(val);
      if (!Number.isInteger(n) || n < 0 || n > 168) {
        throw new Error('`prereset` 需为 0–168 的整数小时（0 表示关闭）。');
      }
      patch.preResetHours = n;
    } else if (key === 'minpct' || key === 'preresetminpct') {
      const n = Number(val);
      if (!Number.isInteger(n) || n < 1 || n > 100) {
        throw new Error('`minpct` 需为 1–100 的整数百分比。');
      }
      patch.preResetMinRemainingPct = n;
    } else if (key === 'interval') {
      const n = Number(val);
      if (!Number.isInteger(n) || n < 5 || n > 1440) {
        throw new Error('`interval` 需为 5–1440 的整数分钟。');
      }
      patch.checkIntervalMinutes = n;
    } else if (key === 'windows') {
      const list = val
        .split(',')
        .map((w) => w.trim().toLowerCase())
        .filter(Boolean);
      const valid = list.filter((w): w is 'weekly' | '5h' => w === 'weekly' || w === '5h');
      if (valid.length === 0 || valid.length !== list.length) {
        throw new Error('`windows` 仅支持 `weekly`、`5h` 或 `weekly,5h`。');
      }
      patch.monitorWindows = Array.from(new Set(valid));
    } else {
      throw new Error(
        `未知参数 \`${key}\`，支持：\`low\`、\`critical\`、\`prereset\`、\`minpct\`、\`interval\`、\`windows\``,
      );
    }
  }

  return patch;
}

export function parseSlashCommand(text: string): ParsedSlashCommand | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return null;
  const match = /^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) return null;
  return {
    name: match[1].toLowerCase(),
    args: (match[2] ?? '').trim(),
  };
}

export function isBypassCommand(text: string): boolean {
  const parsed = parseSlashCommand(text);
  return parsed !== null && BYPASS_COMMANDS.has(parsed.name);
}

export class CommandRouter {
  private readonly lastConfigOptions = new Map<string, AcpConfigOption[]>();
  private readonly usageInFlight = new Map<string, Promise<AgyUsageResult>>();
  private readonly usageCardRefreshing = new Set<string>();

  constructor(private readonly deps: CommandDependencies) {}

  cacheConfigOptions(chatKey: string, options?: AcpConfigOption[]): void {
    if (options && options.length > 0) {
      this.lastConfigOptions.set(chatKey, options);
    }
  }

  getCachedConfigOptions(chatKey: string): AcpConfigOption[] {
    return this.lastConfigOptions.get(chatKey) ?? [];
  }

  async handleTextCommand(
    adapter: ChannelAdapter,
    message: InboundMessage,
    ensureSession: (
      botId: string,
      target: DeliveryTarget,
      opts?: { forceNew?: boolean; title?: string },
    ) => Promise<{ sessionId: string; configOptions: AcpConfigOption[] }>,
  ): Promise<boolean> {
    const parsed = parseSlashCommand(message.text);
    if (!parsed) return false;

    const botId = adapter.botId;
    const target = message.target;

    switch (parsed.name) {
      case 'm':
      case 'menu': {
        const state = await this.buildMenuState(botId, target, ensureSession);
        await adapter.sendMenuCard(target, state);
        return true;
      }

      case 'new':
      case 'n': {
        if (this.deps.dispatcher.isBusy(target.chatKey)) {
          await adapter.sendText(target, '⚠️ 当前任务仍在运行中，请先发送 /stop 停止后再开启新会话。');
          return true;
        }
        const created = await ensureSession(botId, target, {
          forceNew: true,
          title: parsed.args || `IM ${new Date().toLocaleString('zh-CN')}`,
        });
        this.cacheConfigOptions(target.chatKey, created.configOptions);
        await adapter.sendText(
          target,
          `✨ 已开启新会话\nSession ID: \`${created.sessionId}\``,
        );
        return true;
      }

      case 'stop':
      case 'x': {
        const active = this.deps.dispatcher.cancelActiveTurn(target.chatKey);
        if (!active) {
          await adapter.sendText(target, '当前没有正在运行的任务。');
          return true;
        }
        const client = this.deps.runtimePool.getRunningClient(botId);
        if (client && active.sessionId) {
          await client.cancel(active.sessionId);
        }
        await adapter.sendText(target, '🛑 已发送停止信号，正在中止当前任务…');
        return true;
      }

      case 'steer': {
        if (!parsed.args) {
          await adapter.sendText(target, '用法：`/steer <补充或修正指令>`');
          return true;
        }
        const added = this.deps.dispatcher.addSteerInstruction(target.chatKey, parsed.args);
        if (added) {
          await adapter.sendText(target, `🧭 已记录补充指令，将在当前阶段结束后立即注入执行：\n> ${parsed.args}`);
        } else {
          await adapter.sendText(target, '当前没有运行中的任务，请直接发送消息。');
        }
        return true;
      }

      case 'model': {
        const fbMatch = /^fallback(?:\s+([\s\S]*))?$/i.exec(parsed.args.trim());
        if (fbMatch) {
          await this.handleModelFallbackCommand(adapter, target, fbMatch[1] ?? '');
          return true;
        }
        await this.handleConfigSwitch(adapter, target, 'model', parsed.args, ensureSession);
        return true;
      }

      case 'tasks': {
        await this.handleTasksCommand(adapter, target, parsed.args);
        return true;
      }

      case 'effort': {
        await this.handleConfigSwitch(adapter, target, 'thought_level', parsed.args, ensureSession);
        return true;
      }

      case 'permission':
      case 'mode': {
        if (['smart', 'turbo', 'strict'].includes(parsed.args.toLowerCase())) {
          await this.handleApprovalSwitch(adapter, target, parsed.args.toLowerCase());
        } else {
          await this.handleConfigSwitch(adapter, target, 'mode', parsed.args, ensureSession);
        }
        return true;
      }

      case 'approval': {
        await this.handleApprovalSwitch(adapter, target, parsed.args);
        return true;
      }

      case 'turbo': {
        await this.handleApprovalSwitch(adapter, target, 'turbo');
        return true;
      }

      case 'smart': {
        await this.handleApprovalSwitch(adapter, target, 'smart');
        return true;
      }

      case 'history': {
        if (message.chatType !== 'p2p') {
          await adapter.sendText(target, '🔒 为保护隐私，`/history` 仅支持在私聊中使用。');
          return true;
        }
        const sess = this.deps.sessionStore.getSession(botId, target.chatKey);
        if (!sess) {
          await adapter.sendText(target, '当前聊天尚未建立会话记录。');
          return true;
        }
        const rawN = parsed.args ? Number(parsed.args) : 3;
        const limit = Number.isInteger(rawN) && rawN > 0 ? Math.min(rawN, 5) : 3;
        const msgs = this.deps.sessionStore.getStore(botId).getRecentMessages(sess.agySessionId, limit);
        if (msgs.length === 0) {
          await adapter.sendText(target, '暂无历史消息。');
          return true;
        }
        const formatted = msgs
          .map((m, idx) => {
            const label = m.role === 'user' ? '👤 用户' : '🤖 助手';
            const preview = m.content.length > 500 ? `${m.content.slice(0, 500)}…` : m.content;
            return `${idx + 1}. **${label}**\n${preview}`;
          })
          .join('\n\n');
        await adapter.sendStatusCard(target, `最近 ${msgs.length} 条历史消息`, formatted);
        return true;
      }

      case 'compact': {
        if (this.deps.dispatcher.isBusy(target.chatKey)) {
          await adapter.sendText(target, '⚠️ 当前任务运行中，请等待完成或先 /stop 后再压缩上下文。');
          return true;
        }
        if (this.deps.onCompactRequested) {
          await this.deps.onCompactRequested(botId, target);
        } else {
          await adapter.sendText(target, 'ℹ️ 当前未启用会话压缩处理器。');
        }
        return true;
      }

      case 'memory': {
        const store = this.deps.sessionStore.getStore(botId);
        const trimmedArgs = parsed.args.trim();
        const lowerArgs = trimmedArgs.toLowerCase();

        if (lowerArgs === 'stats' || lowerArgs === 'health') {
          const report = analyzeMemoryHealth(botId, store, { customHome: this.deps.customHome });
          await adapter.sendStatusCard(
            target,
            `🧠 长期记忆健康度 · ${report.botName}`,
            formatMemoryHealthMarkdown(report),
          );
          return true;
        }

        if (lowerArgs === 'compact' || lowerArgs.startsWith('compact ')) {
          if (!this.deps.onMemoryCompactRequested) {
            await adapter.sendText(target, 'ℹ️ 当前未启用记忆整理引擎。');
            return true;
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
            const { markdown } = await this.deps.onMemoryCompactRequested(botId, {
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
          return true;
        }

        const notes = trimmedArgs
          ? store.searchMemoryNotes(trimmedArgs, 10)
          : store.listMemoryNotes().slice(0, 12);
        if (notes.length === 0) {
          await adapter.sendText(
            target,
            trimmedArgs ? `未找到匹配「${trimmedArgs}」的记忆条目。` : '当前 Bot 尚无长期记忆条目。',
          );
          return true;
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
        return true;
      }

      case 'skills': {
        const sub = parsed.args.trim().toLowerCase();
        const store = this.deps.sessionStore.getStore(botId);
        if (sub === 'audit' || sub === 'check') {
          const report = auditBotSkills(botId, store, { customHome: this.deps.customHome });
          await adapter.sendStatusCard(
            target,
            `🩺 技能健康体检 · ${report.botName}`,
            formatSkillAuditMarkdown(report),
          );
          return true;
        }

        const bot = new BotRegistry(this.deps.customHome).getBot(botId);
        const paths = getBotPaths(botId, this.deps.customHome);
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
        return true;
      }

      case 'evolve': {
        if (!this.deps.onEvolveRequested) {
          await adapter.sendText(target, '自进化引擎尚未启用。');
          return true;
        }
        await adapter.sendText(target, '🧬 正在启动后台反思与自进化分析，请稍候…');
        const summary = await this.deps.onEvolveRequested(botId, target);
        await adapter.sendStatusCard(target, '自进化反思完成', summary);
        return true;
      }

      case 'evo': {
        await this.handleEvoCommand(adapter, target, parsed.args);
        return true;
      }

      case 'more':
      case 'next': {
        await adapter.sendText(
          target,
          '当前渠道暂不支持 /more 分页，或当前没有待续发的长回复内容。',
        );
        return true;
      }

      case 'wx': {
        await adapter.sendText(target, 'ℹ️ `/wx` 仅用于微信渠道的排版与交互设置。');
        return true;
      }

      case 'rollback': {
        const git = new GitVersioner(botId, this.deps.customHome);
        if (!parsed.args || parsed.args === 'log') {
          const commits = git.log(8);
          if (commits.length === 0) {
            await adapter.sendText(target, '暂无 Git 快照记录。');
            return true;
          }
          const list = commits
            .map((c, i) => `${i}. \`${c.shortSha}\` ${c.message} (${c.date.slice(0, 16)})`)
            .join('\n');
          await adapter.sendStatusCard(
            target,
            '演化快照历史（发送 /rollback <序号或SHA> 回滚）',
            list,
          );
          return true;
        }
        const { targetSha, commitSha } = git.rollback(parsed.args);
        await adapter.sendText(
          target,
          `⏪ 已回滚 Bot 状态至 \`${targetSha.slice(0, 7)}\`${commitSha ? `（新快照 \`${commitSha.slice(0, 7)}\`）` : ''}。\n建议发送 \`/new\` 以全新上下文加载回滚后的技能与记忆。`,
        );
        return true;
      }

      case 'status':
      case 's': {
        const bot = new BotRegistry(this.deps.customHome).getBot(botId);
        const sess = this.deps.sessionStore.getSession(botId, target.chatKey);
        const liveOpts = this.getCachedConfigOptions(target.chatKey);
        const modelVal =
          liveOpts.find((o) => o.id === 'model')?.currentValue ??
          sess?.model ??
          bot.runtime.defaultModel ??
          'default';
        const effortVal =
          liveOpts.find((o) => o.id === 'thought_level')?.currentValue ??
          sess?.effort ??
          bot.runtime.defaultEffort ??
          'default';
        const modeVal =
          liveOpts.find((o) => o.id === 'mode')?.currentValue ??
          sess?.mode ??
          bot.runtime.defaultMode;
        const reflectionModelRaw = bot.evolution.reflectionModel.trim();
        const reflectionModelVal =
          reflectionModelRaw.toLowerCase() === 'auto'
            ? `auto（跟随 ${bot.runtime.defaultModel ?? 'default'}）`
            : reflectionModelRaw;
        const store = this.deps.sessionStore.getStore(botId);
        const memCount = store.listMemoryNotes().length;
        const pendingProps = store.listProposals('pending').length;
        const statusInfo = adapter.getStatus();
        const busy = this.deps.dispatcher.isBusy(target.chatKey);
        const md = [
          `- **Bot**: ${bot.name} (\`${bot.id}\`)`,
          `- **渠道状态**: ${adapter.type} (${statusInfo.state})`,
          `- **当前会话**: ${sess ? `\`${sess.agySessionId}\`` : '_未创建_'}`,
          `- **模型 / 推理 / 模式**: \`${modelVal}\` / \`${effortVal}\` / \`${modeVal}\``,
          `- **后台反思模型**: \`${reflectionModelVal}\``,
          `- **审批策略**: \`${bot.runtime.approvalPolicy}\`（\`smart\` 智能放行读操作 / \`turbo\` 零审批 / \`strict\` 逐项审批）`,
          `- **任务状态**: ${busy ? '⏳ 执行中' : '🟢 空闲'}（排队 ${this.deps.dispatcher.queueDepth(target.chatKey)}）`,
          `- **长期记忆**: ${memCount} 条`,
          `- **待审批演化提案**: ${pendingProps} 个`,
        ].join('\n');
        await adapter.sendStatusCard(target, `状态面板 — ${bot.name}`, md);
        return true;
      }

      case 'usage':
      case 'u': {
        if (parsed.args.toLowerCase().startsWith('alert')) {
          const rest = parsed.args.slice(5).trim();
          await this.handleQuotaCommand(adapter, target, rest);
          return true;
        }
        try {
          const usage = await this.loadUsage(botId);
          if (adapter.sendUsageCard) {
            await adapter.sendUsageCard(target, usage);
          } else {
            await adapter.sendStatusCard(target, '订阅额度使用情况', formatUsageMarkdown(usage));
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          await adapter.sendText(target, `❌ 查询订阅额度失败：${msg}`);
        }
        return true;
      }

      case 'cron': {
        await this.handleCronCommand(adapter, target, parsed.args);
        return true;
      }

      case 'quota': {
        await this.handleQuotaCommand(adapter, target, parsed.args);
        return true;
      }

      case 'help':
      case 'h': {
        const md =
          adapter.type === 'weixin'
            ? [
                '**手机极简短命令**',
                '- `/m`：交互菜单与当前状态速览',
                '- `/u`：查看订阅额度与刷新时间',
                '- `/s`：查看 Bot 运行与渠道状态',
                '- `/n [标题]`：开启新会话',
                '- `/x`：立即停止当前任务',
                '- `/wx`：调整微信排版、多气泡拆分与链接模式',
                '- `继续` 或 `/more`：续发剩余长回复',
                '',
                '**模型、审批与记忆**',
                '- `/model [名称或序号]` / `/effort [等级]` / `/permission [模式]`',
                '- `/model fallback [list|set|on|off|clear|quota]`：配置备用模型自动回退',
                '- `/tasks [active|recent|cancel <ID>]`：查看或取消任务',
                '- `/approval [smart|turbo|strict]`（快捷 `/turbo`、`/smart`）',
                '- `/steer <指令>`：运行中补充纠偏',
                '- `/memory [关键词|stats|compact]` / `/skills [audit]` / `/evo [list|show|approve|reject]`',
                '- `/cron [list|add|run|pause|del]` / `/quota [status|on|off|set]`',
                '- `/history [N]` / `/compact` / `/rollback [序号|SHA]`',
              ].join('\n')
            : [
                '**常用交互命令**',
                '- `/m` 或 `/menu`：打开可视化交互菜单卡',
                '- `/new [标题]`（短别名 `/n`）：开启新会话',
                '- `/stop`（短别名 `/x`）：立即停止当前正在运行的任务',
                '- `/steer <指令>`：在任务运行中补充纠偏指令',
                '- `/model [名称或序号]`：查看或切换模型（自动保存为当前 Bot 默认）',
                '- `/model fallback [list|set <m1,m2>|on|off|clear|quota <pct>]`：配置备用模型与低额度自动回退',
                '- `/tasks [active|recent|cancel <ID>]`：查看或取消活跃/近期任务',
                '- `/effort [等级或序号]`：查看或切换推理深度（自动保存为当前 Bot 默认）',
                '- `/permission [模式或序号]`：查看或切换执行模式（`default` / `accept-edits` / `auto` / `plan`，自动保存为默认）',
                '- `/approval [smart|turbo|strict]`（快捷 `/turbo`、`/smart`）：切换工具审批策略（自动保存为默认）',
                '- `/history [N]`：查看当前私聊最近 N 条记录（最多 5 条）',
                '- `/compact`：压缩总结当前会话并切换干净上下文',
                '',
                '**定时任务与额度监控**',
                '- `/cron [list|add|run|pause|resume|del|logs]`：管理当前 Bot 定时任务与主动推送',
                '- `/quota [status|on|off|check|set]`：配置低额度预警与周额重置前余量提醒',
                '- `/usage`（短别名 `/u`）：查看当前 Antigravity 订阅额度与刷新时间',
                '',
                '**Hermes 记忆与自进化**',
                '- `/memory [关键词|stats|compact [--dry-run]]`：检索长期记忆、查看容量健康度或执行去重合并瘦身',
                '- `/skills [audit]`：查看 Bot 技能调用统计或执行只读健康体检',
                '- `/evolve`：手动触发一次后台反思与技能/记忆提炼',
                '- `/evo [list|show|approve|reject]`：查看、审阅、批准或拒绝待审的自进化提案',
                '- `/rollback [序号|SHA]`：查看快照历史或一键回滚',
                '- `/status`（短别名 `/s`）：查看当前 Bot 运行与渠道状态',
              ].join('\n');
        await adapter.sendStatusCard(target, 'agy-bot 命令帮助', md);
        return true;
      }

      default:
        return false;
    }
  }

  private resolveProposalByRef(
    proposals: EvolutionProposalRecord[],
    rawRef: string,
  ): { proposal?: EvolutionProposalRecord; error?: string } {
    const ref = rawRef.trim();
    if (!ref) return { error: '请提供提案 ID。' };
    const exact = proposals.find((proposal) => proposal.id === ref);
    if (exact) return { proposal: exact };
    const lowered = ref.toLowerCase();
    const matches = proposals.filter((proposal) => proposal.id.toLowerCase().startsWith(lowered));
    if (matches.length === 1) return { proposal: matches[0] };
    if (matches.length > 1) {
      const candidates = matches
        .slice(0, 5)
        .map((proposal) => `\`${proposal.id.slice(0, 8)}\``)
        .join('、');
      return { error: `匹配到多条提案（${candidates}），请提供更完整的 ID。` };
    }
    return { error: `未找到提案 \`${ref}\`。` };
  }

  private toProposalView(
    botId: string,
    proposal: EvolutionProposalRecord,
  ): {
    id: string;
    botId: string;
    targetType: EvolutionProposalRecord['targetType'];
    targetName: string;
    rationale: string;
    diffText: string;
    fullContent: string;
  } {
    return {
      id: proposal.id,
      botId,
      targetType: proposal.targetType,
      targetName: proposal.targetName,
      rationale: proposal.rationale,
      diffText: proposal.diffText,
      fullContent: proposal.fullContent,
    };
  }

  private async handleEvoCommand(
    adapter: ChannelAdapter,
    target: DeliveryTarget,
    args: string,
  ): Promise<void> {
    const botId = adapter.botId;
    const store = this.deps.sessionStore.getStore(botId);
    const trimmed = args.trim();
    const match = /^([a-zA-Z-]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
    const sub = (match?.[1] ?? 'list').toLowerCase();
    const ref = (match?.[2] ?? '').trim();

    if (sub === 'list') {
      const pending = store.listProposals('pending');
      if (pending.length === 0) {
        await adapter.sendText(target, '当前没有待审的自进化提案。');
        return;
      }
      const lines = pending.map((proposal, index) => {
        const reason =
          proposal.rationale.length > 120
            ? `${proposal.rationale.slice(0, 120)}…`
            : proposal.rationale;
        return `${index + 1}. \`${proposal.id.slice(0, 8)}\` **${proposal.targetName}** · \`${proposal.targetType}\`\n   理由：${reason || '（无）'}`;
      });
      lines.push(
        '',
        '查看详情：`/evo show <id>` · 批准生效：`/evo approve <id>` · 拒绝：`/evo reject <id>`',
      );
      await adapter.sendStatusCard(target, '待审自进化提案', lines.join('\n'));
      return;
    }

    if (sub === 'show') {
      if (!ref) {
        await adapter.sendText(target, '用法：`/evo show <提案 ID 或唯一前缀>`');
        return;
      }
      const resolved = this.resolveProposalByRef(store.listProposals(), ref);
      if (!resolved.proposal) {
        await adapter.sendText(target, `❌ ${resolved.error ?? '未找到提案。'}`);
        return;
      }
      const proposal = resolved.proposal;
      const diffText =
        proposal.diffText.length > 2_000
          ? `${proposal.diffText.slice(0, 2_000)}\n…（已截断）`
          : proposal.diffText;
      const md = [
        `- **ID**: \`${proposal.id}\``,
        `- **类型**: \`${proposal.targetType}\``,
        `- **目标名称**: \`${proposal.targetName}\``,
        `- **状态**: \`${proposal.status}\``,
        `- **理由**: ${proposal.rationale || '（无）'}`,
        '',
        '**Diff 摘要**：',
        '```diff',
        diffText || '（无差异内容）',
        '```',
      ].join('\n');
      await adapter.sendStatusCard(target, `提案详情 — ${proposal.targetName}`, md);
      return;
    }

    if (sub === 'approve' || sub === 'reject') {
      const verb = sub === 'approve' ? 'approve' : 'reject';
      if (!ref) {
        await adapter.sendText(target, `用法：\`/evo ${verb} <提案 ID 或唯一前缀>\``);
        return;
      }
      const resolved = this.resolveProposalByRef(store.listProposals(), ref);
      if (!resolved.proposal) {
        await adapter.sendText(target, `❌ ${resolved.error ?? '未找到提案。'}`);
        return;
      }
      const proposal = resolved.proposal;
      if (proposal.status !== 'pending') {
        await adapter.sendText(
          target,
          `该提案当前状态为 \`${proposal.status}\`，仅待审提案可执行 \`/evo ${verb}\`。`,
        );
        return;
      }

      const view = this.toProposalView(botId, proposal);
      const cardRef = {
        channelId: adapter.channelId,
        messageId: proposal.cardMessageId ?? '',
        chatId: target.chatId,
      };
      const manager = new ProposalManager(this.deps.customHome);

      if (sub === 'approve') {
        let applied: EvolutionProposalRecord;
        try {
          applied = manager.applyProposal(botId, proposal.id, store);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          await adapter.sendText(target, `❌ 应用提案失败：${msg}`);
          return;
        }
        const shortSha = applied.gitCommit?.slice(0, 7) ?? 'committed';
        try {
          await adapter.updateEvolutionProposalCard(
            cardRef,
            view,
            'applied',
            `Git ${shortSha}`,
          );
        } catch {
          // Applying the proposal already succeeded; card refresh is best effort.
        }
        await adapter.sendText(
          target,
          `✅ 已应用自进化${proposal.targetType === 'rule_update' ? '规则' : '技能'} \`${proposal.targetName}\`（\`${proposal.id.slice(0, 8)}\`，Git \`${shortSha}\`）。\n如需撤销，请发送 \`/rollback\`。`,
        );
        return;
      }

      try {
        manager.rejectProposal(botId, proposal.id, store);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        await adapter.sendText(target, `❌ 拒绝提案失败：${msg}`);
        return;
      }
      try {
        await adapter.updateEvolutionProposalCard(cardRef, view, 'rejected');
      } catch {
        // Rejecting the proposal already succeeded; card refresh is best effort.
      }
      await adapter.sendText(
        target,
        `🗑️ 已拒绝自进化提案 \`${proposal.targetName}\`（\`${proposal.id.slice(0, 8)}\`）。`,
      );
      return;
    }

    await adapter.sendText(
      target,
      '用法：`/evo [list|show <id>|approve <id>|reject <id>]`',
    );
  }

  async handleMenuCardAction(
    adapter: ChannelAdapter,
    action: CardActionEvent,
    target: DeliveryTarget,
    ensureSession: (
      botId: string,
      target: DeliveryTarget,
      opts?: { forceNew?: boolean; title?: string },
    ) => Promise<{ sessionId: string; configOptions: AcpConfigOption[] }>,
  ): Promise<string | null> {
    const botId = adapter.botId;
    const act = String(action.value.action ?? '');

    if (act === 'menu_new_session') {
      if (this.deps.dispatcher.isBusy(target.chatKey)) {
        return '当前任务运行中，请先停止后再新建会话。';
      }
      const res = await ensureSession(botId, target, { forceNew: true });
      this.cacheConfigOptions(target.chatKey, res.configOptions);
      return `✨ 已开启新会话 (${res.sessionId.slice(0, 8)})`;
    }

    if (act === 'menu_stop') {
      const active = this.deps.dispatcher.cancelActiveTurn(target.chatKey);
      if (active) {
        const client = this.deps.runtimePool.getRunningClient(botId);
        if (client && active.sessionId) await client.cancel(active.sessionId);
        return '🛑 已发送停止信号';
      }
      return '当前没有运行中的任务';
    }

    if (act === 'menu_compact') {
      if (this.deps.onCompactRequested) {
        void this.deps.onCompactRequested(botId, target);
        return '🗜️ 已开始后台压缩交接';
      }
      return null;
    }

    if (act === 'menu_evolve') {
      if (this.deps.onEvolveRequested) {
        void this.deps.onEvolveRequested(botId, target).then((summary) =>
          adapter.sendStatusCard(target, '自进化反思完成', summary),
        );
        return '🧬 已启动自进化反思分析';
      }
      return null;
    }

    if (act === 'menu_status') {
      await this.handleTextCommand(
        adapter,
        {
          eventId: '',
          messageId: action.messageId,
          channelId: action.channelId,
          channelType: adapter.type,
          chatId: action.chatId,
          chatType: target.chatType,
          senderId: action.operatorId,
          text: '/status',
          mentionsBot: true,
          attachments: [],
          receivedAt: Date.now(),
          target,
        },
        ensureSession,
      );
      return '已发送状态面板';
    }

    if (act === 'menu_usage') {
      void this.handleTextCommand(
        adapter,
        {
          eventId: '',
          messageId: action.messageId,
          channelId: action.channelId,
          channelType: adapter.type,
          chatId: action.chatId,
          chatType: target.chatType,
          senderId: action.operatorId,
          text: '/usage',
          mentionsBot: true,
          attachments: [],
          receivedAt: Date.now(),
          target,
        },
        ensureSession,
      ).catch(async (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        await adapter.sendText(target, `❌ 查询订阅额度失败：${msg}`).catch(() => undefined);
      });
      return '📈 正在查询订阅额度…';
    }

    if (act === 'menu_set_config' && action.selectedOption) {
      const configId = String(action.value.configId ?? '');
      const { sessionId, configOptions } = await ensureSession(botId, target);
      const client = await this.deps.runtimePool.getClient(botId);
      const updated = await client.setConfigOption(sessionId, configId, action.selectedOption);
      const nextOpts = updated.configOptions ?? configOptions;
      this.cacheConfigOptions(target.chatKey, nextOpts);
      const effectiveValue =
        nextOpts.find((o) => o.id === configId)?.currentValue ?? action.selectedOption;
      this.persistConfigSelection(botId, target, configId, effectiveValue);
      return `✅ 已切换 ${configId} → ${effectiveValue}（已保存为 Bot 默认）`;
    }

    if (act === 'menu_set_approval' && action.selectedOption) {
      const mode = action.selectedOption as ApprovalPolicyMode;
      if (!['smart', 'turbo', 'strict'].includes(mode)) {
        return `无效的审批策略：${action.selectedOption}`;
      }
      new BotRegistry(this.deps.customHome).updateRuntimeDefaults(botId, {
        approvalPolicy: mode,
      });
      return `✅ 已切换审批策略 → ${mode}（已保存为 Bot 默认）`;
    }

    return null;
  }

  handleUsageCardAction(
    adapter: ChannelAdapter,
    action: CardActionEvent,
    target: DeliveryTarget,
  ): string | null {
    if (String(action.value.action ?? '') !== 'usage_refresh') {
      return null;
    }

    const refreshKey = action.messageId || target.chatKey;
    if (this.usageCardRefreshing.has(refreshKey)) {
      return '🔄 刷新正在进行中，请稍候…';
    }
    this.usageCardRefreshing.add(refreshKey);

    void this.loadUsage(adapter.botId)
      .then(async (usage) => {
        if (adapter.updateUsageCard && action.messageId) {
          await adapter.updateUsageCard(
            { channelId: action.channelId, messageId: action.messageId, chatId: action.chatId },
            usage,
          );
        } else if (adapter.sendUsageCard) {
          await adapter.sendUsageCard(target, usage);
        } else {
          await adapter.sendStatusCard(target, '订阅额度使用情况', formatUsageMarkdown(usage));
        }
      })
      .catch(async (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        await adapter.sendText(target, `❌ 刷新订阅额度失败：${msg}`).catch(() => undefined);
      })
      .finally(() => {
        this.usageCardRefreshing.delete(refreshKey);
      });
    return '🔄 正在刷新订阅额度…';
  }

  private async handleCronCommand(
    adapter: ChannelAdapter,
    target: DeliveryTarget,
    args: string,
  ): Promise<void> {
    const scheduler = this.deps.scheduler;
    if (!scheduler) {
      await adapter.sendText(target, 'ℹ️ 定时任务调度引擎尚未启用。');
      return;
    }

    const botId = adapter.botId;
    const bot = new BotRegistry(this.deps.customHome).getBot(botId);
    const trimmed = args.trim();
    const match = /^([a-zA-Z-]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
    const sub = (match?.[1] ?? 'list').toLowerCase();
    const rest = (match?.[2] ?? '').trim();

    if (sub === 'list' || sub === 'ls') {
      const jobs = scheduler.listJobs(botId);
      if (adapter.sendCronListCard) {
        await adapter.sendCronListCard(target, jobs, bot.name);
      } else {
        await adapter.sendStatusCard(
          target,
          `⏰ 定时任务 · ${bot.name}`,
          formatCronJobListMarkdown(jobs, bot.name),
        );
      }
      return;
    }

    if (sub === 'add' || sub === 'create') {
      try {
        const parsed = parseCronAddArgs(rest);
        const created = scheduler.createJob(botId, {
          name: parsed.name,
          schedule: parsed.schedule,
          timezone: parsed.timezone ?? 'auto',
          jobType: parsed.jobType,
          prompt: parsed.prompt,
          model: parsed.model ?? null,
          preflightCmd: parsed.preflightCmd ?? null,
          silentToken: parsed.silentToken ?? null,
          channelId: target.channelId,
          chatId: target.chatId,
          chatType: target.chatType,
          threadId: target.threadId ?? null,
        });
        const nextStr = formatScheduledTime(created.nextRunAt, created.timezone);
        await adapter.sendText(
          target,
          [
            `✅ 已创建定时任务 **${created.name}** (\`${created.id}\`)`,
            `- 表达式：\`${created.schedule}\` (${created.timezone === 'auto' ? '系统时区' : created.timezone})`,
            `- 类型：\`${created.jobType}\`${created.model ? ` ｜ 模型：\`${created.model}\`` : ''}`,
            ...(created.preflightCmd ? [`- Preflight 预检：\`${created.preflightCmd}\``] : []),
            ...(created.silentToken ? [`- 静默标记：\`${created.silentToken}\``] : []),
            `- 下次触发：${nextStr}`,
          ].join('\n'),
        );
      } catch (err) {
        await adapter.sendText(
          target,
          `❌ 创建定时任务失败：${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return;
    }

    if (sub === 'pause' || sub === 'disable' || sub === 'stop') {
      try {
        const updated = scheduler.setJobEnabled(botId, rest, false);
        await adapter.sendText(target, `⏸️ 已暂停定时任务 **${updated.name}** (\`${updated.id}\`)。`);
      } catch (err) {
        await adapter.sendText(
          target,
          `❌ ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return;
    }

    if (sub === 'resume' || sub === 'enable' || sub === 'start') {
      try {
        const updated = scheduler.setJobEnabled(botId, rest, true);
        const nextStr = formatScheduledTime(updated.nextRunAt, updated.timezone);
        await adapter.sendText(
          target,
          `▶️ 已恢复定时任务 **${updated.name}** (\`${updated.id}\`)，下次触发：${nextStr}。`,
        );
      } catch (err) {
        await adapter.sendText(
          target,
          `❌ ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return;
    }

    if (sub === 'del' || sub === 'delete' || sub === 'rm' || sub === 'remove') {
      try {
        const deleted = scheduler.deleteJob(botId, rest);
        await adapter.sendText(target, `🗑️ 已删除定时任务 **${deleted.name}** (\`${deleted.id}\`)。`);
      } catch (err) {
        await adapter.sendText(
          target,
          `❌ ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return;
    }

    if (sub === 'run' || sub === 'trigger') {
      const resolved = scheduler.resolveJobByRef(botId, rest);
      if (!resolved.job) {
        await adapter.sendText(target, `❌ ${resolved.error ?? '定时任务不存在'}`);
        return;
      }
      await adapter.sendText(
        target,
        `▶️ 正在立即执行定时任务 **${resolved.job.name}** (\`${resolved.job.id}\`)…`,
      );
      try {
        const outcome = await scheduler.runJobNow(botId, resolved.job.id);
        if (outcome.status === 'error') {
          await adapter.sendText(target, `❌ 定时任务执行失败：${outcome.error}`);
        } else if (outcome.status === 'skipped') {
          await adapter.sendText(target, `⏭️ 定时任务已静默跳过：${outcome.summary ?? ''}`);
        } else if (!outcome.delivered) {
          await adapter.sendStatusCard(
            target,
            `⏰ ${outcome.job.name}（执行结果）`,
            outcome.summary || '任务已完成。',
          );
        }
      } catch (err) {
        await adapter.sendText(
          target,
          `❌ 定时任务执行失败：${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return;
    }

    if (sub === 'logs' || sub === 'history') {
      try {
        const { job, runs } = scheduler.listJobRuns(botId, rest, 5);
        if (runs.length === 0) {
          await adapter.sendText(target, `定时任务 **${job.name}** (\`${job.id}\`) 尚无执行记录。`);
          return;
        }
        const md = runs
          .map((r, idx) => {
            const icon = r.status === 'ok' ? '✅' : r.status === 'skipped' ? '⏭️' : '❌';
            const durationSec = Math.max(0, Math.round((r.finishedAt - r.startedAt) / 1000));
            const ts = formatScheduledTime(r.startedAt, job.timezone);
            const detail =
              r.status === 'error'
                ? `错误：${(r.error ?? '未知错误').slice(0, 120)}`
                : (r.summary ?? '完成').slice(0, 120);
            return `${idx + 1}. ${icon} ${ts}（耗时 ${durationSec}s）\n   ${detail}`;
          })
          .join('\n\n');
        await adapter.sendStatusCard(target, `执行记录 · ${job.name} (${job.id})`, md);
      } catch (err) {
        await adapter.sendText(
          target,
          `❌ ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return;
    }

    await adapter.sendStatusCard(
      target,
      '⏰ /cron 定时任务用法',
      [
        '- `/cron` 或 `/cron list` — 查看当前定时任务',
        '- `/cron add <5段cron> [--type=prompt|text|usage] [--model=<模型>] [--name=<名称>] [--tz=<时区>] <任务内容>`',
        '- `/cron run <ID或序号>` — 立即触发一次',
        '- `/cron pause <ID或序号>` / `/cron resume <ID或序号>` — 暂停或恢复',
        '- `/cron del <ID或序号>` — 删除任务',
        '- `/cron logs <ID或序号>` — 查看最近 5 次执行记录',
      ].join('\n'),
    );
  }

  private async handleQuotaCommand(
    adapter: ChannelAdapter,
    target: DeliveryTarget,
    args: string,
  ): Promise<void> {
    const scheduler = this.deps.scheduler;
    if (!scheduler) {
      await adapter.sendText(target, 'ℹ️ 额度提醒引擎尚未启用。');
      return;
    }

    const botId = adapter.botId;
    const bot = new BotRegistry(this.deps.customHome).getBot(botId);
    const trimmed = args.trim();
    const match = /^([a-zA-Z-]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
    const sub = (match?.[1] ?? 'status').toLowerCase();
    const rest = (match?.[2] ?? '').trim();

    if (sub === 'status' || sub === 'show') {
      const cfg = scheduler.getQuotaAlertConfig(botId);
      if (adapter.sendQuotaConfigCard) {
        await adapter.sendQuotaConfigCard(target, cfg, bot.name);
      } else {
        await adapter.sendStatusCard(
          target,
          `🔔 额度提醒配置 · ${bot.name}`,
          formatQuotaAlertConfigMarkdown(cfg),
        );
      }
      return;
    }

    if (sub === 'on' || sub === 'enable') {
      const updated = scheduler.updateQuotaAlertConfig(botId, {
        enabled: true,
        targetChannelId: target.channelId,
        targetChatId: target.chatId,
        targetChatType: target.chatType,
      });
      if (adapter.sendQuotaConfigCard) {
        await adapter.sendQuotaConfigCard(target, updated, bot.name);
      } else {
        await adapter.sendText(
          target,
          `✅ 已开启额度提醒，并绑定当前会话（低额度 ≤ ${updated.lowThresholdPct}% / 周额重置前 ≤ ${updated.preResetHours}h 且余量 ≥ ${updated.preResetMinRemainingPct}%）。`,
        );
      }
      return;
    }

    if (sub === 'off' || sub === 'disable') {
      const updated = scheduler.updateQuotaAlertConfig(botId, { enabled: false });
      if (adapter.sendQuotaConfigCard) {
        await adapter.sendQuotaConfigCard(target, updated, bot.name);
      } else {
        await adapter.sendText(target, '⏸️ 已关闭额度提醒。');
      }
      return;
    }

    if (sub === 'set' || sub === 'config') {
      try {
        const patch = parseQuotaSetArgs(rest);
        const updated = scheduler.updateQuotaAlertConfig(botId, patch);
        if (adapter.sendQuotaConfigCard) {
          await adapter.sendQuotaConfigCard(target, updated, bot.name);
        } else {
          await adapter.sendStatusCard(
            target,
            `✅ 额度提醒规则已更新 · ${bot.name}`,
            formatQuotaAlertConfigMarkdown(updated),
          );
        }
      } catch (err) {
        await adapter.sendText(
          target,
          `❌ 更新规则失败：${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return;
    }

    if (sub === 'check' || sub === 'test') {
      try {
        const outcome = await scheduler.checkQuotaAlertsForBot(botId, {
          force: true,
          notifyTarget: target,
        });
        if (outcome.findings.length === 0) {
          const cfg = scheduler.getQuotaAlertConfig(botId);
          await adapter.sendText(
            target,
            `✅ 额度检测正常：当前未命中低额度（≤ ${cfg.lowThresholdPct}%）或周额重置前余量提醒（≤ ${cfg.preResetHours}h 且 ≥ ${cfg.preResetMinRemainingPct}%）条件。`,
          );
        } else if (!outcome.notified && outcome.error) {
          await adapter.sendText(target, `⚠️ 命中 ${outcome.findings.length} 条提醒，但推送失败：${outcome.error}`);
        }
      } catch (err) {
        await adapter.sendText(
          target,
          `❌ 额度检测失败：${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return;
    }

    await adapter.sendStatusCard(
      target,
      '🔔 /quota 额度提醒用法',
      formatQuotaAlertConfigMarkdown(scheduler.getQuotaAlertConfig(botId)),
    );
  }

  async handleCronCardAction(
    adapter: ChannelAdapter,
    action: CardActionEvent,
    target: DeliveryTarget,
  ): Promise<string | null> {
    const scheduler = this.deps.scheduler;
    if (!scheduler) return '定时任务引擎未启用';

    const botId = adapter.botId;
    const bot = new BotRegistry(this.deps.customHome).getBot(botId);
    const act = String(action.value.action ?? '');
    const jobId = String(action.value.jobId ?? '');

    const refreshCard = async () => {
      if (adapter.updateCronListCard && action.messageId) {
        await adapter.updateCronListCard(
          { channelId: action.channelId, messageId: action.messageId, chatId: action.chatId },
          scheduler.listJobs(botId),
          bot.name,
        );
      }
    };

    if (act === 'cron_refresh') {
      await refreshCard();
      return '🔄 已刷新定时任务列表';
    }

    if (act === 'cron_pause' && jobId) {
      try {
        const updated = scheduler.setJobEnabled(botId, jobId, false);
        await refreshCard();
        return `⏸️ 已暂停 ${updated.name}`;
      } catch (err) {
        return `❌ ${err instanceof Error ? err.message : String(err)}`;
      }
    }

    if (act === 'cron_resume' && jobId) {
      try {
        const updated = scheduler.setJobEnabled(botId, jobId, true);
        await refreshCard();
        return `▶️ 已启用 ${updated.name}`;
      } catch (err) {
        return `❌ ${err instanceof Error ? err.message : String(err)}`;
      }
    }

    if (act === 'cron_run' && jobId) {
      void scheduler
        .runJobNow(botId, jobId)
        .then(async (outcome) => {
          if (outcome.status === 'error') {
            await adapter.sendText(target, `❌ 定时任务执行失败：${outcome.error}`);
          }
          await refreshCard().catch(() => undefined);
        })
        .catch(async (err) => {
          await adapter
            .sendText(target, `❌ 定时任务执行失败：${err instanceof Error ? err.message : String(err)}`)
            .catch(() => undefined);
        });
      return '▶️ 已触发立即执行…';
    }

    return null;
  }

  async handleQuotaCardAction(
    adapter: ChannelAdapter,
    action: CardActionEvent,
    target: DeliveryTarget,
  ): Promise<string | null> {
    const scheduler = this.deps.scheduler;
    if (!scheduler) return '额度提醒引擎未启用';

    const botId = adapter.botId;
    const bot = new BotRegistry(this.deps.customHome).getBot(botId);
    const act = String(action.value.action ?? '');

    const refreshConfigCard = async (cfg: QuotaAlertConfig) => {
      if (adapter.updateQuotaConfigCard && action.messageId) {
        await adapter.updateQuotaConfigCard(
          { channelId: action.channelId, messageId: action.messageId, chatId: action.chatId },
          cfg,
          bot.name,
        );
      }
    };

    if (act === 'quota_show') {
      const cfg = scheduler.getQuotaAlertConfig(botId);
      if (adapter.sendQuotaConfigCard) {
        await adapter.sendQuotaConfigCard(target, cfg, bot.name);
      } else {
        await adapter.sendStatusCard(
          target,
          `🔔 额度提醒配置 · ${bot.name}`,
          formatQuotaAlertConfigMarkdown(cfg),
        );
      }
      return '已打开额度提醒配置';
    }

    if (act === 'quota_on') {
      const updated = scheduler.updateQuotaAlertConfig(botId, {
        enabled: true,
        targetChannelId: target.channelId,
        targetChatId: target.chatId,
        targetChatType: target.chatType,
      });
      await refreshConfigCard(updated);
      return '✅ 已开启额度提醒并绑定当前会话';
    }

    if (act === 'quota_off') {
      const updated = scheduler.updateQuotaAlertConfig(botId, { enabled: false });
      await refreshConfigCard(updated);
      return '⏸️ 已关闭额度提醒';
    }

    if (act === 'quota_check') {
      void scheduler
        .checkQuotaAlertsForBot(botId, { force: true, notifyTarget: target })
        .then(async (outcome) => {
          if (outcome.findings.length === 0) {
            await adapter.sendText(target, '✅ 额度检测正常，当前未触发任何告警或临期余量提醒。');
          }
        })
        .catch(async (err) => {
          await adapter
            .sendText(target, `❌ 额度检测失败：${err instanceof Error ? err.message : String(err)}`)
            .catch(() => undefined);
        });
      return '🔍 正在检测订阅额度…';
    }

    return null;
  }

  private async loadUsage(botId: string): Promise<AgyUsageResult> {
    const existing = this.usageInFlight.get(botId);
    if (existing) {
      return await existing;
    }

    const task = (async () => {
      if (this.deps.fetchUsage) {
        return await this.deps.fetchUsage(botId);
      }
      const workspaceDir = getBotPaths(botId, this.deps.customHome).workspaceDir;
      return await fetchAgyUsage({
        customHome: this.deps.customHome,
        cwd: existsSync(workspaceDir) ? workspaceDir : undefined,
      });
    })().finally(() => {
      if (this.usageInFlight.get(botId) === task) {
        this.usageInFlight.delete(botId);
      }
    });

    this.usageInFlight.set(botId, task);
    return await task;
  }

  private resolveTaskByRef(
    tasks: TaskRunRecord[],
    rawRef: string,
  ): { task?: TaskRunRecord; error?: string } {
    const ref = rawRef.trim();
    if (!ref) return { error: '请提供任务 ID 或唯一前缀。' };
    const exact = tasks.find((t) => t.taskId === ref);
    if (exact) return { task: exact };
    const lowered = ref.toLowerCase();
    const matches = tasks.filter((t) => t.taskId.toLowerCase().startsWith(lowered));
    if (matches.length === 1) return { task: matches[0] };
    if (matches.length > 1) {
      const candidates = matches
        .slice(0, 5)
        .map((t) => `\`${t.taskId.slice(0, 12)}\``)
        .join('、');
      return { error: `匹配到多个任务（${candidates}），请提供更完整的任务 ID。` };
    }
    return { error: `未找到任务 \`${ref}\`。` };
  }

  private formatTaskDuration(ms?: number | null): string {
    if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
    if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
    const sec = ms / 1000;
    if (sec < 60) return `${sec.toFixed(1)}s`;
    const min = Math.floor(sec / 60);
    const remSec = Math.round(sec % 60);
    return `${min}m${remSec}s`;
  }

  private formatTaskLine(task: TaskRunRecord): string {
    const iconMap: Record<TaskRunRecord['status'], string> = {
      queued: '🕒',
      running: '⏳',
      succeeded: '✅',
      failed: '❌',
      cancelled: '🛑',
      interrupted: '⚠️',
    };
    const icon = iconMap[task.status] ?? '•';
    const shortId = task.taskId.slice(0, 12);
    const modelLabel =
      task.fallbackReason && task.actualModel
        ? `\`${task.actualModel}\` ↳ from \`${task.requestedModel ?? 'default'}\``
        : task.actualModel && task.requestedModel && task.actualModel !== task.requestedModel
          ? `\`${task.actualModel}\` (req \`${task.requestedModel}\`)`
          : `\`${task.actualModel ?? task.requestedModel ?? 'default'}\``;
    const duration =
      task.status === 'running' || task.status === 'queued'
        ? this.formatTaskDuration(Date.now() - task.startedAt)
        : this.formatTaskDuration(task.durationMs);
    const titlePart = task.title ? ` — ${task.title.slice(0, 40)}` : '';
    const errPart =
      task.errorMessage && (task.status === 'failed' || task.status === 'interrupted')
        ? `\n   错误：${task.errorMessage.slice(0, 100)}`
        : task.fallbackReason
          ? `\n   回退：${task.fallbackReason.slice(0, 100)}`
          : '';
    return `${icon} \`${shortId}\` · \`${task.kind}\` · ${modelLabel} · ${duration}${titlePart}${errPart}`;
  }

  private async handleTasksCommand(
    adapter: ChannelAdapter,
    target: DeliveryTarget,
    args: string,
  ): Promise<void> {
    const botId = adapter.botId;
    const bot = new BotRegistry(this.deps.customHome).getBot(botId);
    const store = this.deps.sessionStore.getStore(botId);
    const trimmed = args.trim();
    const match = /^([a-zA-Z-]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
    const sub = (match?.[1] ?? 'recent').toLowerCase();
    const rest = (match?.[2] ?? '').trim();

    if (sub === 'active' || sub === 'running') {
      const tasks = store.listTaskRuns({ activeOnly: true, limit: 20 });
      if (tasks.length === 0) {
        await adapter.sendText(target, '当前没有正在运行或排队中的任务。');
        return;
      }
      const lines = tasks.map((t) => this.formatTaskLine(t));
      lines.push('', '_发送 `/tasks cancel <任务ID或前缀>` 可取消活跃任务。_');
      await adapter.sendStatusCard(target, `活跃任务 · ${bot.name} (${tasks.length})`, lines.join('\n'));
      return;
    }

    if (sub === 'recent' || sub === 'list' || sub === 'ls') {
      const tasks = store.listTaskRuns({ limit: 10 });
      if (tasks.length === 0) {
        await adapter.sendText(target, '暂无任务记录。');
        return;
      }
      const lines = tasks.map((t) => this.formatTaskLine(t));
      lines.push('', '_发送 `/tasks active` 仅看活跃任务，`/tasks cancel <ID>` 取消任务。_');
      await adapter.sendStatusCard(target, `近期任务 · ${bot.name} (${tasks.length})`, lines.join('\n'));
      return;
    }

    if (sub === 'cancel' || sub === 'stop' || sub === 'abort') {
      if (!rest) {
        await adapter.sendText(target, '用法：`/tasks cancel <任务 ID 或唯一前缀>`');
        return;
      }
      const resolved = this.resolveTaskByRef(store.listTaskRuns({ limit: 200 }), rest);
      if (!resolved.task) {
        await adapter.sendText(target, `❌ ${resolved.error ?? '未找到任务。'}`);
        return;
      }
      const task = resolved.task;
      if (task.status !== 'queued' && task.status !== 'running') {
        await adapter.sendText(
          target,
          `任务 \`${task.taskId.slice(0, 12)}\` 已结束（当前状态：\`${task.status}\`），无需取消。`,
        );
        return;
      }
      let cancelled = false;
      if (this.deps.onCancelTask) {
        cancelled = Boolean(await this.deps.onCancelTask(botId, task.taskId));
      }
      if (!cancelled) {
        store.finishTaskRun(task.taskId, {
          status: 'cancelled',
          errorMessage: 'Cancelled via /tasks cancel',
        });
      }
      await adapter.sendText(target, `🛑 已取消任务 \`${task.taskId.slice(0, 12)}\`（\`${task.kind}\`）。`);
      return;
    }

    await adapter.sendStatusCard(
      target,
      '📋 /tasks 任务管理用法',
      [
        '- `/tasks` 或 `/tasks recent` — 查看最近 10 条任务记录',
        '- `/tasks active` — 查看当前活跃/排队中的任务',
        '- `/tasks cancel <taskId>` — 按完整 ID 或唯一前缀取消活跃任务',
      ].join('\n'),
    );
  }

  private async handleModelFallbackCommand(
    adapter: ChannelAdapter,
    target: DeliveryTarget,
    args: string,
  ): Promise<void> {
    const botId = adapter.botId;
    const registry = new BotRegistry(this.deps.customHome);
    const trimmed = args.trim();
    const match = /^([a-zA-Z-]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
    const sub = (match?.[1] ?? 'list').toLowerCase();
    const rest = (match?.[2] ?? '').trim();

    if (sub === 'list' || sub === 'show' || sub === 'status') {
      const bot = registry.getBot(botId);
      const fb = bot.runtime.autoFallback;
      const models = bot.runtime.fallbackModels;
      const md = [
        `- **自动回退**: ${fb.enabled ? '✅ 已开启' : '⏸️ 已关闭'}`,
        `- **主模型**: \`${bot.runtime.defaultModel ?? 'default'}\``,
        `- **备用模型链 (${models.length})**: ${models.length ? models.map((m) => `\`${m}\``).join(' → ') : '_未配置_'}`,
        `- **低额度预切换阈值**: ${fb.onQuotaBelowPct > 0 ? `≤ ${fb.onQuotaBelowPct}%` : '关闭 (0%)'}`,
        `- **触发错误类型**: ${fb.onErrors.map((e) => `\`${e}\``).join('、') || '_无_'}`,
        `- **回退提示**: ${fb.notifyOnFallback ? '开启' : '关闭'}`,
        '',
        '**用法**：',
        '- `/model fallback set <m1,m2,...>` — 设置备用模型顺序',
        '- `/model fallback on` / `off` — 开启或关闭自动回退',
        '- `/model fallback quota <0-95>` — 设置低额度预切换阈值（%）',
        '- `/model fallback clear` — 清空备用模型链',
      ].join('\n');
      await adapter.sendStatusCard(target, `模型回退配置 — ${bot.name}`, md);
      return;
    }

    if (sub === 'set') {
      const models = Array.from(
        new Set(
          rest
            .split(',')
            .map((m) => m.trim())
            .filter(Boolean),
        ),
      );
      if (models.length === 0) {
        await adapter.sendText(target, '用法：`/model fallback set <m1,m2,...>`');
        return;
      }
      const updated = registry.updateBot(botId, (current) => ({
        ...current,
        runtime: {
          ...current.runtime,
          fallbackModels: models,
        },
      }));
      await adapter.sendText(
        target,
        `✅ 已保存备用模型链：${updated.runtime.fallbackModels.map((m) => `\`${m}\``).join(' → ')}${updated.runtime.autoFallback.enabled ? '' : '\n_提示：当前自动回退为关闭状态，可发送 `/model fallback on` 开启。_'}`,
      );
      return;
    }

    if (sub === 'on' || sub === 'enable') {
      const updated = registry.updateBot(botId, (current) => ({
        ...current,
        runtime: {
          ...current.runtime,
          autoFallback: {
            ...current.runtime.autoFallback,
            enabled: true,
          },
        },
      }));
      const note =
        updated.runtime.fallbackModels.length === 0
          ? '\n_提示：尚未配置备用模型，请发送 `/model fallback set <m1,m2,...>` 添加。_'
          : `\n当前备用链：${updated.runtime.fallbackModels.map((m) => `\`${m}\``).join(' → ')}`;
      await adapter.sendText(target, `✅ 已开启自动模型回退。${note}`);
      return;
    }

    if (sub === 'off' || sub === 'disable') {
      registry.updateBot(botId, (current) => ({
        ...current,
        runtime: {
          ...current.runtime,
          autoFallback: {
            ...current.runtime.autoFallback,
            enabled: false,
          },
        },
      }));
      await adapter.sendText(target, '⏸️ 已关闭自动模型回退。');
      return;
    }

    if (sub === 'clear') {
      registry.updateBot(botId, (current) => ({
        ...current,
        runtime: {
          ...current.runtime,
          fallbackModels: [],
        },
      }));
      await adapter.sendText(target, '🗑️ 已清空备用模型链。');
      return;
    }

    if (sub === 'quota') {
      const pct = Number(rest);
      if (!rest || !Number.isInteger(pct) || pct < 0 || pct > 95) {
        await adapter.sendText(target, '❌ 阈值需为 `0–95` 的整数百分比（`0` 表示关闭低额度预切换）。');
        return;
      }
      registry.updateBot(botId, (current) => ({
        ...current,
        runtime: {
          ...current.runtime,
          autoFallback: {
            ...current.runtime.autoFallback,
            onQuotaBelowPct: pct,
          },
        },
      }));
      await adapter.sendText(
        target,
        pct === 0
          ? '✅ 已关闭低额度预切换（仅在请求报错时触发回退）。'
          : `✅ 已将低额度预切换阈值设置为 \`${pct}%\`。`,
      );
      return;
    }

    await adapter.sendText(
      target,
      '用法：`/model fallback [list|set <m1,m2,...>|on|off|clear|quota <pct>]`',
    );
  }

  private async handleConfigSwitch(
    adapter: ChannelAdapter,
    target: DeliveryTarget,
    configId: 'model' | 'thought_level' | 'mode',
    arg: string,
    ensureSession: (
      botId: string,
      target: DeliveryTarget,
      opts?: { forceNew?: boolean; title?: string },
    ) => Promise<{ sessionId: string; configOptions: AcpConfigOption[] }>,
  ): Promise<void> {
    const botId = adapter.botId;
    const { sessionId, configOptions } = await ensureSession(botId, target);
    const allOpts = configOptions.length ? configOptions : this.getCachedConfigOptions(target.chatKey);
    const opt = allOpts.find((o) => o.id === configId);

    if (!opt) {
      await adapter.sendText(target, `当前会话未提供 \`${configId}\` 配置项。`);
      return;
    }

    if (!arg) {
      const lines = opt.options.map((o, idx) => {
        const mark = o.value === opt.currentValue ? ' ✅' : '';
        return `${idx + 1}. \`${o.value}\` — ${o.name}${mark}`;
      });
      await adapter.sendStatusCard(
        target,
        `${opt.name}（当前：${opt.currentValue}）`,
        `${lines.join('\n')}\n\n发送 \`/${configId === 'thought_level' ? 'effort' : configId === 'mode' ? 'permission' : 'model'} <序号或值>\` 切换。`,
      );
      return;
    }

    let chosen = opt.options.find((o) => o.value.toLowerCase() === arg.toLowerCase());
    if (!chosen && /^\d+$/.test(arg)) {
      const index = Number(arg) - 1;
      if (index >= 0 && index < opt.options.length) {
        chosen = opt.options[index];
      }
    }
    if (!chosen) {
      await adapter.sendText(target, `未找到选项 \`${arg}\`，请先不带参数执行命令查看序号列表。`);
      return;
    }

    const client = await this.deps.runtimePool.getClient(botId);
    const res = await client.setConfigOption(sessionId, configId, chosen.value);
    const nextOpts = res.configOptions ?? allOpts;
    if (res.configOptions) {
      this.cacheConfigOptions(target.chatKey, res.configOptions);
    }
    const effectiveValue =
      nextOpts.find((o) => o.id === configId)?.currentValue ?? chosen.value;
    this.persistConfigSelection(botId, target, configId, effectiveValue);
    await adapter.sendText(
      target,
      `✅ 已将 **${opt.name}** 切换为 \`${effectiveValue}\` (${chosen.name})，并已保存为当前 Bot 的默认配置（后续 \`/new\` 新会话自动生效）。`,
    );
  }

  private async handleApprovalSwitch(
    adapter: ChannelAdapter,
    target: DeliveryTarget,
    arg: string,
  ): Promise<void> {
    const botId = adapter.botId;
    const registry = new BotRegistry(this.deps.customHome);
    const bot = registry.getBot(botId);
    const options: Array<{ value: ApprovalPolicyMode; label: string }> = [
      { value: 'smart', label: '智能模式 — 自动放行读操作、记忆工具与只读命令；修改/危险操作仍需审批' },
      { value: 'turbo', label: 'Turbo 全自动模式 — 全部工具执行自动放行，零审批打断' },
      { value: 'strict', label: '严格模式 — 所有写操作、命令和工具均需手动点击审批' },
    ];

    if (!arg) {
      const lines = options.map((o, i) => {
        const mark = o.value === bot.runtime.approvalPolicy ? ' ✅' : '';
        return `${i + 1}. \`${o.value}\` — ${o.label}${mark}`;
      });
      await adapter.sendStatusCard(
        target,
        `工具审批策略（当前：${bot.runtime.approvalPolicy}）`,
        `${lines.join('\n')}\n\n发送 \`/approval <smart|turbo|strict>\` 或直接发送 \`/turbo\`、\`/smart\` 切换。`,
      );
      return;
    }

    const lowered = arg.trim().toLowerCase();
    let chosen = options.find((o) => o.value === lowered);
    if (!chosen && /^\d+$/.test(lowered)) {
      const idx = Number(lowered) - 1;
      if (idx >= 0 && idx < options.length) chosen = options[idx];
    }
    if (!chosen) {
      await adapter.sendText(target, '可选审批策略：`smart`、`turbo`、`strict`。');
      return;
    }

    registry.updateRuntimeDefaults(botId, { approvalPolicy: chosen.value });
    await adapter.sendText(
      target,
      `✅ 已将审批策略切换为 \`${chosen.value}\`（${chosen.label}），已持久保存为当前 Bot 默认配置。`,
    );
  }

  private persistConfigSelection(
    botId: string,
    target: DeliveryTarget,
    configId: string,
    value: string,
  ): void {
    const registry = new BotRegistry(this.deps.customHome);
    if (configId === 'model') {
      registry.updateRuntimeDefaults(botId, { defaultModel: value });
    } else if (configId === 'thought_level') {
      registry.updateRuntimeDefaults(botId, {
        defaultEffort: value as BotConfig['runtime']['defaultEffort'],
      });
    } else if (configId === 'mode') {
      registry.updateRuntimeDefaults(botId, {
        defaultMode: value as BotConfig['runtime']['defaultMode'],
      });
    }

    const existing = this.deps.sessionStore.getSession(botId, target.chatKey);
    if (!existing) return;
    this.deps.sessionStore.saveSession(botId, {
      chatKey: target.chatKey,
      channelId: target.channelId,
      agySessionId: existing.agySessionId,
      model: configId === 'model' ? value : existing.model,
      effort: configId === 'thought_level' ? value : existing.effort,
      mode: configId === 'mode' ? value : existing.mode,
    });
  }

  private async buildMenuState(
    botId: string,
    target: DeliveryTarget,
    ensureSession: (
      botId: string,
      target: DeliveryTarget,
    ) => Promise<{ sessionId: string; configOptions: AcpConfigOption[] }>,
  ): Promise<MenuState> {
    const bot = new BotRegistry(this.deps.customHome).getBot(botId);
    const ensured = await ensureSession(botId, target);
    const sess = this.deps.sessionStore.getSession(botId, target.chatKey);
    const store = this.deps.sessionStore.getStore(botId);
    const paths = getBotPaths(botId, this.deps.customHome);
    const localSkillsCount = existsSync(paths.skillsDir)
      ? readdirSync(paths.skillsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).length
      : 0;

    return {
      botId: bot.id,
      botName: bot.name,
      sessionId: ensured.sessionId,
      sessionTitle: sess?.title || '当前对话',
      approvalPolicy: bot.runtime.approvalPolicy,
      configOptions: ensured.configOptions,
      memoryCount: store.listMemoryNotes().length,
      skillCount: localSkillsCount + bot.isolation.mountedSharedSkills.length,
      pendingProposals: store.listProposals('pending').length,
    };
  }
}
