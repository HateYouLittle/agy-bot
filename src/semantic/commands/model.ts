import { BotRegistry } from '../../bots/bot-registry.js';
import type { BotConfig } from '../../config/schema.js';
import type { ApprovalPolicyMode } from '../approval-policy.js';
import type { ChannelAdapter } from '../channel-adapter.js';
import type { DeliveryTarget } from '../types.js';
import type { CommandHandlerContext, EnsureSessionFn, ParsedSlashCommand } from './types.js';

export async function handleModelCommand(
  ctx: CommandHandlerContext,
  adapter: ChannelAdapter,
  target: DeliveryTarget,
  parsed: ParsedSlashCommand,
  ensureSession: EnsureSessionFn,
  actor?: { chatType: 'p2p' | 'group'; senderId?: string },
): Promise<boolean> {
  const actorCtx = actor ?? { chatType: target.chatType };
  switch (parsed.name) {
    case 'model': {
      const fbMatch = /^fallback(?:\s+([\s\S]*))?$/i.exec(parsed.args.trim());
      if (fbMatch) {
        const fbSub = (fbMatch[1] ?? '').trim().split(/\s+/)[0]?.toLowerCase() ?? 'list';
        if (!['', 'list', 'show', 'status'].includes(fbSub)) {
          const adminCheck = ctx.checkAdminAccess(adapter, actorCtx);
          if (!adminCheck.allowed) {
            await adapter.sendText(target, `🔒 ${adminCheck.reason ?? '无权限修改模型回退策略'}`);
            return true;
          }
        }
        await handleModelFallbackCommand(ctx, adapter, target, fbMatch[1] ?? '');
        return true;
      }
      await handleConfigSwitch(ctx, adapter, target, 'model', parsed.args, ensureSession);
      return true;
    }

    case 'effort': {
      await handleConfigSwitch(ctx, adapter, target, 'thought_level', parsed.args, ensureSession);
      return true;
    }

    case 'permission':
    case 'mode': {
      if (['smart', 'turbo', 'strict'].includes(parsed.args.toLowerCase())) {
        const adminCheck = ctx.checkAdminAccess(adapter, actorCtx);
        if (!adminCheck.allowed) {
          await adapter.sendText(target, `🔒 ${adminCheck.reason ?? '无权限修改审批策略'}`);
          return true;
        }
        await handleApprovalSwitch(ctx, adapter, target, parsed.args.toLowerCase());
      } else {
        await handleConfigSwitch(ctx, adapter, target, 'mode', parsed.args, ensureSession);
      }
      return true;
    }

    case 'approval': {
      const adminCheck = ctx.checkAdminAccess(adapter, actorCtx);
      if (!adminCheck.allowed) {
        await adapter.sendText(target, `🔒 ${adminCheck.reason ?? '无权限修改审批策略'}`);
        return true;
      }
      await handleApprovalSwitch(ctx, adapter, target, parsed.args);
      return true;
    }

    case 'turbo': {
      const adminCheck = ctx.checkAdminAccess(adapter, actorCtx);
      if (!adminCheck.allowed) {
        await adapter.sendText(target, `🔒 ${adminCheck.reason ?? '无权限修改审批策略'}`);
        return true;
      }
      await handleApprovalSwitch(ctx, adapter, target, 'turbo');
      return true;
    }

    case 'smart': {
      const adminCheck = ctx.checkAdminAccess(adapter, actorCtx);
      if (!adminCheck.allowed) {
        await adapter.sendText(target, `🔒 ${adminCheck.reason ?? '无权限修改审批策略'}`);
        return true;
      }
      await handleApprovalSwitch(ctx, adapter, target, 'smart');
      return true;
    }

    default:
      return false;
  }
}

export async function handleModelFallbackCommand(
  ctx: CommandHandlerContext,
  adapter: ChannelAdapter,
  target: DeliveryTarget,
  args: string,
): Promise<void> {
  const botId = adapter.botId;
  const registry = new BotRegistry(ctx.deps.customHome);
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
      `- **低额度预切换阈值**: ${fb.onQuotaBelowPct > 0 ? `< ${fb.onQuotaBelowPct}%` : '关闭 (0%)'}`,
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

export async function handleConfigSwitch(
  ctx: CommandHandlerContext,
  adapter: ChannelAdapter,
  target: DeliveryTarget,
  configId: 'model' | 'thought_level' | 'mode',
  arg: string,
  ensureSession: EnsureSessionFn,
): Promise<void> {
  const botId = adapter.botId;
  const { sessionId, configOptions } = await ensureSession(botId, target);
  const allOpts = configOptions.length ? configOptions : ctx.getCachedConfigOptions(target.chatKey);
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

  const client = await ctx.deps.runtimePool.getClient(botId);
  const res = await client.setConfigOption(sessionId, configId, chosen.value);
  const nextOpts = res.configOptions ?? allOpts;
  if (res.configOptions) {
    ctx.cacheConfigOptions(target.chatKey, res.configOptions);
  }
  const effectiveValue =
    nextOpts.find((o) => o.id === configId)?.currentValue ?? chosen.value;
  persistConfigSelection(ctx, botId, target, configId, effectiveValue);
  await adapter.sendText(
    target,
    `✅ 已将 **${opt.name}** 切换为 \`${effectiveValue}\` (${chosen.name})，并已保存为当前 Bot 的默认配置（后续 \`/new\` 新会话自动生效）。`,
  );
}

export async function handleApprovalSwitch(
  ctx: CommandHandlerContext,
  adapter: ChannelAdapter,
  target: DeliveryTarget,
  arg: string,
): Promise<void> {
  const botId = adapter.botId;
  const registry = new BotRegistry(ctx.deps.customHome);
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

export function persistConfigSelection(
  ctx: CommandHandlerContext,
  botId: string,
  target: DeliveryTarget,
  configId: string,
  value: string,
): void {
  const registry = new BotRegistry(ctx.deps.customHome);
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

  const existing = ctx.deps.sessionStore.getSession(botId, target.chatKey);
  if (!existing) return;
  ctx.deps.sessionStore.saveSession(botId, {
    chatKey: target.chatKey,
    channelId: target.channelId,
    agySessionId: existing.agySessionId,
    model: configId === 'model' ? value : existing.model,
    effort: configId === 'thought_level' ? value : existing.effort,
    mode: configId === 'mode' ? value : existing.mode,
  });
}
