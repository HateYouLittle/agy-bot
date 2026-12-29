import { join } from 'node:path';
import { z } from 'zod';
import { BotRegistry } from '../bots/bot-registry.js';
import { GitVersioner } from '../bots/git-versioner.js';
import { getBotPaths } from '../config/paths.js';
import { ensureDir, writeTextAtomic } from '../config/store.js';
import { syncBotMemoryMarkdown } from '../memory/markdown-sync.js';
import type { BotSqliteStore, MemoryNoteRecord } from '../memory/sqlite-store.js';
import { runHeadlessStructured } from '../runtime/headless-runner.js';

export const MemoryCompactionOutputSchema = z.object({
  summary: z.string().default(''),
  upserts: z
    .array(
      z.object({
        scope: z.enum(['memory', 'user']),
        category: z.string().min(1).default('general'),
        key: z.string().min(1),
        content: z.string().min(1),
        salience: z.number().min(0).max(1).default(0.75),
      }),
    )
    .default([]),
  deletes: z
    .array(
      z.object({
        scope: z.enum(['memory', 'user']),
        key: z.string().min(1),
        reason: z.string().default(''),
      }),
    )
    .default([]),
});

export type MemoryCompactionOutput = z.infer<typeof MemoryCompactionOutputSchema>;

export const MEMORY_COMPACTION_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    upserts: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['memory', 'user'] },
          category: { type: 'string' },
          key: { type: 'string' },
          content: { type: 'string' },
          salience: { type: 'number' },
        },
        required: ['scope', 'category', 'key', 'content', 'salience'],
      },
    },
    deletes: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['memory', 'user'] },
          key: { type: 'string' },
          reason: { type: 'string' },
        },
        required: ['scope', 'key'],
      },
    },
  },
  required: ['summary', 'upserts', 'deletes'],
};

export interface MemoryHealthReport {
  botId: string;
  botName: string;
  memoryCount: number;
  userCount: number;
  totalCount: number;
  memoryMaxChars: number;
  userMaxChars: number;
  memoryRenderedChars: number;
  userRenderedChars: number;
  memoryTotalRawChars: number;
  userTotalRawChars: number;
  memoryOmittedCount: number;
  userOmittedCount: number;
  memoryUtilizationPct: number;
  userUtilizationPct: number;
  decayDays: number;
  staleCandidates: Array<{
    scope: 'memory' | 'user';
    key: string;
    category: string;
    salience: number;
    ageDays: number;
  }>;
  recommendCompact: boolean;
  reasons: string[];
}

export interface MemoryCompactionResult {
  botId: string;
  dryRun: boolean;
  summary: string;
  passes?: number;
  beforeCount: number;
  afterCount: number;
  beforeMemoryChars: number;
  afterMemoryChars: number;
  beforeUserChars: number;
  afterUserChars: number;
  upsertedKeys: string[];
  deletedKeys: Array<{ scope: 'memory' | 'user'; key: string; reason: string }>;
  skippedDeletes: string[];
  guardrailTriggered?: string;
  backupPath?: string;
  gitCommit?: string | null;
}

function estimateRenderedBudget(
  notes: MemoryNoteRecord[],
  maxChars: number,
): { renderedChars: number; rawChars: number; omittedCount: number } {
  if (notes.length === 0) {
    return { renderedChars: 0, rawChars: 0, omittedCount: 0 };
  }
  const byCategory = new Map<string, MemoryNoteRecord[]>();
  for (const n of notes) {
    const arr = byCategory.get(n.category) ?? [];
    arr.push(n);
    byCategory.set(n.category, arr);
  }

  let rawChars = 12; // header overhead
  let renderedChars = 12;
  let included = 0;
  let overflowed = false;

  for (const [category, items] of byCategory) {
    const catLen = `## ${category}\n`.length;
    rawChars += catLen;
    if (!overflowed && renderedChars + catLen + 2 <= maxChars) {
      renderedChars += catLen;
    } else {
      overflowed = true;
    }
    for (const item of items) {
      const lineLen = `- **${item.key}** *(salience: ${item.salience.toFixed(2)})*: ${item.content}\n`.length;
      rawChars += lineLen;
      if (!overflowed && renderedChars + lineLen + 2 <= maxChars) {
        renderedChars += lineLen;
        included += 1;
      } else {
        overflowed = true;
      }
    }
    rawChars += 1;
    if (!overflowed) renderedChars += 1;
  }

  return {
    renderedChars,
    rawChars,
    omittedCount: Math.max(0, notes.length - included),
  };
}

