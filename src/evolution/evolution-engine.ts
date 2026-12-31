import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BotRegistry } from '../bots/bot-registry.js';
import { getBotPaths } from '../config/paths.js';
import type { BotConfig } from '../config/schema.js';
import { syncBotMemoryMarkdown } from '../memory/markdown-sync.js';
import { retainHindsightTurn } from '../memory/hindsight-client.js';
import type { EvolutionProposalRecord } from '../memory/sqlite-store.js';
import { runHeadlessStructured } from '../runtime/headless-runner.js';
import type { ChannelAdapter, ChannelManager } from '../semantic/channel-adapter.js';
import type { SessionStore } from '../semantic/session-store.js';
import type { CardActionEvent, DeliveryTarget, EvolutionProposalView } from '../semantic/types.js';
import type { TurnCompletedHookPayload } from '../semantic/turn-coordinator.js';
import { buildSkillMarkdown, ProposalManager } from './proposal-manager.js';
import {
  analyzeMemoryHealth,
  compactBotMemory,
  formatMemoryCompactionMarkdown,
  type MemoryCompactionResult,
} from './memory-consolidator.js';
import {
  REFLECTION_JSON_SCHEMA,
  ReflectionOutputSchema,
  type ReflectionOutput,
} from './reflection-schema.js';

export interface EvolutionEngineOptions {
  customHome?: string;
  sessionStore: SessionStore;
  channelManager: ChannelManager;
  onEvent?: (event: { type: string; data: unknown }) => void;
  runHeadless?: typeof runHeadlessStructured;
}

export interface BuildReflectionPromptParams {
  botName: string;
  botId: string;
  configuredLanguage?: string;
  existingSkills: string[];
  existingRules?: Array<{ name: string; preview: string }>;
  existingMemoryNotes?: Array<{
    scope: 'memory' | 'user';
    category: string;
    key: string;
  }>;
  recentProposals?: Array<{
    status: string;
    targetType: string;
    targetName: string;
    rationale: string;
  }>;
  lastReflectedMessageId?: number;
  userMd: string;
  memoryMd: string;
  recentMessages: Array<{
    id?: number;
    role: string;
    content: string;
    toolSummaryJson?: string | null;
  }>;
}

/**
 * Infers the dominant human language from recent user messages while stripping
 * code blocks, URLs, and leading slash commands that would skew script ratios.
 */
export function detectDominantUserLanguage(
  messages: Array<{ role: string; content: string }>,
): string | null {
  const userText = messages
    .filter((m) => m.role === 'user')
    .map((m) =>
      m.content
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/`[^`]*`/g, ' ')
        .replace(/https?:\/\/\S+/gi, ' ')
        .replace(/^[ \t]*\/[a-zA-Z0-9_-]+(?:\s+|$)/gm, ' '),
    )
    .join('\n');

  const kanaCount = userText.match(/[\u3040-\u30ff]/g)?.length ?? 0;
  const hangulCount = userText.match(/[\uac00-\ud7af]/g)?.length ?? 0;
  const cjkCount = userText.match(/[\u4e00-\u9fff]/g)?.length ?? 0;
  const latinCount = userText.match(/[A-Za-z]/g)?.length ?? 0;

  if (kanaCount >= 3) return 'Japanese (日本語)';
  if (hangulCount >= 3) return 'Korean (한국어)';
  if (
    (cjkCount > 0 && latinCount === 0) ||
    (cjkCount >= 4 && cjkCount / (cjkCount + latinCount) >= 0.15)
  ) {
    return 'Chinese (简体中文)';
  }
  if (latinCount >= 6) return 'English';
  return null;
}

export function buildLanguageInstruction(
  configuredLanguage: string | undefined,
  recentMessages: Array<{ role: string; content: string }>,
): string {
  const lang = (configuredLanguage ?? 'auto').trim();
  if (lang && lang.toLowerCase() !== 'auto') {
    return `Language rule (explicitly configured): Write all human-readable fields ("summary", "rationale", "description", memory/profile "content", and skill/rule body text) in ${lang}. Keep slug identifiers ("name", "key", "category"), CLI commands, code blocks, and file paths in ASCII/original form.`;
  }

  const detected = detectDominantUserLanguage(recentMessages);
  if (detected) {
    return `Language rule (adaptive): Respect any explicit language preference recorded in USER.md first. Otherwise, write all human-readable fields ("summary", "rationale", "description", memory/profile "content", and skill/rule body text) in ${detected} to match the user's conversation language — do NOT switch to English just because this system prompt is in English. Keep slug identifiers ("name", "key", "category"), CLI commands, code blocks, and file paths in ASCII/original form.`;
  }

  return `Language rule (adaptive): Respect any explicit language preference recorded in USER.md first. Otherwise, match the primary language used by the user in Recent Transcript for all human-readable fields ("summary", "rationale", "description", memory/profile "content", and skill/rule body text) — do NOT default to English just because this system prompt is in English. Keep slug identifiers ("name", "key", "category"), CLI commands, code blocks, and file paths in ASCII/original form.`;
}

