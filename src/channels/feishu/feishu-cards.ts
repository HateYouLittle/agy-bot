import type { QuotaAlertConfig } from '../../config/schema.js';
import type { CronJobRecord } from '../../memory/sqlite-store.js';
import {
  extractGroupModels,
  formatBucketLabel,
  formatCompactResetInfo,
  formatUsageTimestamp,
  getQuotaLevel,
  type AgyUsageResult,
  type FormatUsageOptions,
} from '../../runtime/usage-fetcher.js';
import { formatScheduledTime } from '../../scheduler/cron-expr.js';
import type { QuotaAlertFinding } from '../../scheduler/quota-monitor.js';
import type {
  ApprovalDecision,
  ApprovalPrompt,
  EvolutionProposalView,
  MenuState,
  QuestionAnswer,
  QuestionPrompt,
} from '../../semantic/types.js';

function plainText(content: string) {
  return { tag: 'plain_text', content };
}

function markdown(content: string) {
  return { tag: 'markdown', content };
}

function buttonElement(
  label: string,
  value: Record<string, unknown>,
  type: 'default' | 'primary' | 'danger' = 'default',
) {
  return {
    tag: 'button',
    text: plainText(label),
    type,
    width: 'fill',
    behaviors: [{ type: 'callback', value }],
  };
}

function buttonRow(
  buttons: Array<{ label: string; value: Record<string, unknown>; type?: 'default' | 'primary' | 'danger' }>,
) {
  return {
    tag: 'column_set',
    flex_mode: 'none',
    columns: buttons.map((b) => ({
      tag: 'column',
      width: 'weighted',
      weight: 1,
      elements: [buttonElement(b.label, b.value, b.type ?? 'default')],
    })),
  };
}

/**
 * Feishu Schema 2.0 `select_static` MUST use 1-based `initial_index` (0 = none),
 * NEVER `selected: true` on options (which triggers error 230099).
 */
function initialIndex(options: Array<{ value: string }>, currentValue: string): number {
  const idx = options.findIndex((o) => o.value === currentValue);
  return idx >= 0 ? idx + 1 : 0;
}

function wrapCard(title: string, template: string, elements: unknown[]): string {
  return JSON.stringify({
    schema: '2.0',
    config: { update_multi: true },
    header: {
      title: plainText(title),
      template,
    },
    body: { elements },
  });
}

export function buildMenuCard(state: MenuState): string {
  const elements: unknown[] = [
    markdown(
      `**Bot**: ${state.botName} (\`${state.botId}\`) · **记忆**: ${state.memoryCount} 条 · **技能**: ${state.skillCount} 个 · **待审提案**: ${state.pendingProposals}`,
    ),
    buttonRow([
      { label: '🆕 新会话', value: { kind: 'menu', action: 'menu_new_session' }, type: 'primary' },
      { label: '🛑 停止任务', value: { kind: 'menu', action: 'menu_stop' }, type: 'danger' },
    ]),
    buttonRow([
      { label: '🗜️ 压缩上下文', value: { kind: 'menu', action: 'menu_compact' } },
      { label: '🧬 立即反思进化', value: { kind: 'menu', action: 'menu_evolve' } },
    ]),
    buttonRow([
      { label: '📊 状态面板', value: { kind: 'menu', action: 'menu_status' } },
      { label: '📈 订阅额度', value: { kind: 'menu', action: 'menu_usage' } },
    ]),
  ];

  for (const opt of state.configOptions) {
    if (opt.options.length === 0) continue;
    const selectOpts = opt.options.slice(0, 50).map((o) => ({
      text: plainText(o.name),
      value: o.value,
    }));
    elements.push(markdown(`**${opt.name}**`));
    elements.push({
      tag: 'select_static',
      placeholder: plainText(`选择${opt.name}`),
      initial_index: initialIndex(opt.options, opt.currentValue),
      options: selectOpts,
      behaviors: [
        {
          type: 'callback',
          value: { kind: 'menu', action: 'menu_set_config', configId: opt.id },
        },
      ],
    });
  }

  const approvalOpts = [
    { value: 'smart', name: 'smart（智能放行读操作与记忆，写/命令仍审批）' },
    { value: 'turbo', name: 'turbo（全自动零审批）' },
    { value: 'strict', name: 'strict（严格逐项审批）' },
  ];
  elements.push(markdown('**审批策略 (Approval Policy · 持久化)**'));
  elements.push({
    tag: 'select_static',
    placeholder: plainText('选择工具审批策略'),
    initial_index: initialIndex(approvalOpts, state.approvalPolicy),
    options: approvalOpts.map((o) => ({ text: plainText(o.name), value: o.value })),
    behaviors: [
      {
        type: 'callback',
        value: { kind: 'menu', action: 'menu_set_approval' },
      },
    ],
  });

  return wrapCard(`控制台 · ${state.botName}`, 'blue', elements);
}

