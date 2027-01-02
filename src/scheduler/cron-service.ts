import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { BotRegistry } from '../bots/bot-registry.js';
import { getBotPaths } from '../config/paths.js';
import type { QuotaAlertConfig } from '../config/schema.js';
import type {
  CronExecutionMode,
  CronJobRecord,
  CronJobType,
  CronRunRecord,
} from '../memory/sqlite-store.js';
import type { BotRuntimePool } from '../runtime/bot-runtime-pool.js';
import { runEphemeralAcpPrompt } from '../runtime/ephemeral-acp-runner.js';
import { DrainInProgressError, type GatewayDrainer } from '../runtime/gateway-drainer.js';
import { runHeadlessStructured } from '../runtime/headless-runner.js';
import type { ModelRouter } from '../runtime/model-router.js';
import {
  fetchAgyUsage,
  formatUsageMarkdown,
  type AgyUsageResult,
} from '../runtime/usage-fetcher.js';
import type { ChannelAdapter, ChannelManager } from '../semantic/channel-adapter.js';
import {
  detectImageFormatFromFile,
  isFeishuUploadableImageMime,
} from '../semantic/image-mime.js';
import type { SessionStore } from '../semantic/session-store.js';
import type { DeliveryTarget, OutboundArtifact } from '../semantic/types.js';
import {
  formatScheduledTime,
  getNextRunAt,
  normalizeTimeZone,
  validateCronExpression,
} from './cron-expr.js';
import {
  commitQuotaAlertFindings,
  evaluateQuotaAlerts,
  formatQuotaAlertMarkdown,
  type QuotaAlertFinding,
} from './quota-monitor.js';

export interface PreflightResult {
  proceed: boolean;
  failed?: boolean;
  stdout?: string;
  reason?: string;
}

export interface SchedulerServiceOptions {
  customHome?: string;
  sessionStore: SessionStore;
  channelManager: ChannelManager;
  fetchUsage?: (botId: string) => Promise<AgyUsageResult>;
  runtimePool?: BotRuntimePool;
  modelRouter?: ModelRouter;
  drainer?: GatewayDrainer;
  runEphemeralAcp?: typeof runEphemeralAcpPrompt;
  runPrompt?: (opts: {
    botId: string;
    prompt: string;
    model?: string;
    customHome?: string;
  }) => Promise<string>;
  runPreflight?: (cmd: string, cwd: string) => Promise<PreflightResult>;
  deliveryRetryAttempts?: number;
  deliveryRetryDelayMs?: number;
  now?: () => number;
  tickIntervalMs?: number;
  onEvent?: (evt: { type: string; data: unknown }) => void;
  onLog?: (msg: string) => void;
}

export interface CreateCronJobInput {
  name?: string;
  schedule: string;
  timezone?: string;
  jobType?: CronJobType;
  executionMode?: CronExecutionMode;
  prompt: string;
  model?: string | null;
  preflightCmd?: string | null;
  silentToken?: string | null;
  channelId: string;
  chatId: string;
  chatType?: 'p2p' | 'group';
  threadId?: string | null;
  enabled?: boolean;
}

export interface UpdateCronJobInput {
  name?: string;
  schedule?: string;
  timezone?: string;
  jobType?: CronJobType;
  executionMode?: CronExecutionMode;
  prompt?: string;
  model?: string | null;
  preflightCmd?: string | null;
  silentToken?: string | null;
  channelId?: string;
  chatId?: string;
  chatType?: 'p2p' | 'group';
  threadId?: string | null;
  enabled?: boolean;
}

export interface CronRunOutcome {
  job: CronJobRecord;
  status: 'ok' | 'skipped' | 'error';
  summary?: string;
  error?: string;
  delivered: boolean;
  messageId?: string | null;
}

export interface QuotaCheckOutcome {
  botId: string;
  usage: AgyUsageResult;
  findings: QuotaAlertFinding[];
  notified: boolean;
  targetChannelId?: string;
  error?: string;
}

const MAX_CRON_RESULT_CHARS = 3500;
export const DEFAULT_SILENT_TOKEN = '[NO_ALERT]';

export function shouldSuppressCronOutput(output: string, silentToken?: string | null): boolean {
  const trimmed = output.trim();
  if (!trimmed) return false;
  const custom = silentToken?.trim();
  const lowered = trimmed.toLowerCase();
  if (custom) {
    const tokenLower = custom.toLowerCase();
    if (
      lowered === tokenLower ||
      lowered.startsWith(`${tokenLower}\n`) ||
      lowered.startsWith(`${tokenLower} `) ||
      lowered.endsWith(`\n${tokenLower}`) ||
      lowered.endsWith(` ${tokenLower}`)
    ) {
      return true;
    }
    return trimmed.split(/\r?\n/).some((line) => line.trim().toLowerCase() === tokenLower);
  }
  const defaultLower = DEFAULT_SILENT_TOKEN.toLowerCase();
  return (
    lowered === defaultLower ||
    lowered === 'no_alert' ||
    lowered.startsWith(`${defaultLower}\n`) ||
    lowered.startsWith(`${defaultLower} `) ||
    lowered.endsWith(`\n${defaultLower}`) ||
    trimmed.split(/\r?\n/).some((line) => line.trim().toLowerCase() === defaultLower)
  );
}

function defaultRunPreflight(cmd: string, cwd: string): Promise<PreflightResult> {
  return new Promise((resolve) => {
    execFile(
      '/bin/sh',
      ['-c', cmd],
      {
        cwd: existsSync(cwd) ? cwd : undefined,
        timeout: 120_000,
        maxBuffer: 512 * 1024,
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ proceed: true, failed: false, stdout: stdout.trim() });
          return;
        }
        const execErr = err as NodeJS.ErrnoException & {
          killed?: boolean;
          signal?: NodeJS.Signals | null;
          code?: number | string;
        };
        const isNormalNonZeroSkip =
          typeof execErr.code === 'number' &&
          execErr.code >= 1 &&
          execErr.code <= 125 &&
          !execErr.killed &&
          !execErr.signal;
        const detail = stderr.trim() || stdout.trim() || err.message;
        resolve({
          proceed: false,
          failed: !isNormalNonZeroSkip,
          stdout: stdout.trim(),
          reason: detail.slice(0, 300),
        });
      },
    );
  });
}

