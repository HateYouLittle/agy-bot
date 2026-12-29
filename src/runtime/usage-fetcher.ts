import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { BotRegistry } from '../bots/bot-registry.js';
import { detectAgyBinary, getBotPaths } from '../config/paths.js';
import { loadGlobalConfig } from '../config/store.js';

export interface AgyUsageBucket {
  id: string;
  name: string;
  description?: string;
  window?: string;
  remaining_fraction: number;
  reset_time?: string;
}

export interface AgyUsageGroup {
  name: string;
  description?: string;
  buckets: AgyUsageBucket[];
}

export interface AgyUsageResult {
  status: string;
  response?: string;
  error?: string;
  description?: string;
  groups: AgyUsageGroup[];
  rawText?: string;
}

export interface FetchAgyUsageOptions {
  customHome?: string;
  botId?: string;
  geminiDir?: string;
  appDataDir?: string;
  includeDefaultCustomizations?: boolean;
  agyBinary?: string;
  cwd?: string;
  timeoutMs?: number;
}

export interface FormatUsageOptions {
  now?: Date;
  timeZone?: string;
}

function normalizeBucket(raw: unknown): AgyUsageBucket | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' ? obj.id : '';
  const name = typeof obj.name === 'string' ? obj.name : id;
  const remaining =
    typeof obj.remaining_fraction === 'number' ? obj.remaining_fraction : Number(obj.remaining_fraction);
  return {
    id,
    name,
    description: typeof obj.description === 'string' ? obj.description : undefined,
    window: typeof obj.window === 'string' ? obj.window : undefined,
    remaining_fraction: Number.isFinite(remaining) ? remaining : 0,
    reset_time: typeof obj.reset_time === 'string' ? obj.reset_time : undefined,
  };
}

function normalizeGroup(raw: unknown): AgyUsageGroup | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const name = typeof obj.name === 'string' ? obj.name : 'Quota';
  const rawBuckets = Array.isArray(obj.buckets) ? obj.buckets : [];
  const buckets = rawBuckets
    .map(normalizeBucket)
    .filter((b): b is AgyUsageBucket => b !== null);
  return {
    name,
    description: typeof obj.description === 'string' ? obj.description : undefined,
    buckets,
  };
}

const MAX_USAGE_BUFFER_BYTES = 1024 * 1024;

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

/**
 * Parses a JSON object from CLI output, tolerating leading warning/log lines before either a
 * single-line JSON payload or a multi-line pretty-printed JSON block.
 */
export function tryParseJsonObjectFromText(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  try {
    const direct = JSON.parse(trimmed);
    if (isPlainObject(direct)) return direct;
  } catch {
    // try trailing lines or multi-line JSON block below
  }

  const lines = trimmed
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length > 1) {
    try {
      const last = JSON.parse(lines[lines.length - 1]);
      if (isPlainObject(last)) return last;
    } catch {
      // fall through to multi-line block scan
    }
  }

  const starts: number[] = [];
  let lineStart = 0;
  for (const line of trimmed.split('\n')) {
    if (line.trimStart().startsWith('{')) {
      starts.push(lineStart + (line.length - line.trimStart().length));
    }
    lineStart += line.length + 1;
  }

  for (let i = starts.length - 1; i >= 0; i -= 1) {
    try {
      const candidate = JSON.parse(trimmed.slice(starts[i]));
      if (isPlainObject(candidate)) return candidate;
    } catch {
      // keep trying earlier candidate '{' lines
    }
  }

  return null;
}

function killUsageProcessTree(proc: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform !== 'win32' && proc.pid) {
    try {
      process.kill(-proc.pid, signal);
      return;
    } catch {
      // fall back to direct child kill
    }
  }
  try {
    proc.kill(signal);
  } catch {
    // ignore kill failure
  }
}

/**
 * Parses the JSON output produced by `agy usage --json`.
 */
