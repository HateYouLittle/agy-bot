import { existsSync, readdirSync } from 'node:fs';
import { BotRegistry } from '../bots/bot-registry.js';
import { GitVersioner } from '../bots/git-versioner.js';
import { getBotPaths } from '../config/paths.js';
import type { BotConfig } from '../config/schema.js';
import type { AcpConfigOption } from '../runtime/acp-protocol.js';
import type { BotRuntimePool } from '../runtime/bot-runtime-pool.js';
import {
  fetchAgyUsage,
  formatUsageMarkdown,
  type AgyUsageResult,
} from '../runtime/usage-fetcher.js';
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
  onCompactRequested?: (botId: string, target: DeliveryTarget) => Promise<void>;
  onEvolveRequested?: (botId: string, target: DeliveryTarget) => Promise<string>;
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
  'steer',
  'status',
  'usage',
  'help',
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
]);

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

      case 'new': {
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

      case 'stop': {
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
        await this.handleConfigSwitch(adapter, target, 'model', parsed.args, ensureSession);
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
        const notes = parsed.args
          ? store.searchMemoryNotes(parsed.args, 10)
          : store.listMemoryNotes().slice(0, 12);
        if (notes.length === 0) {
          await adapter.sendText(
            target,
            parsed.args ? `未找到匹配「${parsed.args}」的记忆条目。` : '当前 Bot 尚无长期记忆条目。',
          );
          return true;
        }
        const lines = notes
          .map(
            (n) =>
              `- **[${n.scope}/${n.category}] ${n.key}** (权重 ${n.salience.toFixed(2)}): ${n.content}`,
          )
          .join('\n');
        await adapter.sendStatusCard(
          target,
          parsed.args ? `记忆检索：${parsed.args}` : `长期记忆概览（共 ${notes.length} 条）`,
          lines,
        );
        return true;
      }

      case 'skills': {
        const bot = new BotRegistry(this.deps.customHome).getBot(botId);
        const paths = getBotPaths(botId, this.deps.customHome);
        const localSkills = existsSync(paths.skillsDir)
          ? readdirSync(paths.skillsDir, { withFileTypes: true })
              .filter((d) => d.isDirectory() && existsSync(`${paths.skillsDir}/${d.name}/SKILL.md`))
              .map((d) => d.name)
          : [];
        const mounted = bot.isolation.mountedSharedSkills;
        const md = [
          `**私有 / 自进化技能 (${localSkills.length})**:`,
          localSkills.length ? localSkills.map((s) => `- \`${s}\``).join('\n') : '_暂无_',
          '',
          `**挂载公共池技能 (${mounted.length})**:`,
          mounted.length ? mounted.map((s) => `- \`${s}\``).join('\n') : '_暂无_',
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

      case 'status': {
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

      case 'usage': {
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

      case 'help': {
        const md = [
          '**常用交互命令**',
          '- `/m` 或 `/menu`：打开可视化交互菜单卡',
          '- `/new [标题]`：开启新会话',
          '- `/stop`：立即停止当前正在运行的任务',
          '- `/steer <指令>`：在任务运行中补充纠偏指令',
          '- `/model [名称或序号]`：查看或切换模型（自动保存为当前 Bot 默认）',
          '- `/effort [等级或序号]`：查看或切换推理深度（自动保存为当前 Bot 默认）',
          '- `/permission [模式或序号]`：查看或切换执行模式（`default` / `accept-edits` / `auto` / `plan`，自动保存为默认）',
          '- `/approval [smart|turbo|strict]`（快捷 `/turbo`、`/smart`）：切换工具审批策略（自动保存为默认）',
          '- `/history [N]`：查看当前私聊最近 N 条记录（最多 5 条）',
          '- `/compact`：压缩总结当前会话并切换干净上下文',
          '',
          '**Hermes 记忆与自进化**',
          '- `/memory [关键词]`：查看或检索当前 Bot 专属长期记忆',
          '- `/skills`：查看当前 Bot 私有技能与挂载公共技能',
          '- `/evolve`：手动触发一次后台反思与技能/记忆提炼',
          '- `/rollback [序号|SHA]`：查看快照历史或一键回滚',
          '- `/status`：查看当前 Bot 运行与渠道状态',
          '- `/usage`：查看当前 Antigravity 订阅额度与刷新时间',
        ].join('\n');
        await adapter.sendStatusCard(target, 'agy-bot 命令帮助', md);
        return true;
      }

      default:
        return false;
    }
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
