import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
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

const SAFE_ROLLBACK_REF_REGEX = /^(?:HEAD(?:~[1-9]\d*)?|[0-9a-f]{7,40})$/i;
const FULL_SHA_REGEX = /^[0-9a-f]{40}$/i;
const INDEX_LOCK_RETRY_MAX = 3;
const activeRepoLocks = new Set<string>();

function sleepSync(ms: number): void {
  try {
    const buf = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(buf), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // fallback busy wait if SharedArrayBuffer is unavailable
    }
  }
}

function isIndexLockError(err: unknown): boolean {
  const msg =
    err instanceof Error
      ? `${err.message} ${String((err as { stderr?: unknown }).stderr ?? '')}`
      : String(err);
  return /index\.lock|Another git process seems to be running/i.test(msg);
}

function normalizeRollbackRef(refOrSteps: string | number): string {
  if (typeof refOrSteps === 'number') {
    if (!Number.isInteger(refOrSteps) || refOrSteps < 1) {
      throw new Error(`Invalid rollback step count: ${refOrSteps} (must be an integer >= 1)`);
    }
    return `HEAD~${refOrSteps}`;
  }

  const trimmed = String(refOrSteps).trim();
  if (!trimmed || trimmed.startsWith('-')) {
    throw new Error(`Invalid rollback reference: "${trimmed}"`);
  }
  if (/^\d+$/.test(trimmed)) {
    const steps = Number(trimmed);
    if (!Number.isSafeInteger(steps) || steps < 1) {
      throw new Error(`Invalid rollback step count: "${trimmed}" (must be >= 1)`);
    }
    return `HEAD~${steps}`;
  }
  if (!SAFE_ROLLBACK_REF_REGEX.test(trimmed)) {
    throw new Error(
      `Invalid rollback reference "${trimmed}": only positive step counts, HEAD[~N], or 7-40 char hex commit SHAs are allowed`,
    );
  }
  return trimmed;
}

export class GitVersioner {
  constructor(
    private readonly botId: string,
    private readonly customHome?: string,
  ) {}

  private get rootDir(): string {
    return getBotPaths(this.botId, this.customHome).rootDir;
  }

  private withRepoLock<T>(fn: () => T): T {
    const lockKey = resolve(this.rootDir);
    if (activeRepoLocks.has(lockKey)) {
      throw new Error(`Concurrent git operation already in progress for "${lockKey}"`);
    }
    activeRepoLocks.add(lockKey);
    try {
      return fn();
    } finally {
      activeRepoLocks.delete(lockKey);
    }
  }

  private git(args: string[]): string {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= INDEX_LOCK_RETRY_MAX; attempt += 1) {
      try {
        return execFileSync('git', args, {
          cwd: this.rootDir,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }).trim();
      } catch (err) {
        lastErr = err;
        if (attempt < INDEX_LOCK_RETRY_MAX && isIndexLockError(err)) {
          sleepSync(50 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  }

  ensureInitialized(): void {
    this.withRepoLock(() => {
      this.ensureInitializedUnlocked();
    });
  }

  private ensureInitializedUnlocked(): void {
    const gitignorePath = join(this.rootDir, '.gitignore');
    if (!existsSync(gitignorePath)) {
      writeFileSync(gitignorePath, BOT_GITIGNORE, 'utf8');
    }
    if (!existsSync(join(this.rootDir, '.git'))) {
      this.git(['init']);
      this.git(['config', 'user.name', 'agy-bot']);
      this.git(['config', 'user.email', 'agy-bot@local']);
    }
    this.snapshotUnlocked('[init] Initialize isolated bot repository');
  }

  snapshot(message: string): string | null {
    return this.withRepoLock(() => this.snapshotUnlocked(message));
  }

  private snapshotUnlocked(message: string): string | null {
    if (!existsSync(join(this.rootDir, '.git'))) {
      this.ensureInitializedUnlocked();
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
    const safeLimit = Number.isInteger(limit) && limit > 0 ? limit : 10;
    try {
      const raw = this.git([
        'log',
        '-n',
        String(safeLimit),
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
    const targetRef = normalizeRollbackRef(refOrSteps);
    return this.withRepoLock(() => {
      if (!existsSync(join(this.rootDir, '.git'))) {
        throw new Error(`Bot "${this.botId}" does not have an initialized git repository`);
      }

      const targetSha = this.git(['rev-parse', '--verify', `${targetRef}^{commit}`]);
      if (!FULL_SHA_REGEX.test(targetSha)) {
        throw new Error(`Failed to resolve "${targetRef}" to a valid commit SHA`);
      }

      // Verify tree exists before mutating working tree
      this.git(['cat-file', '-e', `${targetSha}^{tree}`]);

      try {
        // Clean tracked files inside skills/rules that didn't exist at targetSha, then restore tracked tree
        this.git(['rm', '-rf', '--ignore-unmatch', 'workspace/.agents/skills', 'workspace/.agents/rules']);
        this.git(['checkout', targetSha, '--', '.']);
      } catch (err) {
        try {
          this.git(['reset', '--hard', 'HEAD']);
        } catch {
          // best-effort recovery
        }
        throw err;
      }

      const commitSha = this.snapshotUnlocked(`[rollback] Restore state from ${targetSha.slice(0, 7)}`);
      return { targetSha, commitSha };
    });
  }
}