export function parseAgyUsageOutput(stdout: string): AgyUsageResult {
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new Error('agy usage returned empty output');
  }

  const parsed = tryParseJsonObjectFromText(trimmed);
  if (!parsed) {
    throw new Error(`Failed to parse agy usage JSON output; raw=${trimmed.slice(0, 400)}`);
  }
  const response = typeof parsed.response === 'string' ? parsed.response : undefined;
  const error = typeof parsed.error === 'string' ? parsed.error : undefined;

  if (typeof parsed.status === 'string' && parsed.status !== 'SUCCESS') {
    throw new Error(error || response || `agy usage failed (status=${parsed.status})`);
  }

  const command =
    parsed.command && typeof parsed.command === 'object' && !Array.isArray(parsed.command)
      ? (parsed.command as Record<string, unknown>)
      : undefined;
  const data =
    command?.data && typeof command.data === 'object' && !Array.isArray(command.data)
      ? (command.data as Record<string, unknown>)
      : undefined;

  const rawGroups = Array.isArray(data?.groups)
    ? data.groups
    : Array.isArray(parsed.groups)
      ? parsed.groups
      : null;
  const rawBuckets = Array.isArray(data?.buckets)
    ? data.buckets
    : Array.isArray(parsed.buckets)
      ? parsed.buckets
      : null;

  const hasStructuredQuota = rawGroups !== null || rawBuckets !== null;
  const explicitSuccess = parsed.status === 'SUCCESS';
  if (!explicitSuccess && !hasStructuredQuota) {
    throw new Error(
      error || response || 'Unexpected agy usage JSON payload (missing status and quota groups)',
    );
  }

  const status = typeof parsed.status === 'string' ? parsed.status : 'SUCCESS';
  let groups: AgyUsageGroup[];
  if (rawGroups !== null) {
    groups = rawGroups.map(normalizeGroup).filter((g): g is AgyUsageGroup => g !== null);
  } else if (rawBuckets !== null) {
    const buckets = rawBuckets
      .map(normalizeBucket)
      .filter((b): b is AgyUsageBucket => b !== null);
    groups = buckets.length > 0 ? [{ name: 'Quota', buckets }] : [];
  } else {
    groups = [];
  }

  return {
    status,
    response,
    error,
    description: typeof data?.description === 'string' ? data.description : undefined,
    groups,
    rawText: response,
  };
}

/**
 * Runs `agy usage --json` in a child process and returns structured quota data.
 */
