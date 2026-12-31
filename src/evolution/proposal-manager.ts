import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { BotRegistry } from '../bots/bot-registry.js';
import { GitVersioner } from '../bots/git-versioner.js';
import { getBotPaths } from '../config/paths.js';
import { ensureDir, writeJsonAtomic, writeTextAtomic } from '../config/store.js';
import { BotSqliteStore, type EvolutionProposalRecord } from '../memory/sqlite-store.js';

export function sanitizeSlug(name: string): string {
  const cleaned = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!cleaned || cleaned.includes('..')) {
    throw new Error(`Invalid skill/rule name: "${name}"`);
  }
  return cleaned;
}

export function buildSkillMarkdown(name: string, description: string, content: string): string {
  if (content.trimStart().startsWith('---')) {
    return content;
  }
  const safeName = sanitizeSlug(name);
  const cleanDescription = description.replace(/[\r\n]+/g, ' ').trim() || safeName;
  return `---\nname: ${safeName}\ndescription: ${JSON.stringify(cleanDescription)}\n---\n\n${content}\n`;
}

function isPathWithinRoot(rootDir: string, targetPath: string): boolean {
  const rel = relative(rootDir, targetPath);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function assertNoSymlinkEscape(allowedRoot: string, targetPath: string): void {
  const resolvedRoot = resolve(allowedRoot);
  const resolvedTarget = resolve(targetPath);
  if (!isPathWithinRoot(resolvedRoot, resolvedTarget)) {
    throw new Error(`Security violation: target path escapes allowed root (${targetPath})`);
  }

  ensureDir(resolvedRoot);
  const realRoot = realpathSync(resolvedRoot);

  // Inspect every path segment from allowedRoot down to targetPath
  const relSegments = relative(resolvedRoot, resolvedTarget).split(sep).filter(Boolean);
  let cursor = resolvedRoot;
  for (const segment of relSegments) {
    cursor = join(cursor, segment);
    if (!existsSync(cursor)) {
      // Also check for dangling symlink via lstatSync
      try {
        const lst = lstatSync(cursor);
        if (lst.isSymbolicLink()) {
          throw new Error(`Security violation: symlink not allowed at proposal target "${cursor}"`);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          throw err;
        }
      }
      break;
    }
    const lst = lstatSync(cursor);
    if (lst.isSymbolicLink()) {
      throw new Error(`Security violation: symlink not allowed along proposal path "${cursor}"`);
    }
    const realCursor = realpathSync(cursor);
    if (realCursor !== realRoot && !isPathWithinRoot(realRoot, realCursor)) {
      throw new Error(`Security violation: resolved path "${realCursor}" escapes "${realRoot}"`);
    }
  }
}

export function computeSimpleDiff(oldText: string, newText: string, fileLabel: string): string {
  if (!oldText) {
    const added = newText
      .split('\n')
      .slice(0, 60)
      .map((l) => `+ ${l}`)
      .join('\n');
    return `--- /dev/null\n+++ b/${fileLabel}\n${added}`;
  }
  const oldLines = oldText.split('\n');
  const newLines = newText.split('\n');
  const out: string[] = [`--- a/${fileLabel}`, `+++ b/${fileLabel}`];
  const maxLen = Math.max(oldLines.length, newLines.length);
  for (let i = 0; i < maxLen && out.length < 100; i += 1) {
    const o = oldLines[i];
    const n = newLines[i];
    if (o === n) {
      if (o !== undefined) out.push(`  ${o}`);
    } else {
      if (o !== undefined) out.push(`- ${o}`);
      if (n !== undefined) out.push(`+ ${n}`);
    }
  }
  return out.join('\n');
}

const ENGLISH_STOPWORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'this',
  'that',
  'from',
  'into',
  'when',
  'must',
  'should',
  'will',
  'have',
  'has',
  'not',
  'are',
  'was',
  'were',
  'use',
  'using',
]);

