import { randomBytes } from 'node:crypto';
import type { QuotaAlertConfig } from '../../config/schema.js';
import type { CronJobRecord } from '../../memory/sqlite-store.js';
import {
  formatUsageMarkdown,
  type AgyUsageResult,
} from '../../runtime/usage-fetcher.js';
import { formatScheduledTime } from '../../scheduler/cron-expr.js';
import {
  formatQuotaAlertMarkdown,
  type QuotaAlertFinding,
} from '../../scheduler/quota-monitor.js';
import type {
  ApprovalDecision,
  ApprovalPrompt,
  EvolutionProposalView,
  MenuState,
  QuestionAnswer,
  QuestionPrompt,
} from '../../semantic/types.js';
import type {
  TelegramInlineKeyboardButton,
  TelegramInlineKeyboardMarkup,
} from './telegram-api.js';

export interface TelegramCallbackEntry {
  value: Record<string, unknown>;
  selectedOption?: string;
  createdAt: number;
  chatId?: string;
  messageId?: string;
}

export interface TelegramCallbackScope {
  chatId?: string;
  messageId?: string;
}

const DEFAULT_CALLBACK_TTL_MS = 24 * 60 * 60 * 1000;

function isPriorityCallback(entry: TelegramCallbackEntry): boolean {
  const kind = entry.value?.kind;
  return kind === 'approval' || kind === 'question' || kind === 'evolution';
}

/**
 * Telegram restricts `callback_data` to 64 UTF-8 bytes.
 * This bounded registry maps compact opaque callback IDs (`cb_<10hex>`) to rich action payloads,
 * enforcing TTL expiry, priority retention for pending approvals, and optional chat/message ownership.
 */
export class TelegramCallbackRegistry {
  private readonly entries = new Map<string, TelegramCallbackEntry>();

  constructor(
    private readonly maxEntries = 2000,
    private readonly ttlMs = DEFAULT_CALLBACK_TTL_MS,
  ) {}

  register(
    value: Record<string, unknown>,
    selectedOption?: string,
    scope?: TelegramCallbackScope,
  ): string {
    const now = Date.now();
    this.pruneExpired(now);

    const id = `cb_${randomBytes(5).toString('hex')}`;
    this.entries.set(id, {
      value,
      selectedOption,
      createdAt: now,
      chatId: scope?.chatId,
      messageId: scope?.messageId,
    });

    while (this.entries.size > this.maxEntries) {
      this.evictOne();
    }
    return id;
  }

  bindMarkupScope(
    replyMarkup: TelegramInlineKeyboardMarkup | undefined,
    scope: TelegramCallbackScope,
  ): void {
    if (!replyMarkup) return;
    for (const row of replyMarkup.inline_keyboard) {
      for (const btn of row) {
        const entry = this.entries.get(btn.callback_data);
        if (!entry) continue;
        if (scope.chatId !== undefined) entry.chatId = scope.chatId;
        if (scope.messageId !== undefined) entry.messageId = scope.messageId;
      }
    }
  }

  resolve(callbackData: string, scope?: TelegramCallbackScope): TelegramCallbackEntry | undefined {
    const entry = this.entries.get(callbackData);
    if (!entry) return undefined;
    if (Date.now() - entry.createdAt > this.ttlMs) {
      this.entries.delete(callbackData);
      return undefined;
    }
    if (entry.chatId !== undefined && scope?.chatId !== undefined && entry.chatId !== scope.chatId) {
      return undefined;
    }
    if (
      entry.messageId !== undefined &&
      scope?.messageId !== undefined &&
      entry.messageId !== scope.messageId
    ) {
      return undefined;
    }
    return entry;
  }

  get size(): number {
    return this.entries.size;
  }

  private pruneExpired(now: number): void {
    const cutoff = now - this.ttlMs;
    for (const [k, entry] of this.entries) {
      if (entry.createdAt < cutoff) {
        this.entries.delete(k);
      } else {
        break;
      }
    }
  }