export function buildReflectionPrompt(params: BuildReflectionPromptParams): string {
  const watermark = params.lastReflectedMessageId ?? 0;
  const transcriptText = params.recentMessages
    .map((m) => {
      const marker =
        watermark > 0 && typeof m.id === 'number'
          ? m.id > watermark
            ? '[NEW] '
            : '[ALREADY_REFLECTED] '
          : '';
      return `${marker}[${m.role}]${m.toolSummaryJson ? ` (tools: ${m.toolSummaryJson})` : ''}: ${m.content.slice(0, 800)}`;
    })
    .join('\n\n');

  const languageRule = buildLanguageInstruction(params.configuredLanguage, params.recentMessages);
  const rulesBlock =
    params.existingRules && params.existingRules.length > 0
      ? params.existingRules.map((r) => `- ${r.name}: ${r.preview}`).join('\n')
      : 'none';
  const proposalsBlock =
    params.recentProposals && params.recentProposals.length > 0
      ? params.recentProposals
          .map(
            (p) =>
              `- [${p.status}] ${p.targetType}:${p.targetName} — ${p.rationale.slice(0, 140)}`,
          )
          .join('\n')
      : 'none';

  const existingKeysBlock =
    params.existingMemoryNotes && params.existingMemoryNotes.length > 0
      ? params.existingMemoryNotes
          .map((n) => `- [${n.scope}/${n.category}] ${n.key}`)
          .join('\n')
      : 'none';

  return `You are the offline self-evolution & memory consolidation engine for bot "${params.botName}" (${params.botId}).
Analyze the recent conversation transcript and current MEMORY.md / USER.md, then output strictly valid JSON matching the schema.

Guidelines:
1. DURABLE FACTS ONLY — SKIP VOLATILE & EPHEMERAL DATA:
   - Only extract stable, cross-session facts (durable preferences, identity/schedule, confirmed architecture/invariants, canonical paths/hosts/ports, active long-term pitfalls) into memory_ops and user_profile_ops.
   - STRICTLY DO NOT record: transient chatter, one-off user requests, volatile live values (quotas, balances, remaining days, current patch versions, online/offline status), temporary outages or debugging transcripts, uncommitted/pending/in-progress states, short-term postponements ("push back a few days"), commit SHAs / PR changelogs / test counts / line counts, or meta-discussions about memory cleanup itself.
   - Put reusable multi-step procedures and config runbooks into skill_proposals / rule_proposals rather than bloating memory_ops.
   - When nothing truly durable changed, leave memory_ops and user_profile_ops EMPTY ([]).
2. UPDATE IN PLACE — NEVER FORK DUPLICATE KEYS:
   - Before emitting ANY upsert, check the full Existing Memory Keys Index below (MEMORY.md below may be truncated).
   - If a key already covers the same repo, host, service, subscription, bug, or preference, REUSE its EXACT "key" (and matching scope) to overwrite it with the latest concise state. Do NOT invent a sibling key or append date suffixes (e.g. "_20261230").
   - If an existing note is clearly obsolete, superseded, or resolved/fixed, emit op="delete" for that old key (or merge into the canonical key and delete the duplicate).
   - Keep each memory note dense and concise — current state + exact pointer, not a changelog.
3. Propose a new skill (skill_proposals) or rule (rule_proposals) ONLY if a genuinely reusable multi-step workflow or important lesson/pitfall was newly discovered in [NEW] messages (or when no watermark markers are present). Otherwise leave those arrays empty.
4. STRICT ANTI-DUPLICATION (SKILLS & RULES):
   - Do NOT create a new rule/skill under a different slug for a lesson already covered by Existing Rules, Existing Private Skills, or Recent Proposals below.
   - If an existing rule truly needs a concrete refinement, reuse its EXACT existing name; otherwise emit NOTHING.
   - NEVER re-propose something that is already [pending] or was [rejected] by the user.
   - Treat [ALREADY_REFLECTED] messages strictly as background context — do NOT re-extract proposals from them.
5. ${languageRule}
6. Existing private skills: ${params.existingSkills.join(', ') || 'none'}.

Existing Rules (.agents/rules/):
${rulesBlock}

Recent Proposals (pending / applied / rejected):
${proposalsBlock}

Existing Memory Keys Index (FULL list — always reuse exact keys for in-place updates):
${existingKeysBlock}

Current USER.md:
${params.userMd.slice(0, 3000)}

Current MEMORY.md:
${params.memoryMd.slice(0, 6000)}

Recent Transcript:
${transcriptText}`;
}