/**
 * Extracts mixed CJK character bigrams and normalized ASCII word tokens for cross-slug
 * duplicate detection on proposals and existing rules.
 */
export function extractProposalFeatureTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  const lowered = text.toLowerCase();

  for (const m of lowered.matchAll(/[a-z0-9_]{2,}/g)) {
    const tok = m[0];
    if (!ENGLISH_STOPWORDS.has(tok)) {
      tokens.add(tok);
    }
  }

  for (const seg of text.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const chars = seg[0];
    for (let i = 0; i < chars.length - 1; i += 1) {
      tokens.add(chars.slice(i, i + 2));
    }
  }

  return tokens;
}

export function computeProposalSimilarity(a: string, b: string): {
  dice: number;
  containment: number;
  minSize: number;
} {
  const ta = extractProposalFeatureTokens(a);
  const tb = extractProposalFeatureTokens(b);
  const minSize = Math.min(ta.size, tb.size);
  if (minSize === 0) {
    return { dice: 0, containment: 0, minSize: 0 };
  }
  let inter = 0;
  const [smaller, larger] = ta.size <= tb.size ? [ta, tb] : [tb, ta];
  for (const tok of smaller) {
    if (larger.has(tok)) inter += 1;
  }
  return {
    dice: (2 * inter) / (ta.size + tb.size),
    containment: inter / minSize,
    minSize,
  };
}

export function isNearDuplicateText(a: string, b: string): boolean {
  const { dice, containment, minSize } = computeProposalSimilarity(a, b);
  return dice >= 0.42 || (minSize >= 10 && containment >= 0.58);
}

const RECENT_PROPOSAL_DEDUP_WINDOW_MS = 14 * 24 * 60 * 60_000;

export interface CreateProposalResult {
  proposal: EvolutionProposalRecord | null;
  autoApplied: boolean;
  skipped?: boolean;
  skipReason?: string;
}

export class ProposalManager {
  constructor(private readonly customHome?: string) {}

  resolveTargetPath(
    botId: string,
    targetType: 'skill_create' | 'skill_patch' | 'rule_update',
    targetName: string,
  ): { safeName: string; absPath: string; relPath: string } {
    const paths = getBotPaths(botId, this.customHome);
    const safeName = sanitizeSlug(targetName);
    const absPath =
      targetType === 'rule_update'
        ? resolve(paths.rulesDir, `${safeName}.md`)
        : resolve(paths.skillsDir, safeName, 'SKILL.md');

    const allowedBase = targetType === 'rule_update' ? resolve(paths.rulesDir) : resolve(paths.skillsDir);
    const rel = relative(allowedBase, absPath);
    if (!rel || rel.startsWith('..') || rel.includes('../')) {
      throw new Error(`Security violation: target path escapes bot .agents directory (${absPath})`);
    }
    return {
      safeName,
      absPath,
      relPath: relative(paths.workspaceDir, absPath),
    };
  }