  private evictOne(): void {
    for (const [k, entry] of this.entries) {
      if (!isPriorityCallback(entry)) {
        this.entries.delete(k);
        return;
      }
    }
    const oldestKey = this.entries.keys().next().value;
    if (oldestKey) {
      this.entries.delete(oldestKey);
    }
  }
}

export function escapeTelegramHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Lightweight, safe Markdown -> Telegram HTML formatter.
 * Preserves fenced code blocks, inline code, bold, italic, and standard links without risking unclosed tags.
 */
export function renderTelegramHtml(markdown: string): string {
  const placeholders: string[] = [];
  const stash = (html: string): string => {
    const idx = placeholders.length;
    placeholders.push(html);
    return `\u0000TGPH${idx}\u0000`;
  };

  let text = markdown.replace(/\r\n/g, '\n');

  // 1. Stash fenced code blocks
  text = text.replace(/```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g, (_m, lang: string, code: string) => {
    const cleanCode = escapeTelegramHtml(code.replace(/\n$/, ''));
    const langAttr = lang ? ` class="language-${escapeTelegramHtml(lang)}"` : '';
    return stash(`<pre><code${langAttr}>${cleanCode}</code></pre>`);
  });

  // 2. Stash inline code
  text = text.replace(/`([^`\n]+)`/g, (_m, code: string) => {
    return stash(`<code>${escapeTelegramHtml(code)}</code>`);
  });

  // 3. Stash markdown links [label](https://...)
  text = text.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label: string, url: string) => {
    const safeUrl = url.replace(/"/g, '%22');
    return stash(`<a href="${escapeTelegramHtml(safeUrl)}">${escapeTelegramHtml(label)}</a>`);
  });

  // 4. Escape remaining raw HTML characters
  text = escapeTelegramHtml(text);

  // 5. Bold **text**
  text = text.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');

  // 6. Headings -> bold lines (strip inner <b>/</b> to avoid nested <b><b>)
  text = text.replace(/^#{1,6}\s+(.+)$/gm, (_m, heading: string) => {
    const cleaned = heading.replace(/<\/?b>/g, '').trim();
    return `<b>${cleaned}</b>`;
  });

  // 7. Restore placeholders
  text = text.replace(/\u0000TGPH(\d+)\u0000/g, (_m, idxStr: string) => {
    return placeholders[Number(idxStr)] ?? '';
  });

  return text;
}

export function splitTelegramText(text: string, maxChars = 4000): string[] {
  const trimmed = text.trim();
  if (!trimmed) return ['(empty)'];
  if (trimmed.length <= maxChars) return [trimmed];

  const chunks: string[] = [];
  let remaining = trimmed;

  while (remaining.length > maxChars) {
    let splitAt = remaining.lastIndexOf('\n\n', maxChars);
    if (splitAt < Math.floor(maxChars * 0.4)) {
      splitAt = remaining.lastIndexOf('\n', maxChars);
    }
    if (splitAt < Math.floor(maxChars * 0.4)) {
      splitAt = remaining.lastIndexOf(' ', maxChars);
    }
    if (splitAt <= 0) {
      splitAt = maxChars;
    }
    if (splitAt > 0 && splitAt < remaining.length) {
      const before = remaining.charCodeAt(splitAt - 1);
      const after = remaining.charCodeAt(splitAt);
      if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) {
        splitAt -= 1;
      }
    }
    chunks.push(remaining.slice(0, splitAt).trimEnd());
    remaining = remaining.slice(splitAt).trimStart();
  }

  if (remaining.length > 0) {
    chunks.push(remaining);
  }
  return chunks;
}

export interface RenderedTelegramMessage {
  html: string;
  replyMarkup?: TelegramInlineKeyboardMarkup;
}

function makeButton(
  registry: TelegramCallbackRegistry,
  text: string,
  value: Record<string, unknown>,
  selectedOption?: string,
): TelegramInlineKeyboardButton {
  return {
    text,
    callback_data: registry.register(value, selectedOption),
  };
}

function chunkButtons(
  buttons: TelegramInlineKeyboardButton[],
  perRow = 2,
): TelegramInlineKeyboardButton[][] {
  const rows: TelegramInlineKeyboardButton[][] = [];
  for (let i = 0; i < buttons.length; i += perRow) {
    rows.push(buttons.slice(i, i + perRow));
  }
  return rows;
}

