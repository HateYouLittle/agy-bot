import { BotRegistry } from '../../bots/bot-registry.js';
import type { BotConfig } from '../../config/schema.js';
import type { CronJobType } from '../../memory/sqlite-store.js';
import { formatScheduledTime } from '../../scheduler/cron-expr.js';
import { formatCronJobListMarkdown } from '../../scheduler/cron-service.js';
import type { ChannelAdapter } from '../channel-adapter.js';
import type { CardActionEvent, DeliveryTarget } from '../types.js';
import type { CommandHandlerContext, ParsedSlashCommand } from './types.js';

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

export async function handleCronDomainCommand(
  ctx: CommandHandlerContext,
  adapter: ChannelAdapter,
  target: DeliveryTarget,
  parsed: ParsedSlashCommand,
  actor?: { chatType: 'p2p' | 'group'; senderId?: string },
): Promise<boolean> {
  if (parsed.name !== 'cron') return false;
  const actorCtx = actor ?? { chatType: target.chatType };
  const adminCheck = ctx.checkAdminAccess(adapter, actorCtx);
  if (!adminCheck.allowed) {
    await adapter.sendText(target, `🔒 ${adminCheck.reason ?? '无权限管理定时任务'}`);
    return true;
  }
  await handleCronCommand(ctx, adapter, target, parsed.args, actorCtx);
  return true;
}

export async function handleCronCommand(
  ctx: CommandHandlerContext,
  adapter: ChannelAdapter,
  target: DeliveryTarget,
  args: string,
  actor?: { chatType: 'p2p' | 'group'; senderId?: string },
): Promise<void> {
  const scheduler = ctx.deps.scheduler;
  if (!scheduler) {
    await adapter.sendText(target, 'ℹ️ 定时任务调度引擎尚未启用。');
    return;
  }

  const botId = adapter.botId;
  let bot: BotConfig;
  try {
    bot = new BotRegistry(ctx.deps.customHome).getBot(botId);
  } catch (err) {
    await adapter.sendText(
      target,
      `❌ 无法加载 Bot 配置：${err instanceof Error ? err.message : String(err)}`,
    );
    return;
  }
  const trimmed = args.trim();
  const match = /^([a-zA-Z-]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  const sub = (match?.[1] ?? 'list').toLowerCase();
  const rest = (match?.[2] ?? '').trim();

  if (sub === 'list' || sub === 'ls') {
    try {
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
    } catch (err) {
      await adapter.sendText(
        target,
        `❌ 获取定时任务列表失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return;
  }

  if (sub === 'add' || sub === 'create') {
    try {
      const parsed = parseCronAddArgs(rest);
      if (parsed.preflightCmd) {
        const actorCtx = actor ?? { chatType: target.chatType };
        const highRiskCheck = ctx.checkAdminAccess(adapter, {
          chatType: actorCtx.chatType,
          senderId: actorCtx.senderId,
          requireExplicitOwnerForHighRisk: true,
        });
        if (!highRiskCheck.allowed) {
          await adapter.sendText(
            target,
            `🔒 ${highRiskCheck.reason ?? '高危 --preflight 命令需配置 allowedUsers 或通过 CLI/Web Console 添加'}`,
          );
          return;
        }
      }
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
      await adapter.sendText(target, `❌ ${err instanceof Error ? err.message : String(err)}`);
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
      await adapter.sendText(target, `❌ ${err instanceof Error ? err.message : String(err)}`);
    }
    return;
  }

  if (sub === 'del' || sub === 'delete' || sub === 'rm' || sub === 'remove') {
    try {
      const deleted = scheduler.deleteJob(botId, rest);
      await adapter.sendText(target, `🗑️ 已删除定时任务 **${deleted.name}** (\`${deleted.id}\`)。`);
    } catch (err) {
      await adapter.sendText(target, `❌ ${err instanceof Error ? err.message : String(err)}`);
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
      await adapter.sendText(target, `❌ ${err instanceof Error ? err.message : String(err)}`);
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

export async function handleCronCardAction(
  ctx: CommandHandlerContext,
  adapter: ChannelAdapter,
  action: CardActionEvent,
  target: DeliveryTarget,
): Promise<string | null> {
  const adminCheck = ctx.checkAdminAccess(adapter, {
    chatType: target.chatType,
    senderId: action.operatorId,
  });
  if (!adminCheck.allowed) {
    return `🔒 ${adminCheck.reason ?? '无权限管理定时任务'}`;
  }

  const scheduler = ctx.deps.scheduler;
  if (!scheduler) return '定时任务引擎未启用';

  const botId = adapter.botId;
  const bot = new BotRegistry(ctx.deps.customHome).getBot(botId);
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
