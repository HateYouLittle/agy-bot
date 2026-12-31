import { ProposalManager } from '../../evolution/proposal-manager.js';
import type { EvolutionProposalRecord } from '../../memory/sqlite-store.js';
import type { ChannelAdapter } from '../channel-adapter.js';
import type { DeliveryTarget } from '../types.js';
import type { CommandHandlerContext, ParsedSlashCommand } from './types.js';

function resolveProposalByRef(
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

function toProposalView(botId: string, proposal: EvolutionProposalRecord) {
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

export async function handleEvolutionDomainCommand(
  ctx: CommandHandlerContext,
  adapter: ChannelAdapter,
  target: DeliveryTarget,
  parsed: ParsedSlashCommand,
  actor?: { chatType: 'p2p' | 'group'; senderId?: string },
): Promise<boolean> {
  const actorCtx = actor ?? { chatType: target.chatType };
  if (parsed.name === 'evolve') {
    const adminCheck = ctx.checkAdminAccess(adapter, actorCtx);
    if (!adminCheck.allowed) {
      await adapter.sendText(target, `🔒 ${adminCheck.reason ?? '无权限触发自进化反思'}`);
      return true;
    }
    if (!ctx.deps.onEvolveRequested) {
      await adapter.sendText(target, '自进化引擎尚未启用。');
      return true;
    }
    const botId = adapter.botId;
    if (ctx.evolveInFlight.has(botId)) {
      await adapter.sendText(target, '⏳ 当前 Bot 正在执行自进化反思，请等待本次完成后再试。');
      return true;
    }
    ctx.evolveInFlight.add(botId);
    try {
      await adapter.sendText(target, '🧬 正在启动后台反思与自进化分析，请稍候…');
      const summary = await ctx.deps.onEvolveRequested(botId, target);
      await adapter.sendStatusCard(target, '自进化反思完成', summary);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await adapter.sendText(target, `❌ 自进化反思失败：${msg}`).catch(() => undefined);
    } finally {
      ctx.evolveInFlight.delete(botId);
    }
    return true;
  }

  if (parsed.name === 'evo') {
    const adminCheck = ctx.checkAdminAccess(adapter, actorCtx);
    if (!adminCheck.allowed) {
      await adapter.sendText(target, `🔒 ${adminCheck.reason ?? '无权限管理自进化提案'}`);
      return true;
    }
    await handleEvoCommand(ctx, adapter, target, parsed.args);
    return true;
  }

  return false;
}

export async function handleEvoCommand(
  ctx: CommandHandlerContext,
  adapter: ChannelAdapter,
  target: DeliveryTarget,
  args: string,
): Promise<void> {
  const botId = adapter.botId;
  const store = ctx.deps.sessionStore.getStore(botId);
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
    const resolved = resolveProposalByRef(store.listProposals(), ref);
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
    const resolved = resolveProposalByRef(store.listProposals(), ref);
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

    const view = toProposalView(botId, proposal);
    const cardRef = {
      channelId: adapter.channelId,
      messageId: proposal.cardMessageId ?? '',
      chatId: target.chatId,
    };
    const manager = new ProposalManager(ctx.deps.customHome);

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
        await adapter.updateEvolutionProposalCard(cardRef, view, 'applied', `Git ${shortSha}`);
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

  await adapter.sendText(target, '用法：`/evo [list|show <id>|approve <id>|reject <id>]`');
}