export async function fetchAgyUsage(options?: FetchAgyUsageOptions): Promise<AgyUsageResult> {
  const agyBin =
    options?.agyBinary ?? detectAgyBinary(loadGlobalConfig(options?.customHome).agyBinary);
  const cwd = options?.cwd && existsSync(options.cwd) ? options.cwd : undefined;
  const timeoutMs = options?.timeoutMs ?? 30_000;

  let geminiDir = options?.geminiDir;
  let appDataDir = options?.appDataDir;
  let includeDefaultCustomizations = options?.includeDefaultCustomizations;

  if (options?.botId) {
    try {
      const bot = new BotRegistry(options.customHome).getBot(options.botId);
      const botPaths = getBotPaths(options.botId, options.customHome);
      const hasExplicitDir = options.geminiDir !== undefined || options.appDataDir !== undefined;
      if (!hasExplicitDir) {
        if (bot.isolation.shieldHostGeminiConfig) {
          geminiDir = botPaths.geminiIsolatedDir;
        } else {
          appDataDir = join(botPaths.geminiIsolatedDir, 'antigravity-cli');
        }
      }
      if (includeDefaultCustomizations === undefined) {
        includeDefaultCustomizations = bot.isolation.includeDefaultCustomizations;
      }
    } catch {
      // Allow usage fetch even if bot config cannot be loaded
    }
  }

  const args = ['usage', '--json'];
  if (includeDefaultCustomizations === false) {
    args.push('--include-default-customizations=false');
  }
  if (geminiDir) {
    args.push('--gemini-dir', geminiDir);
  }
  if (appDataDir) {
    args.push('--app-data-dir', appDataDir);
  }

  return await new Promise<AgyUsageResult>((resolve, reject) => {
    const proc = spawn(agyBin, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let killTimer: NodeJS.Timeout | null = null;

    const finishResolve = (val: AgyUsageResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };

    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };

    const timer = setTimeout(() => {
      killUsageProcessTree(proc, 'SIGTERM');
      killTimer = setTimeout(() => {
        killUsageProcessTree(proc, 'SIGKILL');
      }, 2000);
      killTimer.unref?.();
      finishReject(new Error(`agy usage timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    proc.stdout.on('data', (chunk: Buffer) => {
      const remaining = MAX_USAGE_BUFFER_BYTES - stdoutBytes;
      if (remaining <= 0) return;
      const chunkLen = Buffer.byteLength(chunk);
      if (chunkLen <= remaining) {
        stdoutChunks.push(chunk);
        stdoutBytes += chunkLen;
      } else {
        stdoutChunks.push(chunk.subarray(0, remaining));
        stdoutBytes += remaining;
      }
    });

    proc.stderr.on('data', (chunk: Buffer) => {
      const remaining = MAX_USAGE_BUFFER_BYTES - stderrBytes;
      if (remaining <= 0) return;
      const chunkLen = Buffer.byteLength(chunk);
      if (chunkLen <= remaining) {
        stderrChunks.push(chunk);
        stderrBytes += chunkLen;
      } else {
        stderrChunks.push(chunk.subarray(0, remaining));
        stderrBytes += remaining;
      }
    });

    proc.on('error', (err) => {
      finishReject(err instanceof Error ? err : new Error(String(err)));
    });

    proc.on('close', (code) => {
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      if (settled) return;
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (code !== 0) {
        const trimmedStdout = stdout.trim();
        const errJson = tryParseJsonObjectFromText(trimmedStdout);
        if (errJson) {
          const msg =
            (typeof errJson.error === 'string' && errJson.error) ||
            (typeof errJson.response === 'string' && errJson.response);
          if (msg) {
            finishReject(new Error(msg));
            return;
          }
        }
        finishReject(
          new Error(stderr.trim() || trimmedStdout || `agy usage exited with code ${code}`),
        );
        return;
      }

      try {
        finishResolve(parseAgyUsageOutput(stdout));
      } catch (err) {
        finishReject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  });
}

export function extractGroupModels(description?: string): string[] {
  const desc = description?.trim();
  if (!desc || !/^Models within this group:\s*/i.test(desc)) {
    return [];
  }
  return desc
    .replace(/^Models within this group:\s*/i, '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

export function formatBucketLabel(bucket: AgyUsageBucket): string {
  if (bucket.window === 'weekly') return '每周额度';
  if (bucket.window === '5h') return '5 小时额度';
  return bucket.name || bucket.id;
}

export function getQuotaLevel(remainingFraction: number): {
  clamped: number;
  pct: number;
  color: 'green' | 'orange' | 'red';
  filled: number;
} {
  const clamped = Number.isFinite(remainingFraction)
    ? Math.min(1, Math.max(0, remainingFraction))
    : 0;
  const pct = Math.round(clamped * 100);
  const color = pct >= 50 ? 'green' : pct >= 20 ? 'orange' : 'red';
  const filled =
    pct <= 0 ? 0 : pct >= 100 ? 8 : Math.min(7, Math.max(1, Math.round(clamped * 8)));
  return { clamped, pct, color, filled };
}

export function formatUsageTimestamp(
  date: Date,
  timeZone?: string,
  includeYear = false,
): string {
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);

  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value ?? '00';
  const base = `${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
  return includeYear ? `${get('year')}-${base}` : base;
}

export function formatCompactResetInfo(
  bucket: AgyUsageBucket,
  now: Date,
  timeZone?: string,
): { primary: string; secondary: string } {
  const resetDate = bucket.reset_time ? new Date(bucket.reset_time) : null;
  const hasValidReset =
    resetDate !== null &&
    !Number.isNaN(resetDate.getTime()) &&
    resetDate.getTime() > 86_400_000;

  if (hasValidReset && resetDate) {
    const diffMs = resetDate.getTime() - now.getTime();
    let primary: string;
    if (diffMs <= 0) {
      primary = '即将刷新';
    } else {
      const totalMinutes = Math.floor(diffMs / 60_000);
      if (totalMinutes < 1) {
        primary = '不到1分钟后刷新';
      } else {
        const days = Math.floor(totalMinutes / (60 * 24));
        const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
        const minutes = totalMinutes % 60;
        if (days > 0) {
          primary = hours > 0 ? `${days}天${hours}小时后刷新` : `${days}天后刷新`;
        } else if (hours > 0) {
          primary = minutes > 0 ? `${hours}小时${minutes}分后刷新` : `${hours}小时后刷新`;
        } else {
          primary = `${minutes}分钟后刷新`;
        }
      }
    }
    return {
      primary,
      secondary: formatUsageTimestamp(resetDate, timeZone, false),
    };
  }

  if (getQuotaLevel(bucket.remaining_fraction).pct >= 100) {
    return { primary: '满额未消耗', secondary: '暂未计时' };
  }

  if (bucket.description?.trim()) {
    return { primary: bucket.description.trim(), secondary: '' };
  }

  return { primary: '周期信息暂无', secondary: '' };
}

/**
 * Formats parsed `agy usage` quota groups into Markdown as a fallback for non-card channels.
 */
export function formatUsageMarkdown(usage: AgyUsageResult, options?: FormatUsageOptions): string {
  if (usage.groups.length === 0) {
    if (usage.rawText?.trim()) {
      return `\`\`\`text\n${usage.rawText.trim()}\n\`\`\``;
    }
    return '暂无订阅额度数据。';
  }

  const now = options?.now ?? new Date();
  const sections: string[] = [];

  for (const group of usage.groups) {
    const lines: string[] = [`**${group.name}**`];
    const models = extractGroupModels(group.description);
    if (models.length > 0) {
      lines.push(`模型：${models.join(' · ')}`);
    } else if (group.description?.trim()) {
      lines.push(group.description.trim());
    }

    for (const bucket of group.buckets) {
      const { pct } = getQuotaLevel(bucket.remaining_fraction);
      const label = formatBucketLabel(bucket);
      const reset = formatCompactResetInfo(bucket, now, options?.timeZone);
      const resetText = reset.secondary ? `${reset.primary}，${reset.secondary}` : reset.primary;
      lines.push(`**${label}**：**${pct}%**（${resetText}）`);
    }

    sections.push(lines.join('\n'));
  }

  return sections.join('\n\n');
}
