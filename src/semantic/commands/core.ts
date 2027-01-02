import { existsSync, readdirSync } from 'node:fs';
import { BotRegistry } from '../../bots/bot-registry.js';
import { getBotPaths } from '../../config/paths.js';
import type { ApprovalPolicyMode } from '../approval-policy.js';
import type { ChannelAdapter } from '../channel-adapter.js';
import type {
  CardActionEvent,
  DeliveryTarget,
  InboundMessage,
  MenuState,
} from '../types.js';
import { persistConfigSelection } from './model.js';
import type { CommandHandlerContext, EnsureSessionFn, ParsedSlashCommand } from './types.js';
import { handleMemoryCommand, handleRollbackCommand, handleSkillsCommand } from './workspace.js';

export async function handleCoreCommand(
  ctx: CommandHandlerContext,
  adapter: ChannelAdapter,
  message: InboundMessage,
  parsed: ParsedSlashCommand,
  ensureSession: EnsureSessionFn,
): Promise<boolean> {
  const botId = adapter.botId;
  const target = message.target;

  switch (parsed.name) {
    case 'm':
    case 'menu': {
      const state = await buildMenuState(ctx, botId, target, ensureSession);
      await adapter.sendMenuCard(target, state);
      return true;
    }

    case 'new':
    case 'n': {
      if (ctx.deps.dispatcher.isBusy(target.chatKey)) {
        await adapter.sendText(target, '⚠️ 当前任务仍在运行中，请先发送 /stop 停止后再开启新会话。');
        return true;
      }
      const created = await ensureSession(botId, target, {
        forceNew: true,
        title: parsed.args || `IM ${new Date().toLocaleString('zh-CN')}`,
      });
      ctx.cacheConfigOptions(target.chatKey, created.configOptions);
      await adapter.sendText(
        target,
        `✨ 已开启新会话\nSession ID: \`${created.sessionId}\``,
      );
      return true;
    }

    case 'stop':
    case 'x': {
      const active = ctx.deps.dispatcher.cancelActiveTurn(target.chatKey);
      if (!active) {
        await adapter.sendText(target, '当前没有正在运行的任务。');
        return true;
      }
      const client = ctx.deps.runtimePool.getRunningClient(botId);
      if (client && active.sessionId) {
        try {
          await client.cancel(active.sessionId);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          await adapter.sendText(target, `⚠️ 已标记本地中止，但通知运行时取消失败：${msg}`);
          return true;
        }
      }
      await adapter.sendText(target, '🛑 已发送停止信号，正在中止当前任务…');
      return true;
    }

    case 'steer': {
      if (!parsed.args) {
        await adapter.sendText(target, '用法：`/steer <补充或修正指令>`');
        return true;
      }
      const added = ctx.deps.dispatcher.addSteerInstruction(target.chatKey, parsed.args);
      if (added) {
        await adapter.sendText(target, `🧭 已记录补充指令，将在当前阶段结束后立即注入执行：\n> ${parsed.args}`);
      } else {
        await adapter.sendText(target, '当前没有运行中的任务，请直接发送消息。');
      }
      return true;
    }

    case 'history': {
      if (message.chatType !== 'p2p') {
        await adapter.sendText(target, '🔒 为保护隐私，`/history` 仅支持在私聊中使用。');
        return true;
      }
      const sess = ctx.deps.sessionStore.getSession(botId, target.chatKey);
      if (!sess) {
        await adapter.sendText(target, '当前聊天尚未建立会话记录。');
        return true;
      }
      const rawN = parsed.args ? Number(parsed.args) : 3;
      const limit = Number.isInteger(rawN) && rawN > 0 ? Math.min(rawN, 5) : 3;
      const msgs = ctx.deps.sessionStore.getStore(botId).getRecentMessages(sess.agySessionId, limit);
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
      if (ctx.deps.dispatcher.isBusy(target.chatKey)) {
        await adapter.sendText(target, '⚠️ 当前任务运行中，请等待完成或先 /stop 后再压缩上下文。');
        return true;
      }
      if (ctx.deps.onCompactRequested) {
        await ctx.deps.onCompactRequested(botId, target);
      } else {
        await adapter.sendText(target, 'ℹ️ 当前未启用会话压缩处理器。');
      }
      return true;
    }

    case 'memory': {
      const adminCheck = ctx.checkAdminAccess(adapter, {
        chatType: message.chatType,
        senderId: message.senderId,
      });
      if (!adminCheck.allowed) {
        await adapter.sendText(target, `🔒 ${adminCheck.reason ?? '无权限访问长期记忆管理'}`);
        return true;
      }
      await handleMemoryCommand(ctx, adapter, target, parsed.args);
      return true;
    }

    case 'skills': {
      await handleSkillsCommand(ctx, adapter, target, parsed.args);
      return true;
    }

    case 'rollback': {
      const adminCheck = ctx.checkAdminAccess(adapter, {
        chatType: message.chatType,
        senderId: message.senderId,
      });
      if (!adminCheck.allowed) {
        await adapter.sendText(target, `🔒 ${adminCheck.reason ?? '无权限执行回滚操作'}`);
        return true;
      }
      await handleRollbackCommand(ctx, adapter, target, parsed.args);
      return true;
    }

    case 'status':
    case 's': {
      await handleStatusCommand(ctx, adapter, target);
      return true;
    }

    case 'help':
    case 'h': {
      await handleHelpCommand(adapter, target);
      return true;
    }

    default:
      return false;
  }
}

