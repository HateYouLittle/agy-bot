import type { BotConfig } from '../config/schema.js';
import {
  extractGroupModels,
  fetchAgyUsage,
  type AgyUsageBucket,
  type AgyUsageResult,
} from './usage-fetcher.js';

export type EntrypointKind = 'chat' | 'cron' | 'webhook' | 'delegation';

export type FallbackErrorKind = 'rate_limit' | 'quota_exhausted' | 'upstream_5xx' | 'timeout';

export interface ModelSelectionResult {
  model?: string;
  requestedModel?: string;
  fallbackUsed: boolean;
  fallbackReason?: string;
  candidates: string[];
}

export interface NextFallbackResult {
  nextModel: string;
  reason: string;
  errorKind: FallbackErrorKind;
}

export interface ModelRouterOptions {
  fetchUsage?: () => Promise<AgyUsageResult>;
  usageCacheTtlMs?: number;
  now?: () => number;
  onUsageError?: (err: unknown) => void;
}

const DEFAULT_USAGE_CACHE_TTL_MS = 60_000;

/**
 * Specific model family tokens ordered from more specific to broader families so e.g.
 * `claude-opus` matches `opus` before `claude`, and `gemini-4-neon` matches `neon` before `gemini`.
 */
const MODEL_FAMILY_TOKENS = [
  'neon',
  'carbon',
  'helium',
  'hydrogen',
  'opus',
  'sonnet',
  'haiku',
  'claude',
  'flash',
  'pro',
  'gemini',
  'gpt',
  'o3',
  'o1',
] as const;

function errorToText(err: unknown): string {
  if (err === null || err === undefined) return '';
  if (typeof err === 'string') return err;
  if (err instanceof Error) {
    const extra: string[] = [err.name, err.message];
    const obj = err as Error & { code?: unknown; status?: unknown; statusCode?: unknown; cause?: unknown };
    if (obj.code !== undefined) extra.push(String(obj.code));
    if (obj.status !== undefined) extra.push(String(obj.status));
    if (obj.statusCode !== undefined) extra.push(String(obj.statusCode));
    if (obj.cause) extra.push(errorToText(obj.cause));
    return extra.filter(Boolean).join(' ');
  }
  if (typeof err === 'object') {
    const obj = err as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of ['code', 'status', 'statusCode', 'error', 'message']) {
      if (obj[key] !== undefined) parts.push(String(obj[key]));
    }
    if (parts.length > 0) return parts.join(' ');
    try {
      return JSON.stringify(err);
    } catch {
      return String(err);
    }
  }
  return String(err);
}

export function classifyModelError(err: unknown): FallbackErrorKind | null {
  const text = errorToText(err).toLowerCase();
  if (!text) return null;

  if (
    /\b(quota[\s_-]*(exhausted|exceeded|depleted|reached|empty)|insufficient[\s_-]*quota|resource[\s_-]*exhausted|out of quota|no quota|credit[\s_-]*(exhausted|balance)|usage limit reached)\b/.test(
      text,
    ) ||
    (text.includes('quota') && /\b(0%|exhaust\w*|exceed\w*|insufficient|deplet\w*|empty)\b/.test(text))
  ) {
    return 'quota_exhausted';
  }

  if (
    /\b(429|rate[\s_-]*limit(ed|ing)?|too many requests|throttl(ed|ing)?|requests per minute)\b/.test(
      text,
    )
  ) {
    return 'rate_limit';
  }

  if (
    /\b(500|502|503|504|overloaded|service unavailable|temporarily unavailable|bad gateway|gateway timeout|internal server error|upstream\b.*(error|fail|unavailable|timeout))\b/.test(
      text,
    )
  ) {
    return 'upstream_5xx';
  }

  if (/\b(timed?\s*out|etimedout|deadline[\s_-]*exceeded|request timeout)\b/.test(text)) {
    return 'timeout';
  }

  return null;
}

function extractMatchingFamilies(modelId: string): string[] {
  const lower = modelId.trim().toLowerCase();
  if (!lower) return [];
  const matches: string[] = [];
  for (const token of MODEL_FAMILY_TOKENS) {
    const pattern = new RegExp(`(^|[^a-z0-9])${token}([^a-z0-9]|$)`, 'i');
    if (pattern.test(lower)) {
      matches.push(token);
    }
  }
  return matches;
}

