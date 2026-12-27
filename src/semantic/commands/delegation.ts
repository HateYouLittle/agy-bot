import { BotRegistry } from '../../bots/bot-registry.js';
import type { TaskRunRecord } from '../../memory/sqlite-store.js';
import type { ChannelAdapter } from '../channel-adapter.js';
import type { DeliveryTarget, InboundMessage } from '../types.js';
import type { CommandHandlerContext, ParsedSlashCommand } from './types.js';

export interface ParsedAskArgs {
  targetBotId: string;
  mode: 'sync' | 'async';
  continueLatest: boolean;
  task: string;
}

const ASK_USAGE = '用法：`/ask <botId> [--async] [--continue] <任务描述>`';

export function parseAskArgs(rawArgs: string): ParsedAskArgs | null {
  let rest = rawArgs.trim();
  if (!rest) return null;

  const firstMatch = /^(\S+)(?:\s+([\s\S]*))?$/.exec(rest);
  if (!firstMatch) return null;

  const targetBotId = firstMatch[1].trim();
  if (!targetBotId || targetBotId.startsWith('-')) return null;

  rest = (firstMatch[2] ?? '').trim();
  let mode: 'sync' | 'async' = 'sync';
  let continueLatest = false;

  while (rest.startsWith('--') || rest === '-c' || rest.startsWith('-c ')) {
    const flagMatch = /^(--async|--continue|-c)(?:\s+([\s\S]*))?$/.exec(rest);
    if (!flagMatch) break;
    const flag = flagMatch[1];
    if (flag === '--async') {
      mode = 'async';
    } else if (flag === '--continue' || flag === '-c') {
      continueLatest = true;
    }
    rest = (flagMatch[2] ?? '').trim();
  }

  if (!rest) return null;
  return { targetBotId, mode, continueLatest, task: rest };
}

export async function handleDelegationDomainCommand(
  ctx: CommandHandlerContext,
  adapter: ChannelAdapter,
  message: InboundMessage,
  parsed: ParsedSlashCommand,
): Promise<boolean> {
  if (parsed.name === 'tasks') {
    await handleTasksCommand(ctx, adapter, message.target, parsed.args);
    return true;
  }

  if (parsed.name === 'ask') {
    await handleAskCommand(ctx, adapter, message, parsed.args);
    return true;
  }

  return false;
}