export function resolveReflectionModel(
  bot: Pick<BotConfig, 'runtime' | 'evolution'>,
): string | undefined {
  const configured = bot.evolution.reflectionModel?.trim();
  if (configured && configured.toLowerCase() !== 'auto') {
    return configured;
  }
  const fallback = bot.runtime.defaultModel?.trim();
  return fallback || undefined;
}

export class EvolutionEngine {
  private static readonly MAX_CONCURRENT_HINDSIGHT_RETAINS = 4;
  private readonly proposalManager: ProposalManager;
  private readonly inFlight = new Set<string>();
  private readonly timers: NodeJS.Timeout[] = [];
  private hindsightRetainInFlight = 0;

  constructor(private readonly options: EvolutionEngineOptions) {
    this.proposalManager = new ProposalManager(options.customHome);
  }

  startBackgroundConsolidators(): void {
    this.stop();
    const bots = new BotRegistry(this.options.customHome).listBots();
    for (const bot of bots) {
      const intervalMin = bot.evolution.consolidationIntervalMinutes;
      if (intervalMin > 0) {
        const timer = setInterval(() => {
          void (async () => {
            try {
              const registry = new BotRegistry(this.options.customHome);
              if (!registry.hasBot(bot.id)) return;
              await this.runReflection(bot.id).catch((err) => {
                this.options.onEvent?.({
                  type: 'evolution_background_error',
                  data: {
                    botId: bot.id,
                    phase: 'reflection',
                    error: err instanceof Error ? err.message : String(err),
                  },
                });
              });
              if (!registry.hasBot(bot.id)) return;
              const store = this.options.sessionStore.getStore(bot.id);
              const health = analyzeMemoryHealth(bot.id, store, {
                customHome: this.options.customHome,
              });
              if (health.recommendCompact) {
                await this.compactMemory(bot.id).catch((err) => {
                  this.options.onEvent?.({
                    type: 'evolution_background_error',
                    data: {
                      botId: bot.id,
                      phase: 'compaction',
                      error: err instanceof Error ? err.message : String(err),
                    },
                  });
                });
              }
            } catch (err) {
              this.options.onEvent?.({
                type: 'evolution_background_error',
                data: {
                  botId: bot.id,
                  phase: 'consolidator',
                  error: err instanceof Error ? err.message : String(err),
                },
              });
            }
          })();
        }, intervalMin * 60_000);
        timer.unref();
        this.timers.push(timer);
      }
    }
  }

  async compactMemory(
    botId: string,
    opts?: { dryRun?: boolean; force?: boolean; model?: string },
  ): Promise<{ result: MemoryCompactionResult; markdown: string }> {
    if (this.inFlight.has(botId)) {
      throw new Error('该 Bot 已有反思或记忆整理任务正在后台运行中，请稍候。');
    }
    this.inFlight.add(botId);
    try {
      const store = this.options.sessionStore.getStore(botId);
      const result = await compactBotMemory(botId, store, {
        customHome: this.options.customHome,
        dryRun: opts?.dryRun,
        force: opts?.force,
        model: opts?.model,
        runHeadless: this.options.runHeadless,
      });
      if (!result.dryRun && (result.upsertedKeys.length > 0 || result.deletedKeys.length > 0)) {
        this.options.onEvent?.({
          type: 'memory_compacted',
          data: {
            botId,
            beforeCount: result.beforeCount,
            afterCount: result.afterCount,
            beforeMemoryChars: result.beforeMemoryChars,
            afterMemoryChars: result.afterMemoryChars,
            gitCommit: result.gitCommit ?? null,
          },
        });
      }
      return {
        result,
        markdown: formatMemoryCompactionMarkdown(result),
      };
    } finally {
      this.inFlight.delete(botId);
    }
  }