export function renderApprovalMessage(
  registry: TelegramCallbackRegistry,
  req: ApprovalPrompt,
  resolved?: ApprovalDecision,
): RenderedTelegramMessage {
  const lines = [
    resolved ? '<b>工具执行审批（已处理）</b>' : '⚠️ <b>需要工具执行审批</b>',
    '',
    `<b>操作</b>: ${escapeTelegramHtml(req.toolTitle)}${req.toolKind ? ` (<code>${escapeTelegramHtml(req.toolKind)}</code>)` : ''}`,
  ];
  if (req.inputSummary) {
    const clipped = req.inputSummary.length > 900 ? `${req.inputSummary.slice(0, 900)}…` : req.inputSummary;
    lines.push(`<pre><code>${escapeTelegramHtml(clipped)}</code></pre>`);
  }

  if (resolved) {
    const badge =
      resolved.outcome === 'selected'
        ? `✅ <b>已处理</b>：${escapeTelegramHtml(resolved.label ?? resolved.optionId ?? '')}`
        : `❌ <b>已拒绝 / 取消</b>${resolved.label ? `：${escapeTelegramHtml(resolved.label)}` : ''}`;
    lines.push('', badge);
    return { html: lines.join('\n') };
  }

  const buttons = req.options.map((o) =>
    makeButton(registry, o.name, {
      kind: 'approval',
      requestId: req.requestId,
      optionId: o.optionId,
      label: o.name,
    }),
  );

  return {
    html: lines.join('\n'),
    replyMarkup: buttons.length > 0 ? { inline_keyboard: chunkButtons(buttons, 2) } : undefined,
  };
}

export function renderQuestionMessage(
  registry: TelegramCallbackRegistry,
  req: QuestionPrompt,
  answered?: QuestionAnswer,
): RenderedTelegramMessage {
  const lines = [
    answered
      ? `<b>${escapeTelegramHtml(req.title)}（${answered.action === 'accept' ? '已回复' : '已取消'}）</b>`
      : `❓ <b>${escapeTelegramHtml(req.title)}</b>`,
    '',
    renderTelegramHtml(req.prompt),
  ];

  if (answered) {
    lines.push(
      '',
      answered.action === 'accept'
        ? `✅ <b>已选择</b>：${escapeTelegramHtml(answered.selectedOptionId ?? answered.text ?? '')}`
        : '❌ <b>已取消</b>',
    );
    return { html: lines.join('\n') };
  }

  const buttons =
    req.options.length > 0
      ? req.options.slice(0, 6).map((o) =>
          makeButton(registry, o.label, {
            kind: 'question',
            requestId: req.requestId,
            optionId: o.id,
          }),
        )
      : [
          makeButton(registry, '✅ 确认继续', {
            kind: 'question',
            requestId: req.requestId,
            optionId: 'confirm',
          }),
          makeButton(registry, '❌ 取消', {
            kind: 'question',
            requestId: req.requestId,
          }),
        ];

  return {
    html: lines.join('\n'),
    replyMarkup: { inline_keyboard: chunkButtons(buttons, 2) },
  };
}