const MAX_APPROVAL_SUMMARY_CHARS = 2500;

function formatFencedCodeBlock(lang: string, content: string, maxChars: number): string {
  let clipped = content;
  if (clipped.length > maxChars) {
    let end = maxChars;
    if (end > 0 && end < clipped.length) {
      const before = clipped.charCodeAt(end - 1);
      const after = clipped.charCodeAt(end);
      if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) {
        end -= 1;
      }
    }
    clipped = `${clipped.slice(0, end)}\n... (已截断，共 ${content.length} 字符)`;
  }
  const safe = clipped.replace(/```/g, '``\u200b`');
  return `\`\`\`${lang}\n${safe}\n\`\`\``;
}

export function buildApprovalCard(
  req: ApprovalPrompt,
  resolved?: ApprovalDecision,
): string {
  const elements: unknown[] = [
    markdown(`**操作**: ${req.toolTitle}${req.toolKind ? ` (\`${req.toolKind}\`)` : ''}`),
  ];

  if (req.inputSummary) {
    elements.push(
      markdown(formatFencedCodeBlock('json', req.inputSummary, MAX_APPROVAL_SUMMARY_CHARS)),
    );
  }

  if (resolved) {
    const badge =
      resolved.outcome === 'selected'
        ? `✅ **已处理**：${resolved.label ?? resolved.optionId}`
        : `❌ **已拒绝 / 取消**${resolved.label ? `：${resolved.label}` : ''}`;
    elements.push(markdown(badge));
    return wrapCard(
      '工具执行审批（已处理）',
      resolved.outcome === 'selected' ? 'green' : 'grey',
      elements,
    );
  }

  const buttons = req.options.map((o) => ({
    label: o.name,
    type: (o.kind.startsWith('allow') ? 'primary' : 'danger') as 'primary' | 'danger',
    value: {
      kind: 'approval',
      requestId: req.requestId,
      optionId: o.optionId,
      label: o.name,
    },
  }));
  if (buttons.length > 0) {
    elements.push(buttonRow(buttons));
  }

  return wrapCard('⚠️ 需要工具执行审批', 'orange', elements);
}

export function buildQuestionCard(
  req: QuestionPrompt,
  answered?: QuestionAnswer,
): string {
  const elements: unknown[] = [markdown(req.prompt)];

  if (answered) {
    elements.push(
      markdown(
        answered.action === 'accept'
          ? `✅ **已选择**：${answered.selectedOptionId ?? answered.text}`
          : '❌ **已取消**',
      ),
    );
    return wrapCard(
      answered.action === 'accept' ? `${req.title}（已回复）` : `${req.title}（已取消）`,
      answered.action === 'accept' ? 'green' : 'grey',
      elements,
    );
  }

  if (req.options.length > 0) {
    const buttons = req.options.slice(0, 4).map((o) => ({
      label: o.label,
      type: 'primary' as const,
      value: {
        kind: 'question',
        requestId: req.requestId,
        optionId: o.id,
      },
    }));
    elements.push(buttonRow(buttons));
  } else {
    elements.push(
      buttonRow([
        {
          label: '确认继续',
          type: 'primary',
          value: { kind: 'question', requestId: req.requestId, optionId: 'confirm' },
        },
        {
          label: '取消',
          type: 'danger',
          value: { kind: 'question', requestId: req.requestId },
        },
      ]),
    );
  }

  return wrapCard(`❓ ${req.title}`, 'indigo', elements);
}

export function buildEvolutionProposalCard(
  proposal: EvolutionProposalView,
  resolution?: { status: 'applied' | 'rejected'; detail?: string },
): string {
  const typeLabel =
    proposal.targetType === 'skill_create'
      ? '新建技能'
      : proposal.targetType === 'skill_patch'
        ? '修订技能'
        : '更新规则';

  const previewDiff =
    proposal.diffText.length > 1600
      ? `${proposal.diffText.slice(0, 1600)}\n... (完整内容点击下方按钮查看)`
      : proposal.diffText;

  const elements: unknown[] = [
    markdown(`**类型**: ${typeLabel} · **目标**: \`${proposal.targetName}\` · **提案 ID**: \`${proposal.id}\``),
    markdown(`**提炼依据**: ${proposal.rationale}`),
    markdown(`\`\`\`diff\n${previewDiff}\n\`\`\``),
  ];

  if (resolution) {
    elements.push(
      markdown(
        resolution.status === 'applied'
          ? `✅ **已批准生效**${resolution.detail ? `（${resolution.detail}）` : ''}`
          : '🚫 **已拒绝该提案**',
      ),
    );
    return wrapCard(
      `🧬 自进化提案（${resolution.status === 'applied' ? '已生效' : '已拒绝'}）`,
      resolution.status === 'applied' ? 'green' : 'grey',
      elements,
    );
  }

  elements.push(
    buttonRow([
      {
        label: '✅ 批准生效',
        type: 'primary',
        value: { kind: 'evolution', action: 'approve', botId: proposal.botId, proposalId: proposal.id },
      },
      {
        label: '❌ 拒绝',
        type: 'danger',
        value: { kind: 'evolution', action: 'reject', botId: proposal.botId, proposalId: proposal.id },
      },
      {
        label: '📄 查看全文',
        type: 'default',
        value: { kind: 'evolution', action: 'view_full', botId: proposal.botId, proposalId: proposal.id },
      },
    ]),
  );

  return wrapCard(`🧬 自进化提案待审批 · ${proposal.targetName}`, 'purple', elements);
}