export function analyzeMemoryHealth(
  botId: string,
  store: BotSqliteStore,
  options?: { customHome?: string; nowMs?: number },
): MemoryHealthReport {
  const bot = new BotRegistry(options?.customHome).getBot(botId);
  const now = options?.nowMs ?? Date.now();
  const memoryMaxChars = bot.evolution.memoryMaxChars;
  const userMaxChars = Math.max(2000, Math.floor(memoryMaxChars * 0.6));
  const decayDays = bot.evolution.memoryDecayDays ?? 30;
  const thresholdPct = bot.evolution.memoryAutoCompactThresholdPct ?? 85;

  const memoryNotes = store.listMemoryNotes('memory');
  const userNotes = store.listMemoryNotes('user');

  const memEst = estimateRenderedBudget(memoryNotes, memoryMaxChars);
  const userEst = estimateRenderedBudget(userNotes, userMaxChars);

  const memoryUtilizationPct = Math.min(999, Math.round((memEst.rawChars / memoryMaxChars) * 100));
  const userUtilizationPct = Math.min(999, Math.round((userEst.rawChars / userMaxChars) * 100));

  const staleCandidates = [...memoryNotes, ...userNotes]
    .map((n) => ({
      scope: n.scope,
      key: n.key,
      category: n.category,
      salience: n.salience,
      ageDays: Math.max(0, Math.floor((now - n.updatedAt) / 86_400_000)),
    }))
    .filter((n) => n.ageDays >= decayDays && n.salience < 0.75)
    .sort((a, b) => a.salience - b.salience || b.ageDays - a.ageDays);

  const reasons: string[] = [];
  if (memEst.omittedCount > 0) {
    reasons.push(`MEMORY.md 已有 ${memEst.omittedCount} 条低权重记忆因超出 ${memoryMaxChars} 字符上限被截断隐藏`);
  }
  if (userEst.omittedCount > 0) {
    reasons.push(`USER.md 已有 ${userEst.omittedCount} 条画像记忆超出上限被截断`);
  }
  if (memoryUtilizationPct >= thresholdPct && memEst.omittedCount === 0) {
    reasons.push(`MEMORY.md 容量占用已达 ${memoryUtilizationPct}%（阈值 ${thresholdPct}%）`);
  }
  if (staleCandidates.length >= 3) {
    reasons.push(`存在 ${staleCandidates.length} 条超过 ${decayDays} 天未更新的低权重旧记忆`);
  }

  return {
    botId,
    botName: bot.name,
    memoryCount: memoryNotes.length,
    userCount: userNotes.length,
    totalCount: memoryNotes.length + userNotes.length,
    memoryMaxChars,
    userMaxChars,
    memoryRenderedChars: memEst.renderedChars,
    userRenderedChars: userEst.renderedChars,
    memoryTotalRawChars: memEst.rawChars,
    userTotalRawChars: userEst.rawChars,
    memoryOmittedCount: memEst.omittedCount,
    userOmittedCount: userEst.omittedCount,
    memoryUtilizationPct,
    userUtilizationPct,
    decayDays,
    staleCandidates,
    recommendCompact: reasons.length > 0,
    reasons,
  };
}

export function formatMemoryHealthMarkdown(report: MemoryHealthReport): string {
  const lines = [
    `**Bot**: ${report.botName} (\`${report.botId}\`) · 共 **${report.totalCount}** 条长期记忆`,
    '',
    `- **MEMORY.md**：${report.memoryCount} 条 · 原始体积 \`${report.memoryTotalRawChars} / ${report.memoryMaxChars}\` 字符（**${report.memoryUtilizationPct}%**）${report.memoryOmittedCount > 0 ? ` · ⚠️ **${report.memoryOmittedCount} 条被截断隐藏**` : ''}`,
    `- **USER.md**：${report.userCount} 条 · 原始体积 \`${report.userTotalRawChars} / ${report.userMaxChars}\` 字符（**${report.userUtilizationPct}%**）${report.userOmittedCount > 0 ? ` · ⚠️ **${report.userOmittedCount} 条被截断隐藏**` : ''}`,
    `- **过期衰减候选**（≥ ${report.decayDays} 天且权重 < 0.75）：${report.staleCandidates.length} 条`,
  ];

  if (report.reasons.length > 0) {
    lines.push('', '**建议动作**：');
    for (const r of report.reasons) {
      lines.push(`- ${r}`);
    }
    lines.push('', '_发送 `/memory compact`（或 `/memory compact --dry-run` 预演）执行去重合并与瘦身。_');
  } else {
    lines.push('', '✅ 当前长期记忆健康紧凑，暂无需整理。');
  }

  return lines.join('\n');
}

