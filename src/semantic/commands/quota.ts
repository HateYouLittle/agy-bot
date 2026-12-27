import { BotRegistry } from '../../bots/bot-registry.js';
import type { QuotaAlertConfig } from '../../config/schema.js';
import { formatUsageMarkdown } from '../../runtime/usage-fetcher.js';
import { formatQuotaAlertConfigMarkdown } from '../../scheduler/cron-service.js';
import type { ChannelAdapter } from '../channel-adapter.js';
import type { CardActionEvent, DeliveryTarget } from '../types.js';
import type { CommandHandlerContext, ParsedSlashCommand } from './types.js';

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

export async function handleQuotaDomainCommand(
  ctx: CommandHandlerContext,
  adapter: ChannelAdapter,
  target: DeliveryTarget,
  parsed: ParsedSlashCommand,
): Promise<boolean> {
  switch (parsed.name) {
    case 'usage':
    case 'u': {
      if (parsed.args.toLowerCase().startsWith('alert')) {
        const rest = parsed.args.slice(5).trim();
        await handleQuotaCommand(ctx, adapter, target, rest);
        return true;
      }
      try {
        const usage = await ctx.loadUsage(adapter.botId);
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

    case 'quota': {
      await handleQuotaCommand(ctx, adapter, target, parsed.args);
      return true;
    }

    default:
      return false;
  }
}

export async function handleQuotaCommand(
  ctx: CommandHandlerContext,
  adapter: ChannelAdapter,
  target: DeliveryTarget,
  args: string,
): Promise<void> {
  const scheduler = ctx.deps.scheduler;
  if (!scheduler) {
    await adapter.sendText(target, 'ℹ️ 额度提醒引擎尚未启用。');
    return;
  }

  const botId = adapter.botId;
  const bot = new BotRegistry(ctx.deps.customHome).getBot(botId);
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
        await adapter.sendText(
          target,
          `⚠️ 命中 ${outcome.findings.length} 条提醒，但推送失败：${outcome.error}`,
        );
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

export function handleUsageCardAction(
  ctx: CommandHandlerContext,
  adapter: ChannelAdapter,
  action: CardActionEvent,
  target: DeliveryTarget,
): string | null {
  if (String(action.value.action ?? '') !== 'usage_refresh') {
    return null;
  }

  const refreshKey = action.messageId || target.chatKey;
  if (ctx.usageCardRefreshing.has(refreshKey)) {
    return '🔄 刷新正在进行中，请稍候…';
  }
  ctx.usageCardRefreshing.add(refreshKey);

  void ctx
    .loadUsage(adapter.botId)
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
      ctx.usageCardRefreshing.delete(refreshKey);
    });
  return '🔄 正在刷新订阅额度…';
}

export async function handleQuotaCardAction(
  ctx: CommandHandlerContext,
  adapter: ChannelAdapter,
  action: CardActionEvent,
  target: DeliveryTarget,
): Promise<string | null> {
  const scheduler = ctx.deps.scheduler;
  if (!scheduler) return '额度提醒引擎未启用';

  const botId = adapter.botId;
  const bot = new BotRegistry(ctx.deps.customHome).getBot(botId);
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