async function runWithConcurrency(
  tasks: Array<() => Promise<void>>,
  limit: number,
): Promise<void> {
  if (tasks.length === 0) return;
  let index = 0;
  const workerCount = Math.min(Math.max(1, limit), tasks.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (index < tasks.length) {
      const current = index;
      index += 1;
      await tasks[current]();
    }
  });
  await Promise.allSettled(workers);
}

function safeComputeNextRunAt(
  schedule: string,
  afterMs: number,
  timezone: string,
): number | null {
  try {
    return getNextRunAt(schedule, afterMs, timezone);
  } catch {
    return null;
  }
}

function truncateSummary(text: string, maxChars = MAX_CRON_RESULT_CHARS): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars - 1)}…`;
}

function parseChatKey(chatKey: string): {
  channelId: string;
  chatType: 'p2p' | 'group';
  chatId: string;
  threadId?: string;
} | null {
  const parts = chatKey.split(':');
  if (parts.length < 3) return null;
  const channelId = parts[0];
  const chatType = parts[1] === 'group' ? 'group' : 'p2p';
  const chatId = parts[2];
  const threadId = parts.length > 3 ? parts.slice(3).join(':') : undefined;
  return { channelId, chatType, chatId, threadId };
}

export class SchedulerService {
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private stopped = false;
  private readonly runningJobs = new Set<string>();
  private readonly activeTaskControllers = new Map<string, AbortController>();
  private readonly lastQuotaCheckAt = new Map<string, number>();
  private readonly log: (msg: string) => void;
  private readonly nowFn: () => number;

  constructor(private readonly options: SchedulerServiceOptions) {
    this.log = options.onLog ?? (() => {});
    this.nowFn = options.now ?? (() => Date.now());
  }

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    const intervalMs = this.options.tickIntervalMs ?? 30_000;
    this.timer = setInterval(() => {
      void this.tick();
    }, intervalMs);
    this.timer.unref?.();
    this.log(`SchedulerService started (tick every ${Math.round(intervalMs / 1000)}s)`);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  // ── Cron Job Management ──────────────────────────────────────────────────

  listJobs(botId: string): CronJobRecord[] {
    return this.options.sessionStore.getStore(botId).listCronJobs();
  }

  resolveJobByRef(
    botId: string,
    rawRef: string,
  ): { job?: CronJobRecord; error?: string } {
    const ref = rawRef.trim();
    if (!ref) return { error: '请提供定时任务 ID 或序号。' };
    const jobs = this.listJobs(botId);

    const exact = jobs.find((j) => j.id === ref);
    if (exact) return { job: exact };

    if (/^\d+$/.test(ref)) {
      const idx = Number(ref) - 1;
      if (idx >= 0 && idx < jobs.length) {
        return { job: jobs[idx] };
      }
    }

    const lowered = ref.toLowerCase();
    const matches = jobs.filter(
      (j) =>
        j.id.toLowerCase().startsWith(lowered) ||
        j.name.toLowerCase() === lowered,
    );
    if (matches.length === 1) return { job: matches[0] };
    if (matches.length > 1) {
      const preview = matches
        .slice(0, 5)
        .map((j) => `\`${j.id}\``)
        .join('、');
      return { error: `匹配到多个定时任务（${preview}），请提供更完整的 ID。` };
    }
    return { error: `未找到定时任务 \`${ref}\`。` };
  }

  createJob(botId: string, input: CreateCronJobInput): CronJobRecord {
    const schedule = input.schedule.trim();
    const timezone = (input.timezone ?? 'auto').trim() || 'auto';
    validateCronExpression(schedule, timezone);

    const jobType: CronJobType = input.jobType ?? 'prompt';
    const prompt = input.prompt.trim();
    if (jobType !== 'usage_report' && !prompt) {
      throw new Error('定时任务内容不能为空');
    }

    const defaultName =
      jobType === 'usage_report'
        ? prompt || '定时额度播报'
        : prompt.length > 24
          ? `${prompt.slice(0, 24)}…`
          : prompt;

    const nowMs = this.nowFn();
    const enabled = input.enabled !== false;
    const nextRunAt = enabled ? getNextRunAt(schedule, nowMs, timezone) : null;
    const store = this.options.sessionStore.getStore(botId);

    const created = store.createCronJob({
      name: input.name?.trim() || defaultName,
      schedule,
      timezone,
      jobType,
      executionMode: input.executionMode ?? 'acp',
      prompt: prompt || (jobType === 'usage_report' ? '推送订阅额度使用情况' : ''),
      model: input.model?.trim() || null,
      preflightCmd: input.preflightCmd?.trim() || null,
      silentToken: input.silentToken?.trim() || null,
      channelId: input.channelId,
      chatId: input.chatId,
      chatType: input.chatType ?? 'p2p',
      threadId: input.threadId ?? null,
      enabled,
      nextRunAt,
    });

    this.options.onEvent?.({
      type: 'cron_job_created',
      data: { botId, jobId: created.id, schedule: created.schedule },
    });
    return created;
  }

  setJobEnabled(botId: string, ref: string, enabled: boolean): CronJobRecord {
    return this.updateJob(botId, ref, { enabled });
  }

  updateJob(botId: string, ref: string, patch: UpdateCronJobInput): CronJobRecord {
    const resolved = this.resolveJobByRef(botId, ref);
    if (!resolved.job) {
      throw new Error(resolved.error ?? '定时任务不存在');
    }
    const existing = resolved.job;
    const schedule = patch.schedule !== undefined ? patch.schedule.trim() : existing.schedule;
    const timezone =
      patch.timezone !== undefined
        ? patch.timezone.trim() || 'auto'
        : existing.timezone;
    if (patch.schedule !== undefined || patch.timezone !== undefined) {
      validateCronExpression(schedule, timezone);
    }

    const jobType = patch.jobType ?? existing.jobType;
    const prompt = patch.prompt !== undefined ? patch.prompt.trim() : existing.prompt;
    if (jobType !== 'usage_report' && !prompt) {
      throw new Error('定时任务内容不能为空');
    }

    const enabled = patch.enabled !== undefined ? patch.enabled : existing.enabled;
    const recalcNext =
      patch.enabled !== undefined ||
      patch.schedule !== undefined ||
      patch.timezone !== undefined;
    const nextRunAt = recalcNext
      ? enabled
        ? getNextRunAt(schedule, this.nowFn(), timezone)
        : null
      : existing.nextRunAt;

    const updated = this.options.sessionStore.getStore(botId).updateCronJob(existing.id, {
      ...(patch.name !== undefined ? { name: patch.name.trim() || existing.name } : {}),
      schedule,
      timezone,
      jobType,
      ...(patch.executionMode !== undefined ? { executionMode: patch.executionMode } : {}),
      prompt: prompt || (jobType === 'usage_report' ? '推送订阅额度使用情况' : existing.prompt),
      ...(patch.model !== undefined ? { model: patch.model?.trim() || null } : {}),
      ...(patch.preflightCmd !== undefined
        ? { preflightCmd: patch.preflightCmd?.trim() || null }
        : {}),
      ...(patch.silentToken !== undefined
        ? { silentToken: patch.silentToken?.trim() || null }
        : {}),
      ...(patch.channelId !== undefined ? { channelId: patch.channelId.trim() } : {}),
      ...(patch.chatId !== undefined ? { chatId: patch.chatId.trim() } : {}),
      ...(patch.chatType !== undefined ? { chatType: patch.chatType } : {}),
      ...(patch.threadId !== undefined ? { threadId: patch.threadId?.trim() || null } : {}),
      enabled,
      nextRunAt,
    });
    if (!updated) {
      throw new Error(`定时任务 ${existing.id} 更新失败`);
    }
    this.options.onEvent?.({
      type: 'cron_job_updated',
      data: { botId, jobId: updated.id, enabled: updated.enabled, schedule: updated.schedule },
    });
    return updated;
  }

  deleteJob(botId: string, ref: string): CronJobRecord {
    const resolved = this.resolveJobByRef(botId, ref);
    if (!resolved.job) {
      throw new Error(resolved.error ?? '定时任务不存在');
    }
    this.options.sessionStore.getStore(botId).deleteCronJob(resolved.job.id);
    this.options.onEvent?.({
      type: 'cron_job_deleted',
      data: { botId, jobId: resolved.job.id },
    });
    return resolved.job;
  }

  listJobRuns(botId: string, ref: string, limit = 5): { job: CronJobRecord; runs: CronRunRecord[] } {
    const resolved = this.resolveJobByRef(botId, ref);
    if (!resolved.job) {
      throw new Error(resolved.error ?? '定时任务不存在');
    }
    const runs = this.options.sessionStore.getStore(botId).listCronRuns(resolved.job.id, limit);
    return { job: resolved.job, runs };
  }

  async runJobNow(botId: string, ref: string): Promise<CronRunOutcome> {
    const resolved = this.resolveJobByRef(botId, ref);
    if (!resolved.job) {
      throw new Error(resolved.error ?? '定时任务不存在');
    }
    return await this.executeJob(botId, resolved.job, { manual: true });
  }

  cancelTask(botId: string, taskId: string): boolean {
    const key = `${botId}:${taskId}`;
    const controller = this.activeTaskControllers.get(key);
    if (!controller || controller.signal.aborted) {
      return false;
    }
    controller.abort(new Error(`Cron task ${taskId} cancelled by user`));
    return true;
  }

  // ── Quota Alert Management ───────────────────────────────────────────────

  getQuotaAlertConfig(botId: string): QuotaAlertConfig {
    return new BotRegistry(this.options.customHome).getBot(botId).quotaAlert;
  }

  updateQuotaAlertConfig(
    botId: string,
    patch: Partial<QuotaAlertConfig>,
  ): QuotaAlertConfig {
    const registry = new BotRegistry(this.options.customHome);
    const updated = registry.updateBot(botId, (current) => ({
      ...current,
      quotaAlert: {
        ...current.quotaAlert,
        ...patch,
      },
    }));
    // Reset check throttle so newly enabled alerts run promptly on next tick
    if (patch.enabled === true) {
      this.lastQuotaCheckAt.delete(botId);
    }
    return updated.quotaAlert;
  }

  async checkQuotaAlertsForBot(
    botId: string,
    opts?: { force?: boolean; notifyTarget?: DeliveryTarget; now?: Date },
  ): Promise<QuotaCheckOutcome> {
    const nowDate = opts?.now ?? new Date(this.nowFn());
    const bot = new BotRegistry(this.options.customHome).getBot(botId);
    const config = bot.quotaAlert;
    const usage = await this.loadUsage(botId);
    const store = this.options.sessionStore.getStore(botId);

    const findings = evaluateQuotaAlerts(usage, config, store, {
      now: nowDate,
      force: opts?.force,
    });

    if (findings.length === 0) {
      return { botId, usage, findings, notified: false };
    }

    const resolved = this.resolveNotificationDelivery(botId, opts?.notifyTarget ?? {
      channelId: config.targetChannelId ?? '',
      channelType: 'feishu',
      chatId: config.targetChatId ?? '',
      chatType: config.targetChatType ?? 'p2p',
      chatKey: '',
    });

    if (!resolved) {
      this.log(
        `[quota-alert:${botId}] ${findings.length} alert(s) triggered but no active target channel/chat found`,
      );
      return {
        botId,
        usage,
        findings,
        notified: false,
        error: '未找到可用的推送渠道或会话（请先在飞书/微信对话中发送 /quota on 绑定目标会话）',
      };
    }

    const { adapter, target } = resolved;
    try {
      const alertSummary = formatQuotaAlertMarkdown(findings, { now: nowDate });
      const hasCritical = findings.some((f) => f.kind === 'critical');
      const hasLow = findings.some((f) => f.kind === 'low');
      const title = hasCritical
        ? '🚨 订阅额度严重预警'
        : hasLow
          ? '⚠️ 订阅额度低余量预警'
          : '⏳ 订阅周额重置前提醒';

      const sentMessageId = await this.deliverWithRetry(async () => {
        if (adapter.sendQuotaAlertCard) {
          const ref = await adapter.sendQuotaAlertCard(target, findings, usage);
          return ref?.messageId || null;
        }
        const msgId = await adapter.sendStatusCard(target, title, alertSummary);
        return typeof msgId === 'string' ? msgId : null;
      });

      if (sentMessageId) {
        store.recordBroadcastMessage({
          messageId: sentMessageId,
          channelId: adapter.channelId,
          chatId: target.chatId,
          kind: 'quota_alert',
          title,
          summary: alertSummary,
          meta: { findingsCount: findings.length },
          createdAt: nowDate.getTime(),
        });
      }

      commitQuotaAlertFindings(findings, store, nowDate.getTime());
      this.options.onEvent?.({
        type: 'quota_alert_sent',
        data: { botId, channelId: adapter.channelId, count: findings.length },
      });
      return {
        botId,
        usage,
        findings,
        notified: true,
        targetChannelId: adapter.channelId,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`[quota-alert:${botId}] failed to deliver alert via ${adapter.channelId}: ${msg}`);
      return {
        botId,
        usage,
        findings,
        notified: false,
        targetChannelId: adapter.channelId,
        error: msg,
      };
    }
  }

  // ── Scheduler Loop ───────────────────────────────────────────────────────

  async tick(overrideNowMs?: number): Promise<{ jobsTriggered: number; quotaChecksRun: number }> {
    if (this.stopped || this.ticking) return { jobsTriggered: 0, quotaChecksRun: 0 };
    if (this.options.drainer?.isDraining()) {
      this.log('[scheduler] skipping tick while gateway is draining');
      return { jobsTriggered: 0, quotaChecksRun: 0 };
    }
    this.ticking = true;
    let jobsTriggered = 0;
    let quotaChecksRun = 0;

    try {
      const nowMs = overrideNowMs ?? this.nowFn();
      const bots = new BotRegistry(this.options.customHome).listBots();
      const tasks: Array<() => Promise<void>> = [];

      for (const bot of bots) {
        if (this.stopped) break;
        if (this.options.drainer?.isDraining()) {
          this.log('[scheduler] stopping tick early because gateway entered drain mode');
          break;
        }
        const store = this.options.sessionStore.getStore(bot.id);
        const jobs = store.listCronJobs({ enabledOnly: true });

        for (const job of jobs) {
          if (this.stopped) break;
          if (this.options.drainer?.isDraining()) {
            this.log(`[scheduler] skipping remaining cron jobs for ${bot.id} while draining`);
            break;
          }
          const runKey = `${bot.id}:${job.id}`;
          if (this.runningJobs.has(runKey)) continue;

          // Backfill nextRunAt if missing
          if (job.nextRunAt === null) {
            try {
              const next = getNextRunAt(job.schedule, nowMs, job.timezone);
              store.updateCronJob(job.id, { nextRunAt: next });
            } catch (err) {
              this.log(
                `[cron:${bot.id}:${job.id}] invalid schedule "${job.schedule}": ${err instanceof Error ? err.message : String(err)}`,
              );
            }
            continue;
          }

          if (job.nextRunAt <= nowMs) {
            // Advance nextRunAt immediately before launching execution to prevent duplicate triggers
            let next: number | null;
            try {
              next = getNextRunAt(job.schedule, nowMs, job.timezone);
            } catch (err) {
              this.log(
                `[cron:${bot.id}:${job.id}] invalid schedule "${job.schedule}": ${err instanceof Error ? err.message : String(err)}`,
              );
              continue;
            }
            const updatedJob = store.updateCronJob(job.id, { nextRunAt: next }) ?? {
              ...job,
              nextRunAt: next,
            };
            jobsTriggered += 1;
            const botId = bot.id;
            tasks.push(async () => {
              if (this.stopped || this.runningJobs.has(runKey)) return;
              try {
                await this.executeJob(botId, updatedJob, { manual: false });
              } catch (err) {
                this.log(
                  `[cron:${botId}:${updatedJob.id}] tick execution error: ${err instanceof Error ? err.message : String(err)}`,
                );
              }
            });
          }
        }

        // Periodic quota alert check per bot
        if (!this.stopped && bot.quotaAlert.enabled) {
          const intervalMs = bot.quotaAlert.checkIntervalMinutes * 60_000;
          const lastChecked = this.lastQuotaCheckAt.get(bot.id) ?? 0;
          if (lastChecked === 0 || nowMs - lastChecked >= intervalMs) {
            this.lastQuotaCheckAt.set(bot.id, nowMs);
            quotaChecksRun += 1;
            const botId = bot.id;
            tasks.push(async () => {
              if (this.stopped) return;
              try {
                await this.checkQuotaAlertsForBot(botId, { now: new Date(nowMs) });
              } catch (err) {
                this.log(
                  `[quota-alert:${botId}] check error: ${err instanceof Error ? err.message : String(err)}`,
                );
              }
            });
          }
        }
      }

      await runWithConcurrency(tasks, 4);
    } finally {
      this.ticking = false;
    }

    return { jobsTriggered, quotaChecksRun };
  }

  // ── Internal Execution & Delivery ────────────────────────────────────────

  private persistCronOutcome(
    store: ReturnType<SessionStore['getStore']>,
    job: CronJobRecord,
    opts: { manual: boolean },
    outcome: {
      startedAt: number;
      finishedAt: number;
      status: 'ok' | 'skipped' | 'error';
      summary?: string | null;
      error?: string | null;
      recomputeNextRunAt: boolean;
    },
  ): CronJobRecord | null {
    const latest = store.getCronJob(job.id);
    if (!latest) {
      return null;
    }
    const patch: Parameters<typeof store.updateCronJob>[1] = {
      lastRunAt: outcome.finishedAt,
      lastStatus: outcome.status,
      lastError: outcome.error ?? null,
    };
    if (outcome.summary !== undefined) {
      patch.lastSummary = outcome.summary ? outcome.summary.slice(0, 400) : null;
    }
    if (outcome.recomputeNextRunAt) {
      if (!latest.enabled) {
        patch.nextRunAt = null;
      } else if (opts.manual) {
        patch.nextRunAt =
          latest.nextRunAt ??
          safeComputeNextRunAt(latest.schedule, outcome.finishedAt, latest.timezone);
      } else {
        patch.nextRunAt = safeComputeNextRunAt(
          latest.schedule,
          outcome.finishedAt,
          latest.timezone,
        );
      }
    }

    const updated = store.updateCronJob(latest.id, patch) ?? latest;
    store.recordCronRun({
      jobId: latest.id,
      startedAt: outcome.startedAt,
      finishedAt: outcome.finishedAt,
      status: outcome.status,
      summary: outcome.summary ? outcome.summary.slice(0, 600) : null,
      error: outcome.error ? outcome.error.slice(0, 500) : null,
    });
    return updated;
  }

  private async executeJob(
    botId: string,
    job: CronJobRecord,
    opts: { manual: boolean },
  ): Promise<CronRunOutcome> {
    const runKey = `${botId}:${job.id}`;
    if (this.runningJobs.has(runKey)) {
      throw new Error(`定时任务 ${job.id} 正在执行中，请稍后再试。`);
    }
    this.runningJobs.add(runKey);

    const startedAt = this.nowFn();
    const store = this.options.sessionStore.getStore(botId);
    const bot = new BotRegistry(this.options.customHome).getBot(botId);
    const explicitModel =
      job.model && job.model.toLowerCase() !== 'auto'
        ? job.model.trim()
        : undefined;
    const initialRequestedModel =
      job.jobType === 'prompt'
        ? explicitModel ?? bot.runtime.entrypointModels?.cron ?? bot.runtime.defaultModel ?? null
        : null;

    const task = store.createTaskRun({
      kind: 'cron',
      status: 'running',
      title: job.name,
      sourceChannelId: job.channelId,
      sourceChatId: job.chatId,
      requestedModel: initialRequestedModel,
      startedAt,
    });
    const taskKey = `${botId}:${task.taskId}`;
    const abortController = new AbortController();
    this.activeTaskControllers.set(taskKey, abortController);

    let actualModel: string | null = null;
    let fallbackReason: string | null = null;
    let toolCallsCount = 0;
    let taskDurationMs: number | undefined;
    let taskSessionId: string | null = null;

    try {
      // Optional lightweight preflight gate (zero LLM token cost when condition is not met)
      let preflightStdout = '';
      if (job.preflightCmd) {
        const bot = new BotRegistry(this.options.customHome).getBot(botId);
        if (bot.runtime.approvalPolicy === 'strict' || bot.runtime.sandbox === true) {
          throw new Error(
            '当前 Bot 启用了 strict 审批或 sandbox 隔离，拒绝执行宿主 shell preflightCmd',
          );
        }
        const workspaceDir = getBotPaths(botId, this.options.customHome).workspaceDir;
        const preflightRunner = this.options.runPreflight ?? defaultRunPreflight;
        const gate = await preflightRunner(job.preflightCmd, workspaceDir);
        if (!gate.proceed) {
          if (gate.failed) {
            throw new Error(`Preflight 执行失败${gate.reason ? `：${gate.reason}` : ''}`);
          }
          const finishedAt = this.nowFn();
          const skipSummary = `Preflight 静默跳过${gate.reason ? `：${gate.reason}` : ''}`;
          const updated =
            this.persistCronOutcome(store, job, opts, {
              startedAt,
              finishedAt,
              status: 'skipped',
              summary: skipSummary,
              error: null,
              recomputeNextRunAt: true,
            }) ?? job;
          store.finishTaskRun(task.taskId, {
            status: 'succeeded',
            durationMs: Math.max(0, finishedAt - startedAt),
            summary: skipSummary.slice(0, 600),
            finishedAt,
          });
          this.options.onEvent?.({
            type: 'cron_job_finished',
            data: { botId, jobId: job.id, taskId: task.taskId, status: 'skipped', delivered: false },
          });
          return { job: updated, status: 'skipped', summary: skipSummary, delivered: false };
        }
        preflightStdout = gate.stdout ?? '';
      }

      let summary = '';
      let delivered = false;
      let sentMessageId: string | null = null;
      let usagePayload: AgyUsageResult | undefined;
      let promptFooter = '';
      let promptSuppressed = false;
      let pendingArtifacts: ReturnType<typeof store.claimPendingOutboundArtifacts> = [];

      if (job.jobType === 'usage_report') {
        usagePayload = await this.loadUsage(botId);
        const tz = normalizeTimeZone(job.timezone);
        summary = truncateSummary(formatUsageMarkdown(usagePayload, { timeZone: tz }));
      } else if (job.jobType === 'text') {
        summary = truncateSummary(
          preflightStdout && job.prompt.includes('{{preflight}}')
            ? job.prompt.replaceAll('{{preflight}}', preflightStdout)
            : job.prompt,
        );
      } else {
        // jobType === 'prompt'
        const effectivePrompt =
          preflightStdout && job.prompt.includes('{{preflight}}')
            ? job.prompt.replaceAll('{{preflight}}', preflightStdout)
            : preflightStdout
              ? `${job.prompt}\n\n[Preflight Output]\n${preflightStdout}`
              : job.prompt;

        const useAcp =
          (job.executionMode ?? 'acp') === 'acp' &&
          Boolean(this.options.runtimePool || this.options.runEphemeralAcp);
        const artifactChatKey = `cron:${job.id}:${task.taskId}`;

        let output = '';
        let effectiveModel = initialRequestedModel ?? undefined;

        if (useAcp) {
          const acpRunner = this.options.runEphemeralAcp ?? runEphemeralAcpPrompt;
          const runCall = async () =>
            await acpRunner({
              botId,
              prompt: effectivePrompt,
              pool: this.options.runtimePool as BotRuntimePool,
              entrypoint: 'cron',
              model: explicitModel,
              activeTurnChatKey: artifactChatKey,
              modelRouter: this.options.modelRouter,
              customHome: this.options.customHome,
              timeoutMs: 180_000,
              signal: abortController.signal,
              onFallback: (info) => {
                this.log(
                  `[cron:${botId}:${job.id}] model fallback ${info.fromModel ?? 'default'} -> ${info.toModel} (${info.reason})`,
                );
              },
            });

          const acpResult = this.options.drainer
            ? await this.options.drainer.track(`cron:${botId}:${job.id}:${task.taskId}`, runCall)
            : await runCall();

          output = acpResult.text.trim();
          actualModel = acpResult.actualModel ?? null;
          fallbackReason = acpResult.fallbackReason ?? null;
          toolCallsCount = acpResult.toolCallsCount ?? 0;
          taskDurationMs = acpResult.durationMs;
          taskSessionId = acpResult.sessionId || null;
          effectiveModel = acpResult.actualModel ?? acpResult.requestedModel ?? effectiveModel;

          store.updateTaskRun(task.taskId, {
            sessionId: taskSessionId,
            requestedModel: acpResult.requestedModel ?? initialRequestedModel,
            actualModel,
            fallbackReason,
            toolCallsCount,
          });
        } else {
          const runCall = async () => await this.executePrompt(botId, effectivePrompt, effectiveModel);
          output = (
            this.options.drainer
              ? await this.options.drainer.track(`cron:${botId}:${job.id}:${task.taskId}`, runCall)
              : await runCall()
          ).trim();
          actualModel = effectiveModel ?? null;
        }

        pendingArtifacts = useAcp ? store.claimPendingOutboundArtifacts(artifactChatKey) : [];
        promptSuppressed = shouldSuppressCronOutput(output, job.silentToken);

        if (promptSuppressed && pendingArtifacts.length === 0) {
          const finishedAt = this.nowFn();
          const skipSummary = `命中静默标记（${job.silentToken || DEFAULT_SILENT_TOKEN}），已静默跳过推送`;
          const updated =
            this.persistCronOutcome(store, job, opts, {
              startedAt,
              finishedAt,
              status: 'skipped',
              summary: skipSummary,
              error: null,
              recomputeNextRunAt: true,
            }) ?? job;
          store.finishTaskRun(task.taskId, {
            status: 'succeeded',
            durationMs: taskDurationMs ?? Math.max(0, finishedAt - startedAt),
            actualModel,
            fallbackReason,
            toolCallsCount,
            summary: skipSummary,
            finishedAt,
          });
          this.options.onEvent?.({
            type: 'cron_job_finished',
            data: { botId, jobId: job.id, taskId: task.taskId, status: 'skipped', delivered: false },
          });
          return { job: updated, status: 'skipped', summary: skipSummary, delivered: false };
        }

        if (!promptSuppressed) {
          summary = truncateSummary(output || '（任务已完成，无文本输出）');
          const fallbackNote = fallbackReason ? ' · 已降级' : '';
          promptFooter = `\n\n---\n_定时任务 \`${job.id}\` · \`${job.schedule}\`${effectiveModel ? ` · 模型 \`${effectiveModel}\`${fallbackNote}` : ''} · 直接引用回复可延续上下文_`;
        } else {
          summary = `命中静默标记（${job.silentToken || DEFAULT_SILENT_TOKEN}），已跳过文本推送并投递 ${pendingArtifacts.length} 个附件`;
        }
      }

      // Re-verify job still exists in DB before delivering and writing back
      const latestBeforeDelivery = store.getCronJob(job.id);
      if (!latestBeforeDelivery) {
        const finishedAt = this.nowFn();
        this.log(`[cron:${botId}:${job.id}] job was deleted while running; skipping delivery and DB writeback`);
        store.finishTaskRun(task.taskId, {
          status: 'succeeded',
          durationMs: taskDurationMs ?? Math.max(0, finishedAt - startedAt),
          actualModel,
          fallbackReason,
          toolCallsCount,
          summary: '任务在执行期间已被删除，已跳过推送',
          finishedAt,
        });
        return {
          job,
          status: 'skipped',
          summary: '任务在执行期间已被删除，已跳过推送',
          delivered: false,
        };
      }

      const target: DeliveryTarget = {
        channelId: latestBeforeDelivery.channelId,
        channelType: 'feishu',
        chatId: latestBeforeDelivery.chatId,
        chatType: latestBeforeDelivery.chatType,
        chatKey: latestBeforeDelivery.threadId
          ? `${latestBeforeDelivery.channelId}:${latestBeforeDelivery.chatType}:${latestBeforeDelivery.chatId}:${latestBeforeDelivery.threadId}`
          : `${latestBeforeDelivery.channelId}:${latestBeforeDelivery.chatType}:${latestBeforeDelivery.chatId}`,
        threadId: latestBeforeDelivery.threadId ?? undefined,
      };
      const delivery = this.resolveNotificationDelivery(botId, target);

      if (!delivery) {
        const finishedAt = this.nowFn();
        const deliveryError = `无法投递定时任务结果：未找到渠道 "${latestBeforeDelivery.channelId}" 或可用推送会话`;
        this.log(`[cron:${botId}:${job.id}] ${deliveryError}`);
        const updated =
          this.persistCronOutcome(store, job, opts, {
            startedAt,
            finishedAt,
            status: 'error',
            summary,
            error: deliveryError,
            recomputeNextRunAt: true,
          }) ?? latestBeforeDelivery;
        store.finishTaskRun(task.taskId, {
          status: 'failed',
          durationMs: taskDurationMs ?? Math.max(0, finishedAt - startedAt),
          actualModel,
          fallbackReason,
          toolCallsCount,
          summary: summary.slice(0, 600),
          errorMessage: deliveryError.slice(0, 500),
          finishedAt,
        });
        this.options.onEvent?.({
          type: 'cron_job_finished',
          data: { botId, jobId: job.id, taskId: task.taskId, status: 'error', delivered: false, error: deliveryError },
        });
        return {
          job: updated,
          status: 'error',
          summary,
          error: deliveryError,
          delivered: false,
        };
      }

      if (job.jobType === 'usage_report' && usagePayload) {
        sentMessageId = await this.deliverWithRetry(async () => {
          if (delivery.adapter.sendUsageCard) {
            const ref = await delivery.adapter.sendUsageCard(delivery.target, usagePayload);
            return ref?.messageId || null;
          }
          const id = await delivery.adapter.sendStatusCard(
            delivery.target,
            `⏰ ${latestBeforeDelivery.name}`,
            summary,
          );
          return typeof id === 'string' ? id : null;
        });
        delivered = true;
      } else if (job.jobType === 'text') {
        sentMessageId = await this.deliverWithRetry(async () => {
          const id = await delivery.adapter.sendStatusCard(
            delivery.target,
            `⏰ 定时提醒 · ${latestBeforeDelivery.name}`,
            summary,
          );
          return typeof id === 'string' ? id : null;
        });
        delivered = true;
      } else {
        if (!promptSuppressed) {
          sentMessageId = await this.deliverWithRetry(async () => {
            const id = await delivery.adapter.sendStatusCard(
              delivery.target,
              `⏰ ${latestBeforeDelivery.name}`,
              `${summary}${promptFooter}`,
            );
            return typeof id === 'string' ? id : null;
          });
          delivered = true;
        }
        if (pendingArtifacts.length > 0) {
          for (const item of pendingArtifacts) {
            const detectedFormat = detectImageFormatFromFile(item.filePath);
            const artifactKind: 'image' | 'file' =
              detectedFormat && isFeishuUploadableImageMime(detectedFormat.mimeType)
                ? 'image'
                : 'file';
            const artifact: OutboundArtifact = {
              filePath: item.filePath,
              fileName: item.filePath.split('/').pop() ?? 'artifact',
              kind: artifactKind,
              caption: item.caption ?? undefined,
            };
            try {
              await delivery.adapter.sendArtifact(delivery.target, artifact);
              delivered = true;
            } catch (artErr) {
              this.log(
                `[cron:${botId}:${job.id}] artifact delivery failed (${artifact.fileName}): ${artErr instanceof Error ? artErr.message : String(artErr)}`,
              );
            }
          }
        }
      }

      const finishedAt = this.nowFn();
      if (delivered && sentMessageId) {
        store.recordBroadcastMessage({
          messageId: sentMessageId,
          channelId: delivery.adapter.channelId,
          chatId: delivery.target.chatId,
          kind: 'cron',
          sourceId: job.id,
          title: latestBeforeDelivery.name,
          summary,
          meta: { schedule: latestBeforeDelivery.schedule, jobType: latestBeforeDelivery.jobType },
          createdAt: finishedAt,
        });
      }

      const updated =
        this.persistCronOutcome(store, job, opts, {
          startedAt,
          finishedAt,
          status: 'ok',
          summary,
          error: null,
          recomputeNextRunAt: true,
        }) ?? latestBeforeDelivery;
      store.finishTaskRun(task.taskId, {
        status: 'succeeded',
        durationMs: taskDurationMs ?? Math.max(0, finishedAt - startedAt),
        actualModel,
        fallbackReason,
        toolCallsCount,
        summary: summary.slice(0, 600),
        finishedAt,
      });
      this.options.onEvent?.({
        type: 'cron_job_finished',
        data: { botId, jobId: job.id, taskId: task.taskId, status: 'ok', delivered },
      });
      return { job: updated, status: 'ok', summary, delivered, messageId: sentMessageId };
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      const finishedAt = this.nowFn();
      const cancelled =
        abortController.signal.aborted || (err instanceof Error && err.name === 'AbortError');
      const interrupted = err instanceof DrainInProgressError;
      const taskStatus = cancelled ? 'cancelled' : interrupted ? 'interrupted' : 'failed';
      const updated =
        this.persistCronOutcome(store, job, opts, {
          startedAt,
          finishedAt,
          status: 'error',
          error: errorMsg.slice(0, 500),
          recomputeNextRunAt: false,
        }) ?? job;
      store.finishTaskRun(task.taskId, {
        status: taskStatus,
        durationMs: taskDurationMs ?? Math.max(0, finishedAt - startedAt),
        actualModel,
        fallbackReason,
        toolCallsCount,
        errorMessage: errorMsg.slice(0, 500),
        finishedAt,
      });
      this.log(`[cron:${botId}:${job.id}] ${taskStatus}: ${errorMsg}`);
      this.options.onEvent?.({
        type: 'cron_job_finished',
        data: { botId, jobId: job.id, taskId: task.taskId, status: 'error', error: errorMsg },
      });
      return { job: updated, status: 'error', error: errorMsg, delivered: false };
    } finally {
      this.activeTaskControllers.delete(taskKey);
      this.runningJobs.delete(runKey);
    }
  }

  private async deliverWithRetry<T>(fn: () => Promise<T>): Promise<T> {
    const maxAttempts = Math.max(1, this.options.deliveryRetryAttempts ?? 2);
    const delayMs = Math.max(0, this.options.deliveryRetryDelayMs ?? 1200);
    let lastErr: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        return await fn();
      } catch (err) {
        lastErr = err;
        if (attempt < maxAttempts && delayMs > 0) {
          await new Promise((r) => setTimeout(r, delayMs * attempt));
        }
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  private async executePrompt(
    botId: string,
    prompt: string,
    model?: string,
  ): Promise<string> {
    if (this.options.runPrompt) {
      return await this.options.runPrompt({
        botId,
        prompt,
        model,
        customHome: this.options.customHome,
      });
    }
    const bot = new BotRegistry(this.options.customHome).getBot(botId);
    const allowHeadlessTools = bot.runtime.approvalPolicy !== 'strict';
    const result = await runHeadlessStructured({
      botId,
      prompt,
      model,
      mode: allowHeadlessTools ? 'accept-edits' : 'plan',
      skipPermissions: allowHeadlessTools,
      timeoutMs: 180_000,
      customHome: this.options.customHome,
    });
    if (result.status && result.status !== 'SUCCESS') {
      throw new Error(result.error || result.response || `agy -p failed (${result.status})`);
    }
    return result.response?.trim() ?? '';
  }

  private async loadUsage(botId: string): Promise<AgyUsageResult> {
    if (this.options.fetchUsage) {
      return await this.options.fetchUsage(botId);
    }
    const workspaceDir = getBotPaths(botId, this.options.customHome).workspaceDir;
    return await fetchAgyUsage({
      botId,
      customHome: this.options.customHome,
      cwd: existsSync(workspaceDir) ? workspaceDir : undefined,
    });
  }

  private resolveNotificationDelivery(
    botId: string,
    preferred?: DeliveryTarget,
  ): { adapter: ChannelAdapter; target: DeliveryTarget } | null {
    // 1. Explicit preferred channel + chat
    if (preferred?.channelId && preferred?.chatId) {
      const adapter = this.options.channelManager.get(preferred.channelId);
      if (adapter && adapter.botId === botId) {
        const chatType = preferred.chatType ?? 'p2p';
        const chatKey =
          preferred.chatKey ||
          (preferred.threadId
            ? `${adapter.channelId}:${chatType}:${preferred.chatId}:${preferred.threadId}`
            : `${adapter.channelId}:${chatType}:${preferred.chatId}`);
        return {
          adapter,
          target: {
            channelId: adapter.channelId,
            channelType: adapter.type,
            chatId: preferred.chatId,
            chatType,
            chatKey,
            threadId: preferred.threadId,
          },
        };
      }
    }

    // 2. Fallback: find most recent session on a connected channel for this bot (prefer Feishu for proactive pushes)
    const adapters = this.options.channelManager.listByBot(botId);
    if (adapters.length === 0) return null;
    const sortedAdapters = [...adapters].sort((a, b) => {
      const score = (ad: ChannelAdapter) =>
        (ad.getStatus().connected ? 10 : 0) + (ad.type === 'feishu' ? 5 : 0);
      return score(b) - score(a);
    });

    const sessions = this.options.sessionStore.listSessions(botId, 30);
    for (const adapter of sortedAdapters) {
      const match = sessions.find((s) => s.channelId === adapter.channelId);
      if (!match) continue;
      const parsed = parseChatKey(match.chatKey);
      if (!parsed) continue;
      return {
        adapter,
        target: {
          channelId: adapter.channelId,
          channelType: adapter.type,
          chatId: parsed.chatId,
          chatType: parsed.chatType,
          chatKey: match.chatKey,
          threadId: parsed.threadId,
        },
      };
    }

    return null;
  }
}

export function formatCronJobListMarkdown(jobs: CronJobRecord[], botName?: string): string {
  if (jobs.length === 0) {
    return [
      '当前还没有配置定时任务。',
      '',
      '**快速示例**：',
      '- `/cron add 0 9 * * * 每天早上汇总今天的重要事项`',
      '- `/cron add 0 10 * * 1 --type=usage 每周一订阅额度播报`',
      '- `/cron add 30 18 * * 1-5 --type=text 记得下班打卡和提交代码！`',
    ].join('\n');
  }

  const lines: string[] = [];
  if (botName) {
    lines.push(`共 **${jobs.length}** 个定时任务：`);
    lines.push('');
  }
  jobs.forEach((job, idx) => {
    const statusIcon = job.enabled ? '🟢' : '⏸️';
    const typeLabel =
      job.jobType === 'usage_report' ? '额度播报' : job.jobType === 'text' ? '文本提醒' : 'AI 任务';
    const tzLabel = job.timezone === 'auto' ? '系统时区' : job.timezone;
    const nextStr = job.enabled
      ? formatScheduledTime(job.nextRunAt, job.timezone)
      : '已暂停';
    const lastStr = job.lastRunAt
      ? `${job.lastStatus === 'ok' ? '✅' : job.lastStatus === 'skipped' ? '⏭️' : '❌'} ${formatScheduledTime(job.lastRunAt, job.timezone)}`
      : '尚未执行';
    lines.push(
      `${idx + 1}. ${statusIcon} **${job.name}** (\`${job.id}\`) · [${typeLabel}]`,
    );
    lines.push(
      `   表达式：\`${job.schedule}\` (${tzLabel}) ｜ 下次：${nextStr} ｜ 上次：${lastStr}`,
    );
    if (job.model) {
      lines.push(`   指定模型：\`${job.model}\``);
    }
    if (job.preflightCmd) {
      lines.push(`   Preflight：\`${job.preflightCmd}\``);
    }
    if (job.lastError) {
      lines.push(`   ⚠️ 最近报错：${job.lastError.slice(0, 140)}`);
    }
  });
  return lines.join('\n');
}