export async function handleAskCommand(
  ctx: CommandHandlerContext,
  adapter: ChannelAdapter,
  message: InboundMessage,
  args: string,
): Promise<void> {
  const target = message.target;
  const parsed = parseAskArgs(args);
  if (!parsed) {
    await adapter.sendText(
      target,
      `${ASK_USAGE}\n示例：\n- \`/ask coder 修复 login.ts 的类型错误\`\n- \`/ask researcher --async 调研最新 ACP 协议变化\`\n- \`/ask coder --continue 顺便补上单元测试\``,
    );
    return;
  }

  if (!ctx.deps.onDelegate) {
    await adapter.sendText(target, 'ℹ️ 当前未启用多 Bot 协作委派引擎。');
    return;
  }

  const sourceBotId = adapter.botId;
  const shortTaskHeader = `委派 ${sourceBotId} → ${parsed.targetBotId}`;

  let result;
  try {
    result = await ctx.deps.onDelegate({
      sourceBotId,
      targetBotId: parsed.targetBotId,
      task: parsed.task,
      mode: parsed.mode,
      continueLatest: parsed.continueLatest || undefined,
      sourceChatKey: target.chatKey,
      originChannelId: target.channelId,
      originChatId: target.chatId,
      originChatType: target.chatType,
      originUserId: message.senderId,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await adapter.sendText(target, `❌ 委派失败（\`${parsed.targetBotId}\`）：${msg}`);
    return;
  }

  const shortId = result.taskId.slice(0, 12);
  const modelPart = result.actualModel
    ? result.fallbackReason
      ? `\`${result.actualModel}\`（回退：${result.fallbackReason}）`
      : `\`${result.actualModel}\``
    : null;

  if (parsed.mode === 'async' || result.status === 'running' || result.status === 'queued') {
    const lines = [
      `已派发后台任务给 **${result.targetBotId}**`,
      `- **Task ID**: \`${shortId}\``,
      `- **状态**: \`${result.status}\``,
      ...(result.sessionId ? [`- **Session**: \`${result.sessionId.slice(0, 12)}\``] : []),
      ...(modelPart ? [`- **模型**: ${modelPart}`] : []),
      '',
      `_完成后将自动通知当前聊天；可通过 \`/tasks active\` 查看进度或 \`/tasks cancel ${shortId}\` 取消。_`,
    ];
    await adapter.sendStatusCard(target, `📤 ${shortTaskHeader}（后台运行中）`, lines.join('\n'));
    return;
  }

  if (result.status === 'failed' || result.status === 'cancelled' || result.status === 'interrupted') {
    const errDetail = result.error || result.summary || '任务未完成';
    await adapter.sendText(
      target,
      `❌ 委派任务 \`${shortId}\`（→ \`${result.targetBotId}\`）${result.status}：${errDetail}`,
    );
    return;
  }

  const duration = formatTaskDuration(result.durationMs);
  const metaParts = [`Task \`${shortId}\``, `状态 \`${result.status}\``, `耗时 ${duration}`];
  if (modelPart) metaParts.push(`模型 ${modelPart}`);

  const body = (result.response || result.summary || '（无输出内容）').trim();
  await adapter.sendStatusCard(
    target,
    `🤝 ${shortTaskHeader}`,
    `${metaParts.join(' · ')}\n\n${body}`,
  );
}

function resolveTaskByRef(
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

export function formatTaskDuration(ms?: number | null): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const min = Math.floor(sec / 60);
  const remSec = Math.round(sec % 60);
  return `${min}m${remSec}s`;
}

export function formatTaskLine(task: TaskRunRecord, depth = 0): string {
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
      ? formatTaskDuration(Date.now() - task.startedAt)
      : formatTaskDuration(task.durationMs);
  const targetPart = task.targetBotId ? ` → \`${task.targetBotId}\`` : '';
  const titlePart = task.title ? ` — ${task.title.slice(0, 40)}` : '';
  const prefix = depth > 0 ? `${'  '.repeat(depth - 1)}└─ ` : '';
  const detailIndent = depth > 0 ? `${'  '.repeat(depth)}   ` : '   ';
  const errPart =
    task.errorMessage && (task.status === 'failed' || task.status === 'interrupted')
      ? `\n${detailIndent}错误：${task.errorMessage.slice(0, 100)}`
      : task.fallbackReason
        ? `\n${detailIndent}回退：${task.fallbackReason.slice(0, 100)}`
        : '';
  return `${prefix}${icon} \`${shortId}\` · \`${task.kind}\`${targetPart} · ${modelLabel} · ${duration}${titlePart}${errPart}`;
}

export function buildTaskHierarchyLines(tasks: TaskRunRecord[]): string[] {
  const byId = new Map<string, TaskRunRecord>();
  for (const task of tasks) {
    byId.set(task.taskId, task);
  }

  const childrenMap = new Map<string, TaskRunRecord[]>();
  const roots: TaskRunRecord[] = [];
  for (const task of tasks) {
    const parentId = task.parentTaskId ?? undefined;
    if (parentId && parentId !== task.taskId && byId.has(parentId)) {
      const list = childrenMap.get(parentId) ?? [];
      list.push(task);
      childrenMap.set(parentId, list);
    } else {
      roots.push(task);
    }
  }

  const lines: string[] = [];
  const visited = new Set<string>();
  const visit = (task: TaskRunRecord, depth: number) => {
    if (visited.has(task.taskId)) return;
    visited.add(task.taskId);
    lines.push(formatTaskLine(task, depth));
    const children = childrenMap.get(task.taskId);
    if (children) {
      for (const child of children) {
        visit(child, depth + 1);
      }
    }
  };

  for (const root of roots) {
    visit(root, 0);
  }
  for (const task of tasks) {
    if (!visited.has(task.taskId)) {
      visit(task, 0);
    }
  }
  return lines;
}

export async function handleTasksCommand(
  ctx: CommandHandlerContext,
  adapter: ChannelAdapter,
  target: DeliveryTarget,
  args: string,
): Promise<void> {
  const botId = adapter.botId;
  const bot = new BotRegistry(ctx.deps.customHome).getBot(botId);
  const store = ctx.deps.sessionStore.getStore(botId);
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
    const lines = buildTaskHierarchyLines(tasks);
    lines.push('', '_发送 `/tasks cancel <任务ID或前缀>` 可取消活跃任务。_');
    await adapter.sendStatusCard(
      target,
      `活跃任务 · ${bot.name} (${tasks.length})`,
      lines.join('\n'),
    );
    return;
  }

  if (sub === 'recent' || sub === 'list' || sub === 'ls') {
    const tasks = store.listTaskRuns({ limit: 10 });
    if (tasks.length === 0) {
      await adapter.sendText(target, '暂无任务记录。');
      return;
    }
    const lines = buildTaskHierarchyLines(tasks);
    lines.push('', '_发送 `/tasks active` 仅看活跃任务，`/tasks cancel <ID>` 取消任务。_');
    await adapter.sendStatusCard(
      target,
      `近期任务 · ${bot.name} (${tasks.length})`,
      lines.join('\n'),
    );
    return;
  }

  if (sub === 'cancel' || sub === 'stop' || sub === 'abort') {
    if (!rest) {
      await adapter.sendText(target, '用法：`/tasks cancel <任务 ID 或唯一前缀>`');
      return;
    }
    const resolved = resolveTaskByRef(store.listTaskRuns({ limit: 200 }), rest);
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
    if (ctx.deps.onCancelTask) {
      cancelled = Boolean(await ctx.deps.onCancelTask(botId, task.taskId));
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
      '- `/tasks` 或 `/tasks recent` — 查看最近 10 条任务记录（含父子委派树）',
      '- `/tasks active` — 查看当前活跃/排队中的任务',
      '- `/tasks cancel <taskId>` — 按完整 ID 或唯一前缀取消活跃任务',
    ].join('\n'),
  );
}