export function buildMemoryCompactionPrompt(params: {
  botId: string;
  botName: string;
  language?: string;
  memoryMaxChars: number;
  userMaxChars: number;
  decayDays: number;
  notes: MemoryNoteRecord[];
  nowMs?: number;
  strictBudgetPass?: boolean;
}): string {
  const now = params.nowMs ?? Date.now();
  const langRule =
    params.language && params.language.toLowerCase() !== 'auto'
      ? `Write "summary", "reason", and merged "content" in ${params.language}.`
      : 'Match the dominant language already used in the notes (respecting any preferred_language note in scope=user). Keep keys, categories, file paths, commands, and identifiers in ASCII/original form.';

  const memNotes = params.notes
    .filter((n) => n.scope === 'memory')
    .sort((a, b) => b.salience - a.salience || b.updatedAt - a.updatedAt);
  const userNotes = params.notes
    .filter((n) => n.scope === 'user')
    .sort((a, b) => b.salience - a.salience || b.updatedAt - a.updatedAt);
  const memEst = estimateRenderedBudget(memNotes, params.memoryMaxChars);
  const userEst = estimateRenderedBudget(userNotes, params.userMaxChars);

  const memoryTargetChars = Math.floor(params.memoryMaxChars * 0.7);
  const memorySafeCeiling = Math.floor(params.memoryMaxChars * 0.88);
  const userTargetChars = Math.floor(params.userMaxChars * 0.75);
  const memExcess = Math.max(0, memEst.rawChars - memoryTargetChars);

  const coreNoteCap = params.strictBudgetPass ? 360 : 450;
  const normalNoteCap = params.strictBudgetPass ? 200 : 260;

  const notesDump = params.notes
    .map((n) => {
      const ageDays = Math.max(0, Math.floor((now - n.updatedAt) / 86_400_000));
      const oversized =
        n.scope === 'memory' && n.content.length > (n.salience >= 0.9 ? coreNoteCap : normalNoteCap)
          ? ' [OVERSIZED]'
          : '';
      return [
        `[${n.scope}/${n.category}] key="${n.key}" len=${n.content.length}ch salience=${n.salience.toFixed(2)} access=${n.accessCount} age=${ageDays}d${oversized}`,
        `  ${n.content}`,
      ].join('\n');
    })
    .join('\n\n');

  const strictBanner = params.strictBudgetPass
    ? `\n⚠️ PASS 2 — STRICT BUDGET CONVERGENCE REQUIRED:\nThe previous pass STILL left MEMORY.md at ${memEst.rawChars}/${params.memoryMaxChars} chars (${memEst.omittedCount} truncated). You MUST aggressively rewrite EVERY [OVERSIZED] note and merge remaining same-subsystem notes until total rendered MEMORY.md is STRICTLY <= ${memoryTargetChars} chars (hard ceiling ${memorySafeCeiling} chars). Do NOT return an empty no-op while over budget!\n`
    : '';

  return `You are the long-term memory consolidation & governance engine for bot "${params.botName}" (${params.botId}).
Your job is to deduplicate, merge overlapping/superseded entries, tighten verbose prose, and remove obsolete notes so MEMORY.md fits comfortably within ${params.memoryMaxChars} characters (target <= ${memoryTargetChars} chars, hard ceiling <= ${memorySafeCeiling} chars) and USER.md fits within ${params.userMaxChars} characters (target <= ${userTargetChars} chars) — WITHOUT losing any durable facts, credential references, repo paths, user preferences, or critical invariants.

Current Budget Status:
- MEMORY.md: ${memNotes.length} notes, ${memEst.rawChars} / ${params.memoryMaxChars} chars (${Math.round((memEst.rawChars / params.memoryMaxChars) * 100)}%, ${memEst.omittedCount} truncated).${memExcess > 0 ? ` MUST trim at least ~${memExcess} chars.` : ''}
- USER.md: ${userNotes.length} notes, ${userEst.rawChars} / ${params.userMaxChars} chars (${Math.round((userEst.rawChars / params.userMaxChars) * 100)}%, ${userEst.omittedCount} truncated).${strictBanner}
Strict Rules:
1. MERGE SAME-SUBJECT & OVERLAPPING ENTRIES: Consolidate sibling notes covering the same repository, host/infra cluster, migration, or feature (e.g. separate notes for repo overview, recent commits, channel binding, and restart rules) into ONE authoritative note (reusing the best existing key) and list superseded keys in "deletes".
2. ENFORCE COMPACT PER-NOTE LENGTHS: Keep top core project/infra notes <= ${coreNoteCap} chars and ordinary notes <= ${normalNoteCap} chars. Rewrite every [OVERSIZED] note into dense, telegraphic notation.
3. STRIP CHANGELOG BLOAT, KEEP POINTERS + INVARIANTS: Remove historical commit SHA lists, old PR numbers, and step-by-step completed migration logs that already live in git log, docs/, or infrastructure ledgers. Retain ONLY: current release/state, exact paths/URLs/service names, verification commands, active pitfalls/invariants, and file path pointers to full docs.
4. RESOLVE CONFLICTS IN FAVOR OF NEWER/MORE SPECIFIC FACTS: Never keep contradictory claims (e.g. "uncommitted" alongside a newer shipped state).
5. DECAY STALE ONE-OFFS: Notes older than ${params.decayDays} days with low salience (<0.70) describing transient one-off debugging sessions can be deleted if their durable lesson is already captured elsewhere.
6. CONSERVATIVE WITH scope="user": Only touch "user" notes if there are clear duplicates, contradictions, or USER.md itself exceeds budget.
7. ONLY EMIT CHANGES: Notes that are already concise (not [OVERSIZED]) and non-redundant do NOT need to be repeated in "upserts". Never put the same (scope, key) in both "upserts" and "deletes".
8. ${langRule}

Current SQLite Memory Store (${params.notes.length} notes total):
${notesDump}`;
}