  stop(): void {
    for (const t of this.timers.splice(0)) {
      clearInterval(t);
    }
  }

  handleTurnCompleted(payload: TurnCompletedHookPayload): void {
    const registry = new BotRegistry(this.options.customHome);
    if (!registry.hasBot(payload.botId)) return;
    const bot = registry.getBot(payload.botId);

    // Bounded fire-and-forget semantic graph retention to Hindsight when enabled
    if (bot.hindsight.enabled && bot.hindsight.autoRetain) {
      if (this.hindsightRetainInFlight >= EvolutionEngine.MAX_CONCURRENT_HINDSIGHT_RETAINS) {
        this.options.onEvent?.({
          type: 'hindsight_retain_skipped',
          data: {
            botId: payload.botId,
            sessionId: payload.sessionId,
            reason: 'concurrency_limit',
          },
        });
      } else {
        this.hindsightRetainInFlight += 1;
        void retainHindsightTurn(bot.hindsight, {
          botId: payload.botId,
          sessionId: payload.sessionId,
          chatKey: payload.chatKey,
          userText: payload.userText,
          assistantText: payload.assistantText,
        })
          .then((res) => {
            if (res.retained) {
              this.options.onEvent?.({
                type: 'hindsight_retained',
                data: {
                  botId: payload.botId,
                  bankId: bot.hindsight.bankId,
                  sessionId: payload.sessionId,
                },
              });
            }
          })
          .catch((err) => {
            const message = err instanceof Error ? err.message : String(err);
            this.options.onEvent?.({
              type: 'hindsight_retain_error',
              data: {
                botId: payload.botId,
                bankId: bot.hindsight.bankId,
                sessionId: payload.sessionId,
                error: message,
              },
            });
            console.warn(`[evolution] Hindsight retain failed for bot "${payload.botId}": ${message}`);
          })
          .finally(() => {
            this.hindsightRetainInFlight = Math.max(0, this.hindsightRetainInFlight - 1);
          });
      }
    }

    if (!bot.evolution.reflectAfterComplexTurn) return;
    if (payload.toolCallCount < bot.evolution.complexTurnToolThreshold) return;
    if (this.inFlight.has(payload.botId)) return;

    const target = this.resolveTargetFromChatKey(payload.botId, payload.chatKey);
    void this.runReflection(payload.botId, target ?? undefined).catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      this.options.onEvent?.({
        type: 'evolution_reflection_error',
        data: { botId: payload.botId, error: message },
      });
    });
  }

  async runReflection(botId: string, notifyTarget?: DeliveryTarget): Promise<string> {
    if (this.inFlight.has(botId)) {
      return '该 Bot 已有反思任务正在后台运行中，请稍候。';
    }
    this.inFlight.add(botId);

    try {
      const registry = new BotRegistry(this.options.customHome);
      const bot = registry.getBot(botId);
      const { user, memory } = registry.readIdentityFiles(botId);
      const store = this.options.sessionStore.getStore(botId);
      const recentMsgs = store.getRecentBotMessages(12);

      if (recentMsgs.length === 0) {
        return '暂无近期对话轨迹可供反思。';
      }

      const lastReflectedRaw = store.getKv('last_reflected_message_id');
      const lastReflectedMessageId = lastReflectedRaw ? Number(lastReflectedRaw) || 0 : 0;
      const latestMessageId = recentMsgs[recentMsgs.length - 1]?.id ?? 0;

      const paths = getBotPaths(botId, this.options.customHome);
      const existingSkills = existsSync(paths.skillsDir)
        ? readdirSync(paths.skillsDir, { withFileTypes: true })
            .filter((d) => d.isDirectory())
            .map((d) => d.name)
        : [];
      const existingRules = existsSync(paths.rulesDir)
        ? readdirSync(paths.rulesDir, { withFileTypes: true })
            .filter((d) => d.isFile() && d.name.endsWith('.md'))
            .slice(0, 25)
            .map((d) => {
              const name = d.name.replace(/\.md$/i, '');
              let preview = '';
              try {
                preview = readFileSync(join(paths.rulesDir, d.name), 'utf8')
                  .replace(/\s+/g, ' ')
                  .trim()
                  .slice(0, 140);
              } catch {
                preview = '';
              }
              return { name, preview };
            })
        : [];
      const recentProposals = store
        .listProposals()
        .slice(0, 15)
        .map((p) => ({
          status: p.status,
          targetType: p.targetType,
          targetName: p.targetName,
          rationale: p.rationale,
        }));

      const existingMemoryNotes = store.listMemoryNotes().map((n) => ({
        scope: n.scope,
        category: n.category,
        key: n.key,
      }));
      const prompt = buildReflectionPrompt({
        botName: bot.name,
        botId: bot.id,
        configuredLanguage: bot.evolution.language,
        existingSkills,
        existingRules,
        existingMemoryNotes,
        recentProposals,
        lastReflectedMessageId,
        userMd: user,
        memoryMd: memory,
        recentMessages: recentMsgs,
      });

      const runHeadless = this.options.runHeadless ?? runHeadlessStructured;
      const result = await runHeadless<unknown>({
        botId,
        prompt,
        jsonSchema: REFLECTION_JSON_SCHEMA,
        model: resolveReflectionModel(bot),
        customHome: this.options.customHome,
      });

      if (result.structured_output === undefined || result.structured_output === null) {
        throw new Error(`Reflection runner returned empty structured_output for bot "${botId}"`);
      }

      const parsed = ReflectionOutputSchema.parse(result.structured_output);
      const summary = await this.applyReflectionOutput(botId, parsed, notifyTarget);
      if (latestMessageId > lastReflectedMessageId) {
        store.setKv('last_reflected_message_id', String(latestMessageId));
      }
      return summary;
    } finally {
      this.inFlight.delete(botId);
    }
  }

  async applyReflectionOutput(
    botId: string,
    output: ReflectionOutput,
    notifyTarget?: DeliveryTarget,
  ): Promise<string> {
    const bot = new BotRegistry(this.options.customHome).getBot(botId);
    const store = this.options.sessionStore.getStore(botId);

    let memApplied = 0;
    if (bot.evolution.memoryAutoUpdate) {
      for (const op of output.memory_ops) {
        if (op.op === 'delete') {
          if (store.deleteMemoryNote(op.key, 'memory')) memApplied += 1;
        } else if (op.content.trim()) {
          store.upsertMemoryNote({
            scope: 'memory',
            category: op.category,
            key: op.key,
            content: op.content,
            salience: op.salience,
          });
          memApplied += 1;
        }
      }
      for (const op of output.user_profile_ops) {
        if (op.op === 'delete') {
          if (store.deleteMemoryNote(op.key, 'user')) memApplied += 1;
        } else if (op.content.trim()) {
          store.upsertMemoryNote({
            scope: 'user',
            category: op.category,
            key: op.key,
            content: op.content,
            salience: op.salience,
          });
          memApplied += 1;
        }
      }
      if (memApplied > 0) {
        syncBotMemoryMarkdown(botId, store, {
          customHome: this.options.customHome,
          commitGit: true,
          commitMessage: `[memory] Evolution consolidation (${memApplied} updates)`,
        });
      }
    }

    const createdProposals: Array<{ proposal: EvolutionProposalRecord; autoApplied: boolean }> = [];
    let skippedDuplicates = 0;
    if (bot.evolution.skillGovernance !== 'manual') {
      for (const sp of output.skill_proposals) {
        try {
          const content = buildSkillMarkdown(sp.name, sp.description || sp.rationale, sp.content);
          const res = this.proposalManager.createOrApplyProposal({
            botId,
            targetType: sp.action === 'patch' ? 'skill_patch' : 'skill_create',
            targetName: sp.name,
            rationale: sp.rationale,
            fullContent: content,
            notifyChatKey: notifyTarget?.chatKey ?? null,
            store,
          });
          if (res.proposal) {
            createdProposals.push({ proposal: res.proposal, autoApplied: res.autoApplied });
          } else if (res.skipped) {
            skippedDuplicates += 1;
          }
        } catch (err) {
          this.options.onEvent?.({
            type: 'evolution_proposal_invalid',
            data: {
              botId,
              targetType: sp.action === 'patch' ? 'skill_patch' : 'skill_create',
              targetName: sp.name,
              error: err instanceof Error ? err.message : String(err),
            },
          });
        }
      }

      for (const rp of output.rule_proposals) {
        try {
          const res = this.proposalManager.createOrApplyProposal({
            botId,
            targetType: 'rule_update',
            targetName: rp.name,
            rationale: rp.rationale,
            fullContent: rp.content,
            notifyChatKey: notifyTarget?.chatKey ?? null,
            store,
          });
          if (res.proposal) {
            createdProposals.push({ proposal: res.proposal, autoApplied: res.autoApplied });
          } else if (res.skipped) {
            skippedDuplicates += 1;
          }
        } catch (err) {
          this.options.onEvent?.({
            type: 'evolution_proposal_invalid',
            data: {
              botId,
              targetType: 'rule_update',
              targetName: rp.name,
              error: err instanceof Error ? err.message : String(err),
            },
          });
        }
      }
    }
    void skippedDuplicates;

    // Dispatch approval cards or auto-applied notices
    for (const item of createdProposals) {
      if (!item.autoApplied && notifyTarget) {
        await this.dispatchProposalCard(botId, item.proposal.id, notifyTarget);
      } else if (item.autoApplied && notifyTarget) {
        const notice = `🧬 已自动应用自进化${item.proposal.targetType === 'rule_update' ? '规则' : '技能'} \`${item.proposal.targetName}\`（Git \`${item.proposal.gitCommit?.slice(0, 7) ?? 'committed'}\`，可发送 \`/rollback\` 回滚）。`;
        if (notifyTarget.channelType === 'weixin') {
          const fallback = this.findConnectedFeishuSessionTarget(botId);
          if (fallback) {
            await fallback.adapter.sendText(fallback.target, notice);
          } else {
            this.options.onEvent?.({
              type: 'evolution_auto_applied_notice_skipped',
              data: {
                botId,
                proposalId: item.proposal.id,
                chatKey: notifyTarget.chatKey,
                reason: 'weixin-no-connected-feishu-session',
              },
            });
          }
        } else {
          const adapter = this.options.channelManager.get(notifyTarget.channelId);
          await adapter?.sendText(notifyTarget, notice);
        }
      }
    }

    this.options.onEvent?.({
      type: 'evolution_completed',
      data: {
        botId,
        memApplied,
        proposalsCount: createdProposals.length,
      },
    });

    const lines = [
      output.summary ? `**反思摘要**: ${output.summary}` : '**反思分析已完成**',
      `- **记忆自动更新**: ${memApplied} 项`,
      `- **技能/规则提案**: ${createdProposals.length} 项`,
    ];
    return lines.join('\n');
  }

  async dispatchProposalCard(
    botId: string,
    proposalId: string,
    target?: DeliveryTarget,
  ): Promise<void> {
    const store = this.options.sessionStore.getStore(botId);
    const proposal = store.getProposal(proposalId);
    if (!proposal || proposal.status !== 'pending') return;

    const resolvedTarget =
      target ?? (proposal.notifyChatKey ? this.resolveTargetFromChatKey(botId, proposal.notifyChatKey) : null);
    if (!resolvedTarget) return;

    const adapter = this.options.channelManager.get(resolvedTarget.channelId);
    if (!adapter) return;

    const view: EvolutionProposalView = {
      id: proposal.id,
      botId,
      targetType: proposal.targetType,
      targetName: proposal.targetName,
      rationale: proposal.rationale,
      diffText: proposal.diffText,
      fullContent: proposal.fullContent,
    };
    let pushAdapter: ChannelAdapter = adapter;
    let pushTarget: DeliveryTarget = resolvedTarget;
    if (resolvedTarget.channelType === 'weixin' || adapter.type === 'weixin') {
      const fallback = this.findConnectedFeishuSessionTarget(botId);
      if (fallback) {
        pushAdapter = fallback.adapter;
        pushTarget = fallback.target;
      }
    }
    const cardRef = await pushAdapter.sendEvolutionProposalCard(pushTarget, view);
    store.updateProposalStatus(proposal.id, {
      status: 'pending',
      cardMessageId: cardRef.messageId,
    });
    this.options.onEvent?.({
      type: 'evolution_proposal_pushed',
      data: {
        botId,
        proposalId: proposal.id,
        chatKey: pushTarget.chatKey,
        channelId: pushAdapter.channelId,
      },
    });
  }

  async handleEvolutionCardAction(
    adapter: ChannelAdapter,
    action: CardActionEvent,
  ): Promise<Record<string, unknown>> {
    const act = String(action.value.action ?? '');
    const requestedBotId =
      action.value.botId !== undefined && action.value.botId !== null
        ? String(action.value.botId).trim()
        : '';
    if (requestedBotId && requestedBotId !== adapter.botId) {
      return { toast: { type: 'error', content: '无权限操作其他 Bot 的提案' } };
    }
    const botId = adapter.botId;
    const proposalId = String(action.value.proposalId ?? '');

    const store = this.options.sessionStore.getStore(botId);
    const proposal = store.getProposal(proposalId);
    if (!proposal) {
      return { toast: { type: 'error', content: '提案不存在' } };
    }

    const view: EvolutionProposalView = {
      id: proposal.id,
      botId,
      targetType: proposal.targetType,
      targetName: proposal.targetName,
      rationale: proposal.rationale,
      diffText: proposal.diffText,
      fullContent: proposal.fullContent,
    };

    const ref = {
      channelId: action.channelId,
      messageId: action.messageId,
      chatId: action.chatId,
    };

    if (act === 'view_full') {
      await adapter.sendStatusCard(
        {
          channelId: action.channelId,
          channelType: adapter.type,
          chatId: action.chatId,
          chatType: 'p2p',
          chatKey: `${action.channelId}:p2p:${action.chatId}`,
        },
        `提案全文 · ${proposal.targetName}`,
        `\`\`\`markdown\n${proposal.fullContent.slice(0, 12000)}\n\`\`\``,
      );
      return { toast: { type: 'info', content: '已发送提案完整内容' } };
    }

    if (proposal.status !== 'pending') {
      return { toast: { type: 'info', content: `该提案已处于 ${proposal.status} 状态` } };
    }

    if (act === 'approve') {
      const applied = this.proposalManager.applyProposal(botId, proposalId, store);
      const cardPatch = await adapter.updateEvolutionProposalCard(
        ref,
        view,
        'applied',
        `Git ${applied.gitCommit?.slice(0, 7) ?? ''}`,
        { inCallback: true },
      );
      return {
        toast: { type: 'success', content: `✅ 已生效: ${proposal.targetName}` },
        ...(cardPatch ?? {}),
      };
    }

    if (act === 'reject') {
      this.proposalManager.rejectProposal(botId, proposalId, store);
      const cardPatch = await adapter.updateEvolutionProposalCard(
        ref,
        view,
        'rejected',
        undefined,
        { inCallback: true },
      );
      return {
        toast: { type: 'info', content: `已拒绝: ${proposal.targetName}` },
        ...(cardPatch ?? {}),
      };
    }

    return { toast: { type: 'info', content: '未知操作' } };
  }

  private findConnectedFeishuSessionTarget(
    botId: string,
  ): { adapter: ChannelAdapter; target: DeliveryTarget } | null {
    const feishuAdapters = this.options.channelManager
      .listByBot(botId)
      .filter((adapter) => adapter.type === 'feishu' && adapter.getStatus().connected);
    if (feishuAdapters.length === 0) return null;
    const sessions = this.options.sessionStore.getStore(botId).listSessions();
    for (const adapter of feishuAdapters) {
      const session = sessions.find((item) =>
        item.chatKey.startsWith(`${adapter.channelId}:`),
      );
      if (!session) continue;
      const target = this.resolveTargetFromChatKey(botId, session.chatKey);
      if (target) return { adapter, target };
    }
    return null;
  }

  private resolveTargetFromChatKey(botId: string, chatKey: string): DeliveryTarget | null {
    // Format: <channelId>:<p2p|group>:<chatId>[:topic:<threadId>]
    const parts = chatKey.split(':');
    if (parts.length < 3) return null;
    const channelId = parts[0];
    const chatType = parts[1] === 'group' ? 'group' : 'p2p';
    const chatId = parts[2];
    const threadId = parts[3] === 'topic' ? parts[4] : undefined;
    const adapter = this.options.channelManager.get(channelId);
    if (!adapter || adapter.botId !== botId) return null;

    return {
      channelId,
      channelType: adapter.type,
      chatId,
      chatType,
      threadId,
      replyInThread: Boolean(threadId),
      chatKey,
    };
  }
}