export function renderEvolutionProposalMessage(
  registry: TelegramCallbackRegistry,
  proposal: EvolutionProposalView,
  resolution?: { status: 'applied' | 'rejected'; detail?: string },
): RenderedTelegramMessage {
  const typeLabel =
    proposal.targetType === 'skill_create'
      ? '新建技能'
      : proposal.targetType === 'skill_patch'
        ? '修订技能'
        : '更新规则';
  const previewDiff =
    proposal.diffText.length > 1400
      ? `${proposal.diffText.slice(0, 1400)}\n... (已截断)`
      : proposal.diffText;

  const lines = [
    resolution
      ? `🧬 <b>自进化提案（${resolution.status === 'applied' ? '已生效' : '已拒绝'}）</b>`
      : `🧬 <b>自进化提案待审批 · ${escapeTelegramHtml(proposal.targetName)}</b>`,
    '',
    `<b>类型</b>: ${typeLabel} · <b>目标</b>: <code>${escapeTelegramHtml(proposal.targetName)}</code> · <b>ID</b>: <code>${escapeTelegramHtml(proposal.id)}</code>`,
    `<b>提炼依据</b>: ${escapeTelegramHtml(proposal.rationale)}`,
    `<pre><code>${escapeTelegramHtml(previewDiff)}</code></pre>`,
  ];

  if (resolution) {
    lines.push(
      '',
      resolution.status === 'applied'
        ? `✅ <b>已批准生效</b>${resolution.detail ? `（${escapeTelegramHtml(resolution.detail)}）` : ''}`
        : '🚫 <b>已拒绝该提案</b>',
    );
    return { html: lines.join('\n') };
  }

  const row = [
    makeButton(registry, '✅ 批准生效', {
      kind: 'evolution',
      action: 'approve',
      botId: proposal.botId,
      proposalId: proposal.id,
    }),
    makeButton(registry, '❌ 拒绝', {
      kind: 'evolution',
      action: 'reject',
      botId: proposal.botId,
      proposalId: proposal.id,
    }),
    makeButton(registry, '📄 查看全文', {
      kind: 'evolution',
      action: 'view_full',
      botId: proposal.botId,
      proposalId: proposal.id,
    }),
  ];

  return {
    html: lines.join('\n'),
    replyMarkup: { inline_keyboard: [row] },
  };
}

export function renderMenuMessage(
  registry: TelegramCallbackRegistry,
  state: MenuState,
): RenderedTelegramMessage {
  const lines = [
    `🎛️ <b>控制台 · ${escapeTelegramHtml(state.botName)}</b>`,
    '',
    `<b>Bot</b>: <code>${escapeTelegramHtml(state.botId)}</code> · <b>记忆</b>: ${state.memoryCount} 条 · <b>技能</b>: ${state.skillCount} 个 · <b>待审提案</b>: ${state.pendingProposals}`,
    `<b>审批策略</b>: <code>${escapeTelegramHtml(state.approvalPolicy)}</code>`,
  ];

  for (const opt of state.configOptions) {
    lines.push(`<b>${escapeTelegramHtml(opt.name)}</b>: <code>${escapeTelegramHtml(opt.currentValue || 'auto')}</code>`);
  }

  const keyboard: TelegramInlineKeyboardButton[][] = [
    [
      makeButton(registry, '🆕 新会话', { kind: 'menu', action: 'menu_new_session' }),
      makeButton(registry, '🛑 停止任务', { kind: 'menu', action: 'menu_stop' }),
    ],
    [
      makeButton(registry, '🗜️ 压缩上下文', { kind: 'menu', action: 'menu_compact' }),
      makeButton(registry, '🧬 立即反思', { kind: 'menu', action: 'menu_evolve' }),
    ],
    [
      makeButton(registry, '📊 状态面板', { kind: 'menu', action: 'menu_status' }),
      makeButton(registry, '📈 订阅额度', { kind: 'menu', action: 'menu_usage' }),
    ],
    [
      makeButton(
        registry,
        `${state.approvalPolicy === 'smart' ? '✓ ' : ''}smart`,
        { kind: 'menu', action: 'menu_set_approval' },
        'smart',
      ),
      makeButton(
        registry,
        `${state.approvalPolicy === 'turbo' ? '✓ ' : ''}turbo`,
        { kind: 'menu', action: 'menu_set_approval' },
        'turbo',
      ),
      makeButton(
        registry,
        `${state.approvalPolicy === 'strict' ? '✓ ' : ''}strict`,
        { kind: 'menu', action: 'menu_set_approval' },
        'strict',
      ),
    ],
  ];

  return {
    html: lines.join('\n'),
    replyMarkup: { inline_keyboard: keyboard },
  };
}

