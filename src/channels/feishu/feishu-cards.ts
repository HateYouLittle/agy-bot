import {
  extractGroupModels,
  formatBucketLabel,
  formatCompactResetInfo,
  formatUsageTimestamp,
  getQuotaLevel,
  type AgyUsageResult,
  type FormatUsageOptions,
} from '../../runtime/usage-fetcher.js';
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

export function buildApprovalCard(
  req: ApprovalPrompt,
  resolved?: ApprovalDecision,
): string {
  const elements: unknown[] = [
    markdown(`**操作**: ${req.toolTitle}${req.toolKind ? ` (\`${req.toolKind}\`)` : ''}`),
  ];

  if (req.inputSummary) {
    elements.push(markdown(`\`\`\`json\n${req.inputSummary}\n\`\`\``));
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