export function buildStatusCard(title: string, bodyMarkdown: string, template = 'blue'): string {
  return wrapCard(title, template, [markdown(bodyMarkdown)]);
}

function getUsageBadge(usage: AgyUsageResult): { label: string; color: string } {
  const allBuckets = usage.groups.flatMap((g) => g.buckets);
  if (allBuckets.length === 0) {
    return { label: '已同步', color: 'blue' };
  }
  const minPct = Math.min(...allBuckets.map((b) => getQuotaLevel(b.remaining_fraction).pct));
  if (minPct >= 50) return { label: '额度充足', color: 'green' };
  if (minPct >= 20) return { label: '注意余量', color: 'orange' };
  return { label: '额度偏低', color: 'red' };
}

export function buildUsageCard(usage: AgyUsageResult, options?: FormatUsageOptions): string {
  const now = options?.now ?? new Date();
  const badge = getUsageBadge(usage);
  const elements: unknown[] = [];

  if (usage.groups.length === 0) {
    elements.push(
      markdown(
        usage.rawText?.trim() ? `\`\`\`text\n${usage.rawText.trim()}\n\`\`\`` : '暂无订阅额度数据。',
      ),
    );
  } else {
    usage.groups.forEach((group, gIdx) => {
      if (gIdx > 0) {
        elements.push({ tag: 'hr' });
      }

      elements.push({
        tag: 'markdown',
        text_size: 'heading-4',
        content: `**${group.name}**`,
      });

      const models = extractGroupModels(group.description);
      const caption = models.length ? models.join(' · ') : group.description?.trim();
      if (caption) {
        elements.push({
          tag: 'markdown',
          text_size: 'notation',
          content: `<font color='grey'>${caption}</font>`,
        });
      }

      for (let i = 0; i < group.buckets.length; i += 2) {
        const pair = group.buckets.slice(i, i + 2);
        elements.push({
          tag: 'column_set',
          flex_mode: 'none',
          horizontal_spacing: '8px',
          columns: pair.map((bucket) => {
            const { pct, color, filled } = getQuotaLevel(bucket.remaining_fraction);
            const label = formatBucketLabel(bucket);
            const reset = formatCompactResetInfo(bucket, now, options?.timeZone);
            const bar =
              filled <= 0
                ? `<font color='grey'>${'━'.repeat(8)}</font>`
                : filled >= 8
                  ? `<font color='${color}'>${'━'.repeat(8)}</font>`
                  : `<font color='${color}'>${'━'.repeat(filled)}</font><font color='grey'>${'━'.repeat(8 - filled)}</font>`;
            const resetLines = reset.secondary
              ? `${reset.primary}\n${reset.secondary}`
              : reset.primary;

            return {
              tag: 'column',
              width: 'weighted',
              weight: 1,
              background_style: 'grey',
              padding: '10px 10px 10px 10px',
              vertical_spacing: '4px',
              vertical_align: 'top',
              elements: [
                {
                  tag: 'markdown',
                  text_size: 'notation',
                  content: `<font color='grey'>${label}</font>`,
                },
                {
                  tag: 'markdown',
                  text_size: 'heading-2',
                  content: `<font color='${color}'>**${pct}%**</font>`,
                },
                {
                  tag: 'markdown',
                  text_size: 'notation',
                  content: bar,
                },
                {
                  tag: 'markdown',
                  text_size: 'notation',
                  content: `<font color='grey'>${resetLines}</font>`,
                },
              ],
            };
          }),
        });
      }
    });
  }

  elements.push(buttonElement('🔄 刷新额度', { kind: 'usage', action: 'usage_refresh' }, 'default'));

  return JSON.stringify({
    schema: '2.0',
    config: { update_multi: true },
    header: {
      title: plainText('订阅额度'),
      subtitle: plainText(`更新于 ${formatUsageTimestamp(now, options?.timeZone, false)} · Antigravity`),
      text_tag_list: [
        {
          tag: 'text_tag',
          text: plainText(badge.label),
          color: badge.color,
        },
      ],
      template: 'blue',
    },
    body: { elements },
  });
}