export function renderUsageMessage(
  registry: TelegramCallbackRegistry,
  usage: AgyUsageResult,
): RenderedTelegramMessage {
  return {
    html: renderTelegramHtml(formatUsageMarkdown(usage)),
    replyMarkup: {
      inline_keyboard: [
        [makeButton(registry, '🔄 刷新额度', { kind: 'usage', action: 'usage_refresh' })],
      ],
    },
  };
}

export function renderCronListMessage(
  registry: TelegramCallbackRegistry,
  jobs: CronJobRecord[],
  botName: string,
): RenderedTelegramMessage {
  const lines = [`⏰ <b>定时任务 · ${escapeTelegramHtml(botName)}</b> (${jobs.length})`, ''];
  const keyboard: TelegramInlineKeyboardButton[][] = [];

  if (jobs.length === 0) {
    lines.push('暂无定时任务。使用 <code>/cron add "0 9 * * *" 汇报今日计划</code> 创建。');
  } else {
    for (const job of jobs.slice(0, 8)) {
      const icon = job.enabled ? '🟢' : '⏸️';
      const nextStr = job.nextRunAt ? formatScheduledTime(job.nextRunAt, job.timezone) : '已暂停';
      lines.push(
        `${icon} <b>${escapeTelegramHtml(job.name)}</b> (<code>${escapeTelegramHtml(job.id)}</code>)`,
        `   <code>${escapeTelegramHtml(job.schedule)}</code> · 下次: ${escapeTelegramHtml(nextStr)}`,
      );
      keyboard.push([
        makeButton(registry, `▶️ ${job.name.slice(0, 14)}`, {
          kind: 'cron',
          action: 'cron_run',
          jobId: job.id,
        }),
        makeButton(registry, job.enabled ? '⏸️ 暂停' : '▶️ 恢复', {
          kind: 'cron',
          action: job.enabled ? 'cron_pause' : 'cron_resume',
          jobId: job.id,
        }),
      ]);
    }
  }

  keyboard.push([
    makeButton(registry, '🔄 刷新列表', { kind: 'cron', action: 'cron_refresh' }),
  ]);

  return {
    html: lines.join('\n'),
    replyMarkup: { inline_keyboard: keyboard },
  };
}

export function renderQuotaAlertMessage(
  registry: TelegramCallbackRegistry,
  findings: QuotaAlertFinding[],
): RenderedTelegramMessage {
  const md = formatQuotaAlertMarkdown(findings);
  return {
    html: renderTelegramHtml(md),
    replyMarkup: {
      inline_keyboard: [
        [
          makeButton(registry, '📈 查看完整额度', { kind: 'menu', action: 'menu_usage' }),
          makeButton(registry, '⚙️ 提醒规则', { kind: 'quota', action: 'quota_show' }),
        ],
      ],
    },
  };
}

export function renderQuotaConfigMessage(
  registry: TelegramCallbackRegistry,
  config: QuotaAlertConfig,
  botName: string,
): RenderedTelegramMessage {
  const lines = [
    `🔔 <b>额度提醒配置 · ${escapeTelegramHtml(botName)}</b>`,
    '',
    `<b>状态</b>: ${config.enabled ? '✅ 已开启' : '⏸️ 未开启'}`,
    `<b>低额度预警线</b>: ≤ ${config.lowThresholdPct}%（严重 ≤ ${config.criticalThresholdPct}%）`,
    `<b>周额重置前余量提醒</b>: ${config.preResetHours > 0 ? `≤ ${config.preResetHours}h 且余量 ≥ ${config.preResetMinRemainingPct}%` : '已关闭'}`,
    `<b>监控窗口</b>: <code>${escapeTelegramHtml(config.monitorWindows.join(', '))}</code> · 每 ${config.checkIntervalMinutes} 分钟巡检`,
  ];

  return {
    html: lines.join('\n'),
    replyMarkup: {
      inline_keyboard: [
        [
          makeButton(registry, config.enabled ? '⏸️ 关闭提醒' : '✅ 开启提醒', {
            kind: 'quota',
            action: config.enabled ? 'quota_off' : 'quota_on',
          }),
          makeButton(registry, '🔍 立即检测', { kind: 'quota', action: 'quota_check' }),
        ],
      ],
    },
  };
}
