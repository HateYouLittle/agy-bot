import type { QuotaAlertConfig } from '../config/schema.js';
import type { BotSqliteStore } from '../memory/sqlite-store.js';
import {
  formatBucketLabel,
  formatCompactResetInfo,
  formatUsageTimestamp,
  getQuotaLevel,
  type AgyUsageBucket,
  type AgyUsageResult,
} from '../runtime/usage-fetcher.js';

export type QuotaAlertKind = 'critical' | 'low' | 'pre_reset_surplus';

export interface QuotaAlertFinding {
  kind: QuotaAlertKind;
  groupName: string;
  bucketId: string;
  bucketLabel: string;
  window: string;
  remainingPct: number;
  resetTime?: string;
  resetPrimary: string;
  resetSecondary: string;
  hoursUntilReset?: number;
  alertKey: string;
}

function normalizeBucketWindow(bucket: AgyUsageBucket): 'weekly' | '5h' | 'other' {
  const w = (bucket.window ?? '').toLowerCase();
  if (w === 'weekly') return 'weekly';
  if (w === '5h') return '5h';
  const id = bucket.id.toLowerCase();
  if (id.includes('weekly')) return 'weekly';
  if (id.includes('5h')) return '5h';
  return 'other';
}

export function evaluateQuotaAlerts(
  usage: AgyUsageResult,
  config: QuotaAlertConfig,
  store: BotSqliteStore,
  options?: { now?: Date; timeZone?: string; force?: boolean },
): QuotaAlertFinding[] {
  const now = options?.now ?? new Date();
  const timeZone = options?.timeZone;
  const force = options?.force ?? false;
  const findings: QuotaAlertFinding[] = [];

  const criticalThreshold = Math.min(config.criticalThresholdPct, config.lowThresholdPct);
  const monitoredWindows = new Set<string>(config.monitorWindows);

  for (const group of usage.groups) {
    for (const bucket of group.buckets) {
      const window = normalizeBucketWindow(bucket);
      const { pct } = getQuotaLevel(bucket.remaining_fraction);
      const label = formatBucketLabel(bucket);
      const reset = formatCompactResetInfo(bucket, now, timeZone);
      const resetTimeKey = bucket.reset_time ?? '';

      // 1. Low / Critical quota threshold alerts
      if (monitoredWindows.has(window)) {
        const lowKey = `low:${group.name}:${bucket.id}`;
        const prev = store.getQuotaAlertState(lowKey);

        if (pct <= criticalThreshold) {
          const alreadyCritical =
            !force &&
            prev !== null &&
            prev.resetTime === resetTimeKey &&
            prev.lastLevel === 'critical';
          if (!alreadyCritical) {
            findings.push({
              kind: 'critical',
              groupName: group.name,
              bucketId: bucket.id,
              bucketLabel: label,
              window,
              remainingPct: pct,
              resetTime: bucket.reset_time,
              resetPrimary: reset.primary,
              resetSecondary: reset.secondary,
              alertKey: lowKey,
            });
          }
        } else if (pct <= config.lowThresholdPct) {
          const alreadyNotified =
            !force && prev !== null && prev.resetTime === resetTimeKey;
          if (!alreadyNotified) {
            findings.push({
              kind: 'low',
              groupName: group.name,
              bucketId: bucket.id,
              bucketLabel: label,
              window,
              remainingPct: pct,
              resetTime: bucket.reset_time,
              resetPrimary: reset.primary,
              resetSecondary: reset.secondary,
              alertKey: lowKey,
            });
          }
        } else if (
          prev !== null &&
          (prev.resetTime !== resetTimeKey || pct >= config.lowThresholdPct + 5)
        ) {
          store.deleteQuotaAlertState(lowKey);
        }
      }

      // 2. Weekly pre-reset surplus reminder (remind user before unused weekly quota expires)
      if (config.preResetHours > 0 && window === 'weekly' && bucket.reset_time) {
        const resetDate = new Date(bucket.reset_time);
        const diffMs = resetDate.getTime() - now.getTime();
        const preResetKey = `prereset:${group.name}:${bucket.id}`;
        const prev = store.getQuotaAlertState(preResetKey);

        if (!Number.isNaN(resetDate.getTime()) && diffMs > 0) {
          const hoursUntilReset = diffMs / 3_600_000;
          if (
            hoursUntilReset <= config.preResetHours &&
            pct >= config.preResetMinRemainingPct
          ) {
            const alreadyReminded =
              !force && prev !== null && prev.resetTime === resetTimeKey;
            if (!alreadyReminded) {
              findings.push({
                kind: 'pre_reset_surplus',
                groupName: group.name,
                bucketId: bucket.id,
                bucketLabel: label,
                window,
                remainingPct: pct,
                resetTime: bucket.reset_time,
                resetPrimary: reset.primary,
                resetSecondary: reset.secondary,
                hoursUntilReset,
                alertKey: preResetKey,
              });
            }
          } else if (prev !== null && prev.resetTime !== resetTimeKey) {
            store.deleteQuotaAlertState(preResetKey);
          }
        } else if (prev !== null && prev.resetTime !== resetTimeKey) {
          store.deleteQuotaAlertState(preResetKey);
        }
      }
    }
  }

  return findings;
}

export function commitQuotaAlertFindings(
  findings: QuotaAlertFinding[],
  store: BotSqliteStore,
  nowMs = Date.now(),
): void {
  for (const item of findings) {
    store.upsertQuotaAlertState({
      alertKey: item.alertKey,
      lastLevel: item.kind,
      lastPct: item.remainingPct,
      resetTime: item.resetTime ?? '',
      notifiedAt: nowMs,
    });
  }
}

export function formatQuotaAlertMarkdown(
  findings: QuotaAlertFinding[],
  options?: { now?: Date; timeZone?: string },
): string {
  const now = options?.now ?? new Date();
  const lines: string[] = [];

  for (const f of findings) {
    const icon =
      f.kind === 'critical' ? '🚨' : f.kind === 'low' ? '⚠️' : '⏳';
    const tag =
      f.kind === 'critical'
        ? '严重低额度'
        : f.kind === 'low'
          ? '低额度预警'
          : '重置前余量提醒';
    const resetText = f.resetSecondary
      ? `${f.resetPrimary}（${f.resetSecondary}）`
      : f.resetPrimary;
    lines.push(
      `${icon} **[${tag}] ${f.groupName} · ${f.bucketLabel}**：剩余 **${f.remainingPct}%** — ${resetText}`,
    );
  }

  lines.push('');
  lines.push(`检测时间：${formatUsageTimestamp(now, options?.timeZone, false)}`);
  return lines.join('\n');
}