export function buildCronListCard(
  jobs: CronJobRecord[],
  botName: string,
  options?: { now?: Date; timeZone?: string },
): string {
  const now = options?.now ?? new Date();
  const activeCount = jobs.filter((j) => j.enabled).length;
  const elements: unknown[] = [];

  if (jobs.length === 0) {
    elements.push(
      markdown(
        [
          '暂无定时任务。可直接在聊天中创建：',
          '- `/cron add 0 9 * * * 每天早上汇总重要待办`',
          '- `/cron add 0 10 * * 1 --type=usage 每周一推送订阅额度`',
          '- `/cron add 30 18 * * 1-5 --type=text 下班前记得提交代码`',
        ].join('\n'),
      ),
    );
  } else {
    const shownJobs = jobs.slice(0, 6);
    shownJobs.forEach((job, idx) => {
      if (idx > 0) {
        elements.push({ tag: 'hr' });
      }
      const statusDot = job.enabled ? '🟢 运行中' : '⏸️ 已暂停';
      const typeLabel =
        job.jobType === 'usage_report'
          ? '额度播报'
          : job.jobType === 'text'
            ? '文本提醒'
            : 'AI 任务';
      const tzLabel = job.timezone === 'auto' ? '系统时区' : job.timezone;
      const nextStr = job.enabled
        ? formatScheduledTime(job.nextRunAt, job.timezone)
        : '已暂停';
      const lastStr = job.lastRunAt
        ? `${job.lastStatus === 'ok' ? '✅' : job.lastStatus === 'skipped' ? '⏭️' : '❌'} ${formatScheduledTime(job.lastRunAt, job.timezone)}`
        : '尚未执行';

      elements.push({
        tag: 'markdown',
        text_size: 'heading-4',
        content: `**${idx + 1}. ${job.name}**  <font color='grey'>\`${job.id}\` · ${typeLabel}</font>`,
      });
      elements.push({
        tag: 'column_set',
        flex_mode: 'none',
        horizontal_spacing: '8px',
        columns: [
          {
            tag: 'column',
            width: 'weighted',
            weight: 1,
            background_style: 'grey',
            padding: '8px 10px 8px 10px',
            elements: [
              {
                tag: 'markdown',
                text_size: 'notation',
                content: `<font color='grey'>状态 / 周期</font>\n${statusDot} · \`${job.schedule}\` (${tzLabel})`,
              },
            ],
          },
          {
            tag: 'column',
            width: 'weighted',
            weight: 1,
            background_style: 'grey',
            padding: '8px 10px 8px 10px',
            elements: [
              {
                tag: 'markdown',
                text_size: 'notation',
                content: `<font color='grey'>下次 / 上次</font>\n${nextStr} ｜ ${lastStr}`,
              },
            ],
          },
        ],
      });

      const metaParts: string[] = [];
      if (job.model) metaParts.push(`模型：\`${job.model}\``);
      if (job.preflightCmd) metaParts.push(`预检：\`${job.preflightCmd.slice(0, 40)}\``);
      if (job.lastError) metaParts.push(`⚠️ ${job.lastError.slice(0, 80)}`);
      if (metaParts.length > 0) {
        elements.push({
          tag: 'markdown',
          text_size: 'notation',
          content: `<font color='grey'>${metaParts.join(' · ')}</font>`,
        });
      }

      elements.push(
        buttonRow([
          {
            label: '▶️ 立即执行',
            type: 'default',
            value: { kind: 'cron', action: 'cron_run', jobId: job.id },
          },
          {
            label: job.enabled ? '⏸️ 暂停' : '▶️ 启用',
            type: job.enabled ? 'default' : 'primary',
            value: {
              kind: 'cron',
              action: job.enabled ? 'cron_pause' : 'cron_resume',
              jobId: job.id,
            },
          },
        ]),
      );
    });

    if (jobs.length > shownJobs.length) {
      elements.push({
        tag: 'markdown',
        text_size: 'notation',
        content: `<font color='grey'>仅展示前 ${shownJobs.length} 条（共 ${jobs.length} 条），完整列表请运行 agy-bot cron list</font>`,
      });
    }
  }

  elements.push({ tag: 'hr' });
  elements.push(
    buttonRow([
      {
        label: '🔄 刷新列表',
        type: 'default',
        value: { kind: 'cron', action: 'cron_refresh' },
      },
      {
        label: '🔔 额度提醒设置',
        type: 'default',
        value: { kind: 'quota', action: 'quota_show' },
      },
    ]),
  );

  return JSON.stringify({
    schema: '2.0',
    config: { update_multi: true },
    header: {
      title: plainText(`⏰ 定时任务 · ${botName}`),
      subtitle: plainText(`更新于 ${formatUsageTimestamp(now, options?.timeZone, false)}`),
      text_tag_list: [
        {
          tag: 'text_tag',
          text: plainText(`${activeCount}/${jobs.length} 启用`),
          color: activeCount > 0 ? 'green' : 'neutral',
        },
      ],
      template: 'blue',
    },
    body: { elements },
  });
}