export function formatMemoryCompactionMarkdown(res: MemoryCompactionResult): string {
  const modeLabel = res.dryRun ? '（预演 Dry-Run，未写入）' : '';
  const lines = [
    `**记忆整理${modeLabel}**: ${res.summary || '已完成分析'}`,
    `- **条目数**: ${res.beforeCount} → **${res.afterCount}** 条`,
    `- **MEMORY.md 体积**: ${res.beforeMemoryChars} → **${res.afterMemoryChars}** 字符`,
    `- **USER.md 体积**: ${res.beforeUserChars} → **${res.afterUserChars}** 字符`,
    `- **合并/精简更新**: ${res.upsertedKeys.length} 条${res.upsertedKeys.length > 0 ? `（${res.upsertedKeys.slice(0, 8).map((k) => `\`${k}\``).join('、')}${res.upsertedKeys.length > 8 ? '…' : ''}）` : ''}`,
    `- **清理冗余/过时**: ${res.deletedKeys.length} 条${res.deletedKeys.length > 0 ? `（${res.deletedKeys.slice(0, 8).map((d) => `\`${d.key}\``).join('、')}${res.deletedKeys.length > 8 ? '…' : ''}）` : ''}`,
  ];
  if (res.skippedDeletes.length > 0) {
    lines.push(`- **安全跳过删除**: ${res.skippedDeletes.length} 条`);
  }
  if (res.guardrailTriggered) {
    lines.push(`- ⚠️ **安全护栏**: ${res.guardrailTriggered}`);
  }
  if (!res.dryRun && res.gitCommit) {
    lines.push(`- **Git 快照**: \`${res.gitCommit.slice(0, 7)}\`（可随时 \`/rollback\` 恢复）`);
  }
  return lines.join('\n');
}