function pickMostConstrainedBucket(buckets: AgyUsageBucket[]): AgyUsageBucket | null {
  if (buckets.length === 0) return null;
  let best = buckets[0];
  for (let i = 1; i < buckets.length; i += 1) {
    const candidate = buckets[i];
    if (candidate.remaining_fraction < best.remaining_fraction) {
      best = candidate;
    }
  }
  return best;
}

export function mapModelToQuotaBucket(
  modelId: string,
  usage: AgyUsageResult,
): AgyUsageBucket | null {
  const lowerModel = modelId.trim().toLowerCase();
  if (!lowerModel || usage.groups.length === 0) return null;

  const families = extractMatchingFamilies(lowerModel);

  // Pass 1: Match exact modelId or specific family tokens directly against bucket id/name/description
  const directMatches: AgyUsageBucket[] = [];
  for (const group of usage.groups) {
    for (const bucket of group.buckets) {
      const hay = `${bucket.id} ${bucket.name} ${bucket.description ?? ''}`.toLowerCase();
      if (hay.includes(lowerModel)) {
        directMatches.push(bucket);
      }
    }
  }
  if (directMatches.length > 0) {
    return pickMostConstrainedBucket(directMatches);
  }

  for (const family of families) {
    const pattern = new RegExp(`(^|[^a-z0-9])${family}([^a-z0-9]|$)`, 'i');
    const bucketMatches: AgyUsageBucket[] = [];
    for (const group of usage.groups) {
      for (const bucket of group.buckets) {
        const hay = `${bucket.id} ${bucket.name} ${bucket.description ?? ''}`;
        if (pattern.test(hay)) {
          bucketMatches.push(bucket);
        }
      }
    }
    if (bucketMatches.length > 0) {
      return pickMostConstrainedBucket(bucketMatches);
    }
  }

  // Pass 2: Match against group name / explicit "Models within this group:" list / group description
  for (const group of usage.groups) {
    const listedModels = extractGroupModels(group.description).map((m) => m.toLowerCase());
    if (listedModels.some((m) => m === lowerModel || m.includes(lowerModel) || lowerModel.includes(m))) {
      const picked = pickMostConstrainedBucket(group.buckets);
      if (picked) return picked;
    }
  }

  for (const family of families) {
    const pattern = new RegExp(`(^|[^a-z0-9])${family}([^a-z0-9]|$)`, 'i');
    const groupBucketMatches: AgyUsageBucket[] = [];
    for (const group of usage.groups) {
      const hay = `${group.name} ${group.description ?? ''}`;
      if (pattern.test(hay)) {
        groupBucketMatches.push(...group.buckets);
      }
    }
    if (groupBucketMatches.length > 0) {
      return pickMostConstrainedBucket(groupBucketMatches);
    }
  }

  return null;
}

export function resolveEntrypointModel(
  bot: BotConfig,
  entrypoint: EntrypointKind,
  explicitOverride?: string,
): string | undefined {
  const override = explicitOverride?.trim();
  if (override) return override;

  const entrypointModel = bot.runtime.entrypointModels?.[entrypoint]?.trim();
  if (entrypointModel) return entrypointModel;

  const defaultModel = bot.runtime.defaultModel?.trim();
  if (defaultModel) return defaultModel;

  return undefined;
}