export function buildQuotaAlertCard(
  findings: QuotaAlertFinding[],
  _usage: AgyUsageResult,
  options?: FormatUsageOptions,
): string {
  const now = options?.now ?? new Date();
  const hasCritical = findings.some((f) => f.kind === 'critical');
  const hasLow = findings.some((f) => f.kind === 'low');

  const template = hasCritical ? 'red' : hasLow ? 'orange' : 'blue';
  const badge = hasCritical
    ? { label: '严重低额度', color: 'red' }
    : hasLow
      ? { label: '低额度预警', color: 'orange' }
      : { label: '周额临期余量', color: 'blue' };
  const title = hasCritical
    ? '🚨 订阅额度严重预警'
    : hasLow
      ? '⚠️ 订阅额度低余量预警'
      : '⏳ 订阅周额重置前余量提醒';

  const elements: unknown[] = [];

  for (let i = 0; i < findings.length; i += 2) {
    const pair = findings.slice(i, i + 2);
    elements.push({
      tag: 'column_set',
      flex_mode: 'none',
      horizontal_spacing: '8px',
      columns: pair.map((f) => {
        const level = getQuotaLevel(f.remainingPct / 100);
        const color =
          f.kind === 'critical' ? 'red' : f.kind === 'low' ? 'orange' : level.color;
        const bar =
          level.filled <= 0
            ? `<font color='grey'>${'━'.repeat(8)}</font>`
            : level.filled >= 8
              ? `<font color='${color}'>${'━'.repeat(8)}</font>`
              : `<font color='${color}'>${'━'.repeat(level.filled)}</font><font color='grey'>${'━'.repeat(8 - level.filled)}</font>`;
        const kindLabel =
          f.kind === 'critical'
            ? '严重低额度'
            : f.kind === 'low'
              ? '低额度预警'
              : '重置前余量充足';
        const resetLines = f.resetSecondary
          ? `${f.resetPrimary}\n${f.resetSecondary}`
          : f.resetPrimary;

        return {
          tag: 'column',
          width: 'weighted',
          weight: 1,
          background_style: 'grey',
          padding: '10px 10px 10px 10px',
          vertical_spacing: '4px',
          vertical_align: 'top',
          elements: [
            {
              tag: 'markdown',
              text_size: 'notation',
              content: `<font color='grey'>${f.groupName} · ${f.bucketLabel}</font>`,
            },
            {
              tag: 'markdown',
              text_size: 'heading-2',
              content: `<font color='${color}'>**${f.remainingPct}%**</font>`,
            },
            {
              tag: 'markdown',
              text_size: 'notation',
              content: bar,
            },
            {
              tag: 'markdown',
              text_size: 'notation',
              content: `<font color='grey'>${kindLabel} · ${resetLines}</font>`,
            },
          ],
        };
      }),
    });
  }

  const tip =
    hasCritical || hasLow
      ? '建议及时切换至更低配额消耗的模型（`/model`）或等待周期重置。'
      : '以上模型池在周期重置前仍有较多未使用周额，趁刷新前尽情安排复杂任务吧！';
  elements.push({
    tag: 'markdown',
    text_size: 'notation',
    content: `<font color='grey'>${tip}</font>`,
  });

  elements.push(
    buttonRow([
      {
        label: '📈 查看完整额度',
        type: 'primary',
        value: { kind: 'menu', action: 'menu_usage' },
      },
      {
        label: '⚙️ 调整提醒规则',
        type: 'default',
        value: { kind: 'quota', action: 'quota_show' },
      },
    ]),
  );

  return JSON.stringify({
    schema: '2.0',
    config: { update_multi: true },
    header: {
      title: plainText(title),
      subtitle: plainText(`检测于 ${formatUsageTimestamp(now, options?.timeZone, false)} · Antigravity`),
      text_tag_list: [
        {
          tag: 'text_tag',
          text: plainText(badge.label),
          color: badge.color,
        },
      ],
      template,
    },
    body: { elements },
  });
}