export function formatQuotaAlertConfigMarkdown(config: QuotaAlertConfig): string {
  const tzDisplay = normalizeTimeZone('auto');
  void tzDisplay;
  const targetStr =
    config.targetChannelId && config.targetChatId
      ? `\`${config.targetChannelId}\` → \`${config.targetChatId}\` (${config.targetChatType ?? 'p2p'})`
      : '自动路由（优先已连接的飞书最近活跃会话）';
  return [
    `- **监控状态**：${config.enabled ? '🟢 已开启' : '⏸️ 未开启'}`,
    `- **巡检频率**：每 **${config.checkIntervalMinutes}** 分钟`,
    `- **监控窗口**：${config.monitorWindows.map((w) => (w === 'weekly' ? '每周额度 (`weekly`)' : '5 小时额度 (`5h`)')).join(' + ')}`,
    `- **低额度预警线**：≤ **${config.lowThresholdPct}%**（严重预警 ≤ **${config.criticalThresholdPct}%**）`,
    `- **周额重置前余量提醒**：${config.preResetHours > 0 ? `距离重置 ≤ **${config.preResetHours}** 小时且余量 ≥ **${config.preResetMinRemainingPct}%**` : '已关闭'}`,
    `- **推送目标**：${targetStr}`,
    '',
    '**快捷操作**：',
    '- `/quota on` / `/quota off` — 开启（并绑定当前会话）或关闭提醒',
    '- `/quota check` — 立即检测一次',
    '- `/quota set low=20 critical=10 prereset=24 minpct=30 interval=30 windows=weekly,5h`',
  ].join('\n');
}