function buildCandidates(primary: string | undefined, fallbackModels: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (value: string | undefined) => {
    const trimmed = value?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  add(primary);
  for (const model of fallbackModels) {
    add(model);
  }
  return out;
}

export class ModelRouter {
  private readonly fetchUsageFn: () => Promise<AgyUsageResult>;
  private readonly usageCacheTtlMs: number;
  private readonly now: () => number;
  private readonly onUsageError?: (err: unknown) => void;

  private cachedUsage: { value: AgyUsageResult; fetchedAt: number } | null = null;
  private inFlightUsage: Promise<AgyUsageResult | null> | null = null;

  constructor(options: ModelRouterOptions = {}) {
    this.fetchUsageFn = options.fetchUsage ?? (() => fetchAgyUsage());
    this.usageCacheTtlMs = Math.max(0, options.usageCacheTtlMs ?? DEFAULT_USAGE_CACHE_TTL_MS);
    this.now = options.now ?? (() => Date.now());
    this.onUsageError = options.onUsageError;
  }

  clearUsageCache(): void {
    this.cachedUsage = null;
  }

  private async getUsageCached(): Promise<AgyUsageResult | null> {
    const ts = this.now();
    if (
      this.cachedUsage &&
      this.usageCacheTtlMs > 0 &&
      ts - this.cachedUsage.fetchedAt < this.usageCacheTtlMs
    ) {
      return this.cachedUsage.value;
    }

    if (this.inFlightUsage) {
      return await this.inFlightUsage;
    }

    const run = async (): Promise<AgyUsageResult | null> => {
      try {
        const result = await this.fetchUsageFn();
        this.cachedUsage = { value: result, fetchedAt: this.now() };
        return result;
      } catch (err) {
        this.onUsageError?.(err);
        return null;
      }
    };

    const fetchPromise = run();
    this.inFlightUsage = fetchPromise;
    try {
      return await fetchPromise;
    } finally {
      if (this.inFlightUsage === fetchPromise) {
        this.inFlightUsage = null;
      }
    }
  }

  async resolveInitialModel(
    bot: BotConfig,
    entrypoint: EntrypointKind,
    explicitOverride?: string,
  ): Promise<ModelSelectionResult> {
    const requestedModel = resolveEntrypointModel(bot, entrypoint, explicitOverride);
    const fallbackModels = bot.runtime.fallbackModels ?? [];
    const candidates = buildCandidates(requestedModel, fallbackModels);
    const autoFallback = bot.runtime.autoFallback;

    if (!autoFallback?.enabled || !requestedModel || candidates.length <= 1) {
      return {
        model: requestedModel,
        requestedModel,
        fallbackUsed: false,
        candidates,
      };
    }

    const thresholdPct = autoFallback.onQuotaBelowPct;
    if (thresholdPct <= 0) {
      return {
        model: requestedModel,
        requestedModel,
        fallbackUsed: false,
        candidates,
      };
    }

    const usage = await this.getUsageCached();
    if (!usage) {
      return {
        model: requestedModel,
        requestedModel,
        fallbackUsed: false,
        candidates,
      };
    }

    const firstSkippedReasons: string[] = [];
    for (let i = 0; i < candidates.length; i += 1) {
      const candidate = candidates[i];
      const bucket = mapModelToQuotaBucket(candidate, usage);
      if (!bucket) {
        if (i === 0) {
          return {
            model: candidate,
            requestedModel,
            fallbackUsed: false,
            candidates,
          };
        }
        return {
          model: candidate,
          requestedModel,
          fallbackUsed: true,
          fallbackReason: firstSkippedReasons[0],
          candidates,
        };
      }

      const remainingPct = Math.round(
        Math.min(1, Math.max(0, bucket.remaining_fraction)) * 1000,
      ) / 10;

      if (remainingPct < thresholdPct) {
        firstSkippedReasons.push(
          `quota_low:${candidate}(${remainingPct}%<${thresholdPct}%,bucket=${bucket.id || bucket.name})`,
        );
        continue;
      }

      return {
        model: candidate,
        requestedModel,
        fallbackUsed: i > 0,
        fallbackReason: i > 0 ? firstSkippedReasons[0] : undefined,
        candidates,
      };
    }

    // All candidates are below threshold; keep requestedModel so caller sees primary error accurately
    return {
      model: requestedModel,
      requestedModel,
      fallbackUsed: false,
      candidates,
    };
  }

  selectNextFallback(
    bot: BotConfig,
    triedModels: readonly string[],
    err: unknown,
  ): NextFallbackResult | null {
    const autoFallback = bot.runtime.autoFallback;
    if (!autoFallback?.enabled) return null;

    const errorKind = classifyModelError(err);
    if (!errorKind) return null;

    if (!autoFallback.onErrors.includes(errorKind)) {
      return null;
    }

    const triedSet = new Set(triedModels.map((m) => m.trim()).filter(Boolean));
    for (const candidate of bot.runtime.fallbackModels ?? []) {
      const trimmed = candidate.trim();
      if (!trimmed || triedSet.has(trimmed)) continue;
      const msg = errorToText(err).replace(/\s+/g, ' ').trim();
      const shortMsg = msg.length > 160 ? `${msg.slice(0, 159)}…` : msg;
      return {
        nextModel: trimmed,
        reason: shortMsg ? `${errorKind}: ${shortMsg}` : errorKind,
        errorKind,
      };
    }

    return null;
  }
}
