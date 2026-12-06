import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getBotPaths } from '../config/paths.js';

export interface GitCommitInfo {
  sha: string;
  shortSha: string;
  date: string;
  message: string;
}

const BOT_GITIGNORE = `state.db
state.db-wal
state.db-shm
.gemini-isolated/
workspace/inbox/
*.tmp
`;

export class GitVersioner {
  constructor(
    private readonly botId: string,
    private readonly customHome?: string,
  ) {}

  private get rootDir(): string {
    return getBotPaths(this.botId, this.customHome).rootDir;
  }

  private git(args: string[]): string {
    return execFileSync('git', args, {
      cwd: this.rootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  }

  ensureInitialized(): void {
    const gitignorePath = join(this.rootDir, '.gitignore');
    if (!existsSync(gitignorePath)) {
      writeFileSync(gitignorePath, BOT_GITIGNORE, 'utf8');
    }
    if (!existsSync(join(this.rootDir, '.git'))) {
      this.git(['init']);
      this.git(['config', 'user.name', 'agy-bot']);
      this.git(['config', 'user.email', 'agy-bot@local']);
    }
    this.snapshot('[init] Initialize isolated bot repository');
  }

  snapshot(message: string): string | null {
    if (!existsSync(join(this.rootDir, '.git'))) {
      this.ensureInitialized();
    }
    this.git(['add', '-A']);
    const status = this.git(['status', '--porcelain']);
    if (!status) {
      return null;
    }
    this.git(['commit', '-m', message]);
    return this.git(['rev-parse', 'HEAD']);
  }

  log(limit = 10): GitCommitInfo[] {
    if (!existsSync(join(this.rootDir, '.git'))) return [];
    try {
      const raw = this.git([
        'log',
        `-n`,
        String(limit),
        '--pretty=format:%H%x09%h%x09%aI%x09%s',
      ]);
      if (!raw) return [];
      return raw.split('\n').map((line) => {
        const [sha = '', shortSha = '', date = '', message = ''] = line.split('\t');
        return { sha, shortSha, date, message };
      });
    } catch {
      return [];
    }
  }

  /**
   * Restores tracked bot state (skills, rules, SOUL/USER/MEMORY) to a target commit or N steps back.
   * Uses git checkout of the target tree + a forward revert-style snapshot commit so history stays linear and safe.
   */
  rollback(refOrSteps: string | number = 1): { targetSha: string; commitSha: string | null } {
    const targetRef =
      typeof refOrSteps === 'number'
        ? `HEAD~${Math.max(1, refOrSteps)}`
        : /^\d+$/.test(refOrSteps)
          ? `HEAD~${Math.max(1, Number(refOrSteps))}`
          : refOrSteps;

    const targetSha = this.git(['rev-parse', targetRef]);
    // Clean untracked files inside skills/rules that didn't exist at targetSha, then restore tracked tree
    this.git(['rm', '-rf', '--ignore-unmatch', 'workspace/.agents/skills', 'workspace/.agents/rules']);
    this.git(['checkout', targetSha, '--', '.']);
    const commitSha = this.snapshot(`[rollback] Restore state from ${targetSha.slice(0, 7)}`);
    return { targetSha, commitSha };
  }
}
