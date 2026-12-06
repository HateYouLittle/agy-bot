import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { BotRegistry } from '../bots/bot-registry.js';
import { GitVersioner } from '../bots/git-versioner.js';
import { getBotPaths } from '../config/paths.js';
import { ensureDir, writeJsonAtomic } from '../config/store.js';
import { BotSqliteStore, type EvolutionProposalRecord } from '../memory/sqlite-store.js';

function sanitizeSlug(name: string): string {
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

  createOrApplyProposal(input: {
    botId: string;
    targetType: 'skill_create' | 'skill_patch' | 'rule_update';
    targetName: string;
    rationale: string;
    fullContent: string;
    notifyChatKey?: string | null;
    store?: BotSqliteStore;
  }): { proposal: EvolutionProposalRecord; autoApplied: boolean } {
    const bot = new BotRegistry(this.customHome).getBot(input.botId);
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

      // Re-validate path containment before writing
      const { absPath } = this.resolveTargetPath(botId, proposal.targetType, proposal.targetName);
      if (resolve(proposal.targetPath) !== absPath) {
        throw new Error('Proposal targetPath mismatch');
      }

      ensureDir(dirname(absPath));
      writeFileSync(absPath, proposal.fullContent, 'utf8');

      const gitSha = new GitVersioner(botId, this.customHome).snapshot(
        `[skill-evolution] ${proposal.targetType}: ${proposal.targetName} (${proposal.id})`,
      );
      const updated = store.updateProposalStatus(proposalId, {
        status: 'applied',
        gitCommit: gitSha,
      })!;

      const paths = getBotPaths(botId, this.customHome);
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
      const updated = store.updateProposalStatus(proposalId, { status: 'rejected' });
      if (!updated) {
        throw new Error(`Evolution proposal "${proposalId}" not found`);
      }
      const paths = getBotPaths(botId, this.customHome);
      writeJsonAtomic(join(paths.proposalsDir, `${proposalId}.json`), updated);
      return updated;
    } finally {
      if (ownStore) store.close();
    }
  }
}