async function handleStatusCommand(
  ctx: CommandHandlerContext,
  adapter: ChannelAdapter,
  target: DeliveryTarget,
): Promise<void> {
  const botId = adapter.botId;
  const bot = new BotRegistry(ctx.deps.customHome).getBot(botId);
  const sess = ctx.deps.sessionStore.getSession(botId, target.chatKey);
  const liveOpts = ctx.getCachedConfigOptions(target.chatKey);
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
  const store = ctx.deps.sessionStore.getStore(botId);
  const memCount = store.listMemoryNotes().length;
  const pendingProps = store.listProposals('pending').length;
  const statusInfo = adapter.getStatus();
  const busy = ctx.deps.dispatcher.isBusy(target.chatKey);
  const md = [
    `- **Bot**: ${bot.name} (\`${bot.id}\`)`,
    `- **渠道状态**: ${adapter.type} (${statusInfo.state})`,
    `- **当前会话**: ${sess ? `\`${sess.agySessionId}\`` : '_未创建_'}`,
    `- **模型 / 推理 / 模式**: \`${modelVal}\` / \`${effortVal}\` / \`${modeVal}\``,
    `- **后台反思模型**: \`${reflectionModelVal}\``,
    `- **审批策略**: \`${bot.runtime.approvalPolicy}\`（\`smart\` 智能放行读操作 / \`turbo\` 零审批 / \`strict\` 逐项审批）`,
    `- **任务状态**: ${busy ? '⏳ 执行中' : '🟢 空闲'}（排队 ${ctx.deps.dispatcher.queueDepth(target.chatKey)}）`,
    `- **长期记忆**: ${memCount} 条`,
    `- **待审批演化提案**: ${pendingProps} 个`,
  ].join('\n');
  await adapter.sendStatusCard(target, `状态面板 — ${bot.name}`, md);
}

async function handleHelpCommand(
  adapter: ChannelAdapter,
  target: DeliveryTarget,
): Promise<void> {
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
          '**协作、模型、审批与记忆**',
          '- `/ask <botId> [--async] [--continue] <任务>`：直接委派任务给指定 Bot',
          '- `/model [名称或序号]` / `/effort [等级]` / `/permission [模式]`',
          '- `/model fallback [list|set|on|off|clear|quota]`：配置备用模型自动回退',
          '- `/tasks [active|recent|cancel <ID>]`：查看或取消任务（含委派层级树）',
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
          '- `/ask <botId> [--async] [--continue] <任务>`：跨 Bot 委派任务（支持后台异步与会话续问）',
          '- `/model [名称或序号]`：查看或切换模型（自动保存为当前 Bot 默认）',
          '- `/model fallback [list|set <m1,m2>|on|off|clear|quota <pct>]`：配置备用模型与低额度自动回退',
          '- `/tasks [active|recent|cancel <ID>]`：查看或取消活跃/近期任务（含父子委派树）',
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
}