  findDuplicateReason(input: {
    botId: string;
    targetType: 'skill_create' | 'skill_patch' | 'rule_update';
    targetName: string;
    rationale: string;
    fullContent: string;
    store: BotSqliteStore;
    nowMs?: number;
  }): string | null {
    const nowMs = input.nowMs ?? Date.now();
    const { safeName, absPath } = this.resolveTargetPath(
      input.botId,
      input.targetType,
      input.targetName,
    );

    const existingContent = existsSync(absPath) ? readFileSync(absPath, 'utf8') : '';
    if (existingContent && existingContent.trim() === input.fullContent.trim()) {
      return `unchanged: target "${safeName}" already has identical content`;
    }

    const candidateText = `${input.rationale}\n${input.fullContent}`;
    const isSameCategory = (t: EvolutionProposalRecord['targetType']) =>
      input.targetType === 'rule_update' ? t === 'rule_update' : t !== 'rule_update';

    const recentProposals = input.store.listProposals().slice(0, 30);
    for (const prev of recentProposals) {
      if (!isSameCategory(prev.targetType)) continue;

      if (prev.status === 'pending' && prev.targetName === safeName) {
        return `duplicate_pending: pending proposal "${prev.id}" already targets "${safeName}"`;
      }

      const prevText = `${prev.rationale}\n${prev.fullContent}`;
      const similar = isNearDuplicateText(candidateText, prevText);

      if (prev.status === 'pending' && similar) {
        return `duplicate_pending_similar: overlaps with pending proposal "${prev.id}" (${prev.targetName})`;
      }

      const ageMs = nowMs - prev.createdAt;
      if (ageMs <= RECENT_PROPOSAL_DEDUP_WINDOW_MS) {
        if (prev.status === 'rejected' && (prev.targetName === safeName || similar)) {
          return `recently_rejected: similar proposal "${prev.id}" (${prev.targetName}) was recently rejected`;
        }
        if (prev.status === 'applied' && prev.targetName !== safeName && similar) {
          return `duplicate_recent_applied: already covered by recently applied "${prev.targetName}" (${prev.id})`;
        }
      }
    }

    // For rule updates, also check against existing rule files on disk under different slugs
    if (input.targetType === 'rule_update') {
      const paths = getBotPaths(input.botId, this.customHome);
      if (existsSync(paths.rulesDir)) {
        for (const entry of readdirSync(paths.rulesDir, { withFileTypes: true })) {
          if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
          const existingRuleName = entry.name.replace(/\.md$/i, '');
          if (existingRuleName === safeName) continue;
          try {
            const existingRuleText = readFileSync(join(paths.rulesDir, entry.name), 'utf8');
            if (isNearDuplicateText(input.fullContent, existingRuleText)) {
              return `duplicate_existing_rule: already covered by existing rule "${existingRuleName}.md"`;
            }
          } catch {
            // ignore unreadable rule file
          }
        }
      }
    }

    return null;
  }

  createOrApplyProposal(input: {
    botId: string;
    targetType: 'skill_create' | 'skill_patch' | 'rule_update';
    targetName: string;
    rationale: string;
    fullContent: string;
    notifyChatKey?: string | null;
    store?: BotSqliteStore;
    skipIfDuplicate?: boolean;
    allowManualOverride?: boolean;
  }): CreateProposalResult {
    const bot = new BotRegistry(this.customHome).getBot(input.botId);
    if (bot.evolution.skillGovernance === 'manual' && !input.allowManualOverride) {
      return {
        proposal: null,
        autoApplied: false,
        skipped: true,
        skipReason: 'skillGovernance is set to manual',
      };
    }

    const { safeName, absPath, relPath } = this.resolveTargetPath(
      input.botId,
      input.targetType,
      input.targetName,
    );

    const existingContent = existsSync(absPath) ? readFileSync(absPath, 'utf8') : '';
    const diffText = computeSimpleDiff(existingContent, input.fullContent, relPath);

    const ownStore = !input.store;
    const store = input.store ?? BotSqliteStore.forBot(input.botId, this.customHome);
    try {
      if (input.skipIfDuplicate !== false) {
        const dupReason = this.findDuplicateReason({
          botId: input.botId,
          targetType: input.targetType,
          targetName: safeName,
          rationale: input.rationale,
          fullContent: input.fullContent,
          store,
        });
        if (dupReason) {
          return {
            proposal: null,
            autoApplied: false,
            skipped: true,
            skipReason: dupReason,
          };
        }
      }

      const proposal = store.insertProposal({
        targetType: input.targetType,
        targetName: safeName,
        targetPath: absPath,
        rationale: input.rationale,
        diffText,
        fullContent: input.fullContent,
        status: 'pending',
        notifyChatKey: input.notifyChatKey ?? null,
      });

      const paths = getBotPaths(input.botId, this.customHome);
      writeJsonAtomic(join(paths.proposalsDir, `${proposal.id}.json`), proposal);

      if (bot.evolution.skillGovernance === 'auto') {
        const applied = this.applyProposal(input.botId, proposal.id, store);
        return { proposal: applied, autoApplied: true };
      }

      return { proposal, autoApplied: false };
    } finally {
      if (ownStore) store.close();
    }
  }