export function buildQuotaConfigCard(
  config: QuotaAlertConfig,
  botName: string,
  options?: { now?: Date; timeZone?: string },
): string {
  const now = options?.now ?? new Date();
  const targetText =
    config.targetChannelId && config.targetChatId
      ? `\`${config.targetChannelId}\`\n${config.targetChatId}`
      : '自动路由\n优先飞书最近活跃会话';

  const elements: unknown[] = [
    {
      tag: 'column_set',
      flex_mode: 'none',
      horizontal_spacing: '8px',
      columns: [
        {
          tag: 'column',
          width: 'weighted',
          weight: 1,
          background_style: 'grey',
          padding: '10px 10px 10px 10px',
          elements: [
            {
              tag: 'markdown',
              text_size: 'notation',
              content: `<font color='grey'>低额度预警线</font>`,
            },
            {
              tag: 'markdown',
              text_size: 'heading-3',
              content: `<font color='orange'>**≤ ${config.lowThresholdPct}%**</font>`,
            },
            {
              tag: 'markdown',
              text_size: 'notation',
              content: `<font color='grey'>严重预警 ≤ ${config.criticalThresholdPct}%\n窗口：${config.monitorWindows.join(' + ')}</font>`,
            },
          ],
        },
        {
          tag: 'column',
          width: 'weighted',
          weight: 1,
          background_style: 'grey',
          padding: '10px 10px 10px 10px',
          elements: [
            {
              tag: 'markdown',
              text_size: 'notation',
              content: `<font color='grey'>周额重置前余量提醒</font>`,
            },
            {
              tag: 'markdown',
              text_size: 'heading-3',
              content:
                config.preResetHours > 0
                  ? `<font color='blue'>**≤ ${config.preResetHours}h**</font>`
                  : `<font color='grey'>**已关闭**</font>`,
            },
            {
              tag: 'markdown',
              text_size: 'notation',
              content:
                config.preResetHours > 0
                  ? `<font color='grey'>余量 ≥ ${config.preResetMinRemainingPct}% 时提醒\n每 ${config.checkIntervalMinutes} 分钟巡检</font>`
                  : `<font color='grey'>每 ${config.checkIntervalMinutes} 分钟巡检</font>`,
            },
          ],
        },
      ],
    },
    {
      tag: 'markdown',
      text_size: 'notation',
      content: `<font color='grey'>推送目标：${targetText.replace('\n', ' · ')}\n自定义参数：\`/quota set low=20 critical=10 prereset=24 minpct=30 interval=30\`</font>`,
    },
    buttonRow([
      {
        label: config.enabled ? '⏸️ 关闭提醒' : '✅ 开启提醒（绑定当前会话）',
        type: config.enabled ? 'default' : 'primary',
        value: {
          kind: 'quota',
          action: config.enabled ? 'quota_off' : 'quota_on',
        },
      },
      {
        label: '🔍 立即检测',
        type: 'default',
        value: { kind: 'quota', action: 'quota_check' },
      },
      {
        label: '📈 当前额度',
        type: 'default',
        value: { kind: 'menu', action: 'menu_usage' },
      },
    ]),
  ];

  return JSON.stringify({
    schema: '2.0',
    config: { update_multi: true },
    header: {
      title: plainText(`🔔 额度提醒配置 · ${botName}`),
      subtitle: plainText(`更新于 ${formatUsageTimestamp(now, options?.timeZone, false)}`),
      text_tag_list: [
        {
          tag: 'text_tag',
          text: plainText(config.enabled ? '已开启' : '未开启'),
          color: config.enabled ? 'green' : 'neutral',
        },
      ],
      template: config.enabled ? 'blue' : 'grey',
    },
    body: { elements },
  });
}