export async function buildMenuState(
  ctx: CommandHandlerContext,
  botId: string,
  target: DeliveryTarget,
  ensureSession: EnsureSessionFn,
): Promise<MenuState> {
  const bot = new BotRegistry(ctx.deps.customHome).getBot(botId);
  const ensured = await ensureSession(botId, target);
  const sess = ctx.deps.sessionStore.getSession(botId, target.chatKey);
  const store = ctx.deps.sessionStore.getStore(botId);
  const paths = getBotPaths(botId, ctx.deps.customHome);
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

export async function handleMenuCardAction(
  ctx: CommandHandlerContext,
  adapter: ChannelAdapter,
  action: CardActionEvent,
  target: DeliveryTarget,
  ensureSession: EnsureSessionFn,
): Promise<string | null> {
  const botId = adapter.botId;
  const act = String(action.value.action ?? '');

  if (act === 'menu_new_session') {
    if (ctx.deps.dispatcher.isBusy(target.chatKey)) {
      return '当前任务运行中，请先停止后再新建会话。';
    }
    const res = await ensureSession(botId, target, { forceNew: true });
    ctx.cacheConfigOptions(target.chatKey, res.configOptions);
    return `✨ 已开启新会话 (${res.sessionId.slice(0, 8)})`;
  }

  if (act === 'menu_stop') {
    const active = ctx.deps.dispatcher.cancelActiveTurn(target.chatKey);
    if (active) {
      const client = ctx.deps.runtimePool.getRunningClient(botId);
      if (client && active.sessionId) {
        await client.cancel(active.sessionId).catch(() => undefined);
      }
      return '🛑 已发送停止信号';
    }
    return '当前没有运行中的任务';
  }

  if (act === 'menu_compact') {
    const adminCheck = ctx.checkAdminAccess(adapter, {
      chatType: target.chatType,
      senderId: action.operatorId,
    });
    if (!adminCheck.allowed) {
      return `🔒 ${adminCheck.reason ?? '无权限执行会话压缩'}`;
    }
    if (ctx.deps.dispatcher.isBusy(target.chatKey)) {
      return '⚠️ 当前任务运行中，请等待完成或先 /stop 后再压缩上下文。';
    }
    if (ctx.deps.onCompactRequested) {
      void ctx.deps.onCompactRequested(botId, target).catch(async (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        await adapter.sendText(target, `❌ 会话压缩失败：${msg}`).catch(() => undefined);
      });
      return '🗜️ 已开始后台压缩交接';
    }
    return null;
  }

  if (act === 'menu_evolve') {
    const adminCheck = ctx.checkAdminAccess(adapter, {
      chatType: target.chatType,
      senderId: action.operatorId,
    });
    if (!adminCheck.allowed) {
      return `🔒 ${adminCheck.reason ?? '无权限触发自进化反思'}`;
    }
    if (ctx.deps.onEvolveRequested) {
      if (ctx.evolveInFlight.has(botId)) {
        return '⏳ 当前 Bot 正在执行自进化反思，请稍候…';
      }
      ctx.evolveInFlight.add(botId);
      void ctx.deps
        .onEvolveRequested(botId, target)
        .then((summary) => adapter.sendStatusCard(target, '自进化反思完成', summary))
        .catch(async (err) => {
          const msg = err instanceof Error ? err.message : String(err);
          await adapter.sendText(target, `❌ 自进化反思失败：${msg}`).catch(() => undefined);
        })
        .finally(() => {
          ctx.evolveInFlight.delete(botId);
        });
      return '🧬 已启动自进化反思分析';
    }
    return null;
  }

  if (act === 'menu_status') {
    await ctx.handleTextCommand(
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
    void ctx
      .handleTextCommand(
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
      )
      .catch(async (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        await adapter.sendText(target, `❌ 查询订阅额度失败：${msg}`).catch(() => undefined);
      });
    return '📈 正在查询订阅额度…';
  }

  if (act === 'menu_set_config' && action.selectedOption) {
    const configId = String(action.value.configId ?? '');
    const { sessionId, configOptions } = await ensureSession(botId, target);
    const client = await ctx.deps.runtimePool.getClient(botId);
    const updated = await client.setConfigOption(sessionId, configId, action.selectedOption);
    const nextOpts = updated.configOptions ?? configOptions;
    ctx.cacheConfigOptions(target.chatKey, nextOpts);
    const effectiveValue =
      nextOpts.find((o) => o.id === configId)?.currentValue ?? action.selectedOption;
    persistConfigSelection(ctx, botId, target, configId, effectiveValue);
    return `✅ 已切换 ${configId} → ${effectiveValue}（已保存为 Bot 默认）`;
  }

  if (act === 'menu_set_approval' && action.selectedOption) {
    const adminCheck = ctx.checkAdminAccess(adapter, {
      chatType: target.chatType,
      senderId: action.operatorId,
    });
    if (!adminCheck.allowed) {
      return `🔒 ${adminCheck.reason ?? '无权限修改审批策略'}`;
    }
    const mode = action.selectedOption as ApprovalPolicyMode;
    if (!['smart', 'turbo', 'strict'].includes(mode)) {
      return `无效的审批策略：${action.selectedOption}`;
    }
    new BotRegistry(ctx.deps.customHome).updateRuntimeDefaults(botId, {
      approvalPolicy: mode,
    });
    return `✅ 已切换审批策略 → ${mode}（已保存为 Bot 默认）`;
  }

  return null;
}