  applyProposal(
    botId: string,
    proposalId: string,
    externalStore?: BotSqliteStore,
  ): EvolutionProposalRecord {
    const ownStore = !externalStore;
    const store = externalStore ?? BotSqliteStore.forBot(botId, this.customHome);
    try {
      const proposal = store.getProposal(proposalId);
      if (!proposal) {
        throw new Error(`Evolution proposal "${proposalId}" not found`);
      }
      if (proposal.status !== 'pending') {
        throw new Error(
          `Evolution proposal "${proposalId}" is not pending (current status: ${proposal.status})`,
        );
      }

      // Re-validate path containment and symlink boundaries before writing
      const paths = getBotPaths(botId, this.customHome);
      const { absPath } = this.resolveTargetPath(botId, proposal.targetType, proposal.targetName);
      if (resolve(proposal.targetPath) !== absPath) {
        throw new Error('Proposal targetPath mismatch');
      }

      const allowedBase = proposal.targetType === 'rule_update' ? paths.rulesDir : paths.skillsDir;
      assertNoSymlinkEscape(paths.workspaceDir, absPath);
      assertNoSymlinkEscape(allowedBase, absPath);

      // Atomically claim the pending -> approved transition to prevent concurrent double-apply
      const claimed = store.updateProposalStatusIfPending(proposalId, { status: 'approved' });
      if (!claimed) {
        const latest = store.getProposal(proposalId);
        throw new Error(
          `Evolution proposal "${proposalId}" is no longer pending (current status: ${latest?.status ?? 'unknown'})`,
        );
      }

      try {
        ensureDir(dirname(absPath));
        assertNoSymlinkEscape(paths.workspaceDir, absPath);
        assertNoSymlinkEscape(allowedBase, absPath);
        writeTextAtomic(absPath, proposal.fullContent);
      } catch (err) {
        store.updateProposalStatus(proposalId, { status: 'pending' });
        throw err;
      }

      let gitSha: string | null = null;
      try {
        gitSha = new GitVersioner(botId, this.customHome).snapshot(
          `[skill-evolution] ${proposal.targetType}: ${proposal.targetName} (${proposal.id})`,
        );
      } catch (err) {
        console.warn(
          `[agy-bot] Proposal ${proposal.id} file written but git snapshot failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      const updated = store.updateProposalStatus(proposalId, {
        status: 'applied',
        gitCommit: gitSha,
      })!;

      writeJsonAtomic(join(paths.proposalsDir, `${proposalId}.json`), updated);
      return updated;
    } finally {
      if (ownStore) store.close();
    }
  }

  rejectProposal(
    botId: string,
    proposalId: string,
    externalStore?: BotSqliteStore,
  ): EvolutionProposalRecord {
    const ownStore = !externalStore;
    const store = externalStore ?? BotSqliteStore.forBot(botId, this.customHome);
    try {
      const existing = store.getProposal(proposalId);
      if (!existing) {
        throw new Error(`Evolution proposal "${proposalId}" not found`);
      }
      if (existing.status !== 'pending') {
        throw new Error(
          `Evolution proposal "${proposalId}" is not pending (current status: ${existing.status})`,
        );
      }
      const updated = store.updateProposalStatusIfPending(proposalId, { status: 'rejected' });
      if (!updated) {
        const latest = store.getProposal(proposalId);
        throw new Error(
          `Evolution proposal "${proposalId}" is no longer pending (current status: ${latest?.status ?? 'unknown'})`,
        );
      }
      const paths = getBotPaths(botId, this.customHome);
      writeJsonAtomic(join(paths.proposalsDir, `${proposalId}.json`), updated);
      return updated;
    } finally {
      if (ownStore) store.close();
    }
  }
}