export async function compactBotMemory(
  botId: string,
  store: BotSqliteStore,
  options?: {
    customHome?: string;
    dryRun?: boolean;
    force?: boolean;
    model?: string;
    maxPasses?: number;
    nowMs?: number;
    runHeadless?: typeof runHeadlessStructured;
  },
): Promise<MemoryCompactionResult> {
  const bot = new BotRegistry(options?.customHome).getBot(botId);
  const allNotes = store.listMemoryNotes();
  const beforeHealth = analyzeMemoryHealth(botId, store, {
    customHome: options?.customHome,
    nowMs: options?.nowMs,
  });

  if (allNotes.length < 2) {
    return {
      botId,
      dryRun: Boolean(options?.dryRun),
      summary: '记忆条目过少，无需合并整理。',
      passes: 0,
      beforeCount: allNotes.length,
      afterCount: allNotes.length,
      beforeMemoryChars: beforeHealth.memoryTotalRawChars,
      afterMemoryChars: beforeHealth.memoryTotalRawChars,
      beforeUserChars: beforeHealth.userTotalRawChars,
      afterUserChars: beforeHealth.userTotalRawChars,
      upsertedKeys: [],
      deletedKeys: [],
      skippedDeletes: [],
    };
  }

  const configuredReflection = bot.evolution.reflectionModel?.trim();
  const resolvedModel =
    options?.model?.trim() ||
    (configuredReflection && configuredReflection.toLowerCase() !== 'auto'
      ? configuredReflection
      : bot.runtime.defaultModel?.trim()) ||
    undefined;

  const runner = options?.runHeadless ?? runHeadlessStructured;
  const maxPasses = Math.max(1, Math.min(3, options?.maxPasses ?? 2));
  const now = options?.nowMs ?? Date.now();
  const originalMap = new Map<string, MemoryNoteRecord>();
  const workingMap = new Map<string, MemoryNoteRecord>();
  for (const n of allNotes) {
    const composite = `${n.scope}:${n.key}`;
    originalMap.set(composite, n);
    workingMap.set(composite, n);
  }

  const finalUpserts = new Map<string, MemoryCompactionOutput['upserts'][number]>();
  const deleteReasons = new Map<string, { scope: 'memory' | 'user'; key: string; reason: string }>();
  const skippedDeletes: string[] = [];
  const passSummaries: string[] = [];
  let passesRun = 0;

  const evaluateWorking = () => {
    const list = Array.from(workingMap.values());
    const mem = estimateRenderedBudget(
      list.filter((n) => n.scope === 'memory').sort((a, b) => b.salience - a.salience || b.updatedAt - a.updatedAt),
      beforeHealth.memoryMaxChars,
    );
    const user = estimateRenderedBudget(
      list.filter((n) => n.scope === 'user').sort((a, b) => b.salience - a.salience || b.updatedAt - a.updatedAt),
      beforeHealth.userMaxChars,
    );
    return { list, mem, user };
  };

  for (let pass = 1; pass <= maxPasses; pass += 1) {
    passesRun = pass;
    const currentNotes = Array.from(workingMap.values()).sort(
      (a, b) => a.scope.localeCompare(b.scope) || b.salience - a.salience || b.updatedAt - a.updatedAt,
    );
    const prompt = buildMemoryCompactionPrompt({
      botId: bot.id,
      botName: bot.name,
      language: bot.evolution.language,
      memoryMaxChars: beforeHealth.memoryMaxChars,
      userMaxChars: beforeHealth.userMaxChars,
      decayDays: beforeHealth.decayDays,
      notes: currentNotes,
      nowMs: options?.nowMs,
      strictBudgetPass: pass > 1,
    });

    const raw = await runner<unknown>({
      botId,
      prompt,
      jsonSchema: MEMORY_COMPACTION_JSON_SCHEMA,
      model: resolvedModel,
      customHome: options?.customHome,
    });
    if (raw.structured_output === undefined || raw.structured_output === null) {
      throw new Error(`Memory compaction pass ${pass} returned empty structured_output for bot "${botId}"`);
    }
    const parsed = MemoryCompactionOutputSchema.parse(raw.structured_output);
    if (parsed.summary?.trim()) {
      passSummaries.push(parsed.summary.trim());
    }

    const passUpsertSet = new Set<string>();
    let passChanged = false;
    for (const u of parsed.upserts) {
      const key = u.key.trim();
      const content = u.content.trim();
      if (!key || !content) continue;
      const composite = `${u.scope}:${key}`;
      if (passUpsertSet.has(composite)) continue;
      passUpsertSet.add(composite);

      const category = u.category.trim() || 'general';
      const normalized = { ...u, key, content, category };
      const prev = workingMap.get(composite);
      workingMap.set(composite, {
        id: prev?.id ?? 'compacted',
        scope: u.scope,
        category,
        key,
        content,
        salience: u.salience,
        accessCount: (prev?.accessCount ?? 0) + 1,
        sourceSessionId: prev?.sourceSessionId ?? null,
        createdAt: prev?.createdAt ?? now,
        updatedAt: now,
      });
      finalUpserts.set(composite, normalized);
      deleteReasons.delete(composite);
      passChanged = true;
    }

    const passDeleteSet = new Set<string>();
    for (const d of parsed.deletes) {
      const key = d.key.trim();
      const composite = `${d.scope}:${key}`;
      if (!key || passDeleteSet.has(composite)) continue;
      passDeleteSet.add(composite);
      if (passUpsertSet.has(composite) || !workingMap.has(composite)) {
        skippedDeletes.push(composite);
        continue;
      }
      workingMap.delete(composite);
      const wasCreatedInEarlierPass = finalUpserts.has(composite) && !originalMap.has(composite);
      finalUpserts.delete(composite);
      if (originalMap.has(composite)) {
        deleteReasons.set(composite, { scope: d.scope, key, reason: d.reason.trim() });
      } else if (wasCreatedInEarlierPass) {
        skippedDeletes.push(
          `${composite} (discarded transient pass-${pass - 1} key: ${d.reason.trim() || 'superseded'})`,
        );
      }
      passChanged = true;
    }

    const proj = evaluateWorking();
    const stillOverMemory = proj.mem.rawChars > Math.floor(beforeHealth.memoryMaxChars * 0.9);
    const stillOverUser = proj.user.rawChars > Math.floor(beforeHealth.userMaxChars * 0.9);
    if ((!stillOverMemory && !stillOverUser) || !passChanged) {
      break;
    }
  }

  const validUpserts = Array.from(finalUpserts.values());
  const validDeletes = Array.from(deleteReasons.values());
  const combinedSummary = passSummaries.join(' / ');

  // Safety guardrail: prevent accidental mass wipe unless explicitly forced
  const newKeysCreated = validUpserts.filter((u) => !originalMap.has(`${u.scope}:${u.key}`)).length;
  const netAfterCount = allNotes.length - validDeletes.length + newKeysCreated;
  const maxAllowedNetDrop = Math.max(2, Math.floor(allNotes.length * 0.65));
  const netDrop = allNotes.length - netAfterCount;
  if (!options?.force && allNotes.length >= 5 && netDrop > maxAllowedNetDrop) {
    return {
      botId,
      dryRun: Boolean(options?.dryRun),
      summary: combinedSummary || '整理方案触发安全护栏，已中止写入。',
      passes: passesRun,
      beforeCount: allNotes.length,
      afterCount: allNotes.length,
      beforeMemoryChars: beforeHealth.memoryTotalRawChars,
      afterMemoryChars: beforeHealth.memoryTotalRawChars,
      beforeUserChars: beforeHealth.userTotalRawChars,
      afterUserChars: beforeHealth.userTotalRawChars,
      upsertedKeys: validUpserts.map((u) => u.key),
      deletedKeys: validDeletes,
      skippedDeletes,
      guardrailTriggered: `拟净删减 ${netDrop}/${allNotes.length} 条（超过 65% 安全上限），已拦截。如确认需要大幅清理请加 --force。`,
    };
  }

  if (options?.dryRun) {
    const proj = evaluateWorking();
    return {
      botId,
      dryRun: true,
      summary: combinedSummary || '预演完成（未修改记忆库）。',
      passes: passesRun,
      beforeCount: allNotes.length,
      afterCount: proj.list.length,
      beforeMemoryChars: beforeHealth.memoryTotalRawChars,
      afterMemoryChars: proj.mem.rawChars,
      beforeUserChars: beforeHealth.userTotalRawChars,
      afterUserChars: proj.user.rawChars,
      upsertedKeys: validUpserts.map((u) => u.key),
      deletedKeys: validDeletes,
      skippedDeletes,
    };
  }

  // No-op check
  if (validUpserts.length === 0 && validDeletes.length === 0) {
    return {
      botId,
      dryRun: false,
      summary: combinedSummary || '长期记忆已足够紧凑，无需变更。',
      passes: passesRun,
      beforeCount: allNotes.length,
      afterCount: allNotes.length,
      beforeMemoryChars: beforeHealth.memoryTotalRawChars,
      afterMemoryChars: beforeHealth.memoryTotalRawChars,
      beforeUserChars: beforeHealth.userTotalRawChars,
      afterUserChars: beforeHealth.userTotalRawChars,
      upsertedKeys: [],
      deletedKeys: [],
      skippedDeletes,
    };
  }

  // Persist JSON backup of pre-compaction SQLite notes before applying mutations
  const paths = getBotPaths(botId, options?.customHome);
  const snapshotsDir = join(paths.evolutionDir, 'memory-snapshots');
  ensureDir(snapshotsDir);
  const tsStamp = new Date(options?.nowMs ?? Date.now()).toISOString().replace(/[:.]/g, '-');
  const backupPath = join(snapshotsDir, `pre-compact-${tsStamp}.json`);
  writeTextAtomic(
    backupPath,
    JSON.stringify(
      {
        botId,
        createdAt: new Date(options?.nowMs ?? Date.now()).toISOString(),
        noteCount: allNotes.length,
        notes: allNotes,
      },
      null,
      2,
    ),
  );

  // Pre-compaction Git snapshot
  const git = new GitVersioner(botId, options?.customHome);
  git.snapshot('[memory] Pre-compaction snapshot');

  // Apply upserts and deletes atomically in a single SQLite transaction, skipping any
  // keys concurrently created or updated since the compaction snapshot was taken.
  const appliedUpsertedKeys: string[] = [];
  const appliedDeletes: Array<{ scope: 'memory' | 'user'; key: string; reason: string }> = [];
  store.runInTransaction(() => {
    const liveMap = new Map<string, MemoryNoteRecord>();
    for (const liveNote of store.listMemoryNotes()) {
      liveMap.set(`${liveNote.scope}:${liveNote.key}`, liveNote);
    }

    for (const u of validUpserts) {
      const composite = `${u.scope}:${u.key}`;
      const snap = originalMap.get(composite);
      const live = liveMap.get(composite);
      if (live && (!snap || live.updatedAt > snap.updatedAt)) {
        skippedDeletes.push(`${composite} (concurrently modified, skipped upsert)`);
        continue;
      }
      store.upsertMemoryNote({
        scope: u.scope,
        category: u.category,
        key: u.key,
        content: u.content,
        salience: u.salience,
      });
      appliedUpsertedKeys.push(u.key);
    }

    for (const d of validDeletes) {
      const composite = `${d.scope}:${d.key}`;
      const snap = originalMap.get(composite);
      const live = liveMap.get(composite);
      if (!live) continue;
      if (!snap || live.updatedAt > snap.updatedAt) {
        skippedDeletes.push(`${composite} (concurrently modified, skipped delete)`);
        continue;
      }
      if (store.deleteMemoryNote(d.key, d.scope)) {
        appliedDeletes.push(d);
      }
    }
  });

  syncBotMemoryMarkdown(botId, store, {
    customHome: options?.customHome,
    commitGit: false,
  });
  const gitCommit = git.snapshot(
    `[memory] Compact memory (${appliedUpsertedKeys.length} merged, ${appliedDeletes.length} pruned, ${passesRun} pass${passesRun > 1 ? 'es' : ''})`,
  );

  const afterHealth = analyzeMemoryHealth(botId, store, {
    customHome: options?.customHome,
    nowMs: options?.nowMs,
  });

  return {
    botId,
    dryRun: false,
    summary: combinedSummary || '已完成长期记忆去重合并与瘦身。',
    passes: passesRun,
    beforeCount: allNotes.length,
    afterCount: afterHealth.totalCount,
    beforeMemoryChars: beforeHealth.memoryTotalRawChars,
    afterMemoryChars: afterHealth.memoryTotalRawChars,
    beforeUserChars: beforeHealth.userTotalRawChars,
    afterUserChars: afterHealth.userTotalRawChars,
    upsertedKeys: appliedUpsertedKeys,
    deletedKeys: appliedDeletes,
    skippedDeletes,
    backupPath,
    gitCommit,
  };
}
