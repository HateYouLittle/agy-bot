import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { z, ZodError } from 'zod';
import { BotRegistry } from '../bots/bot-registry.js';
import { GitVersioner } from '../bots/git-versioner.js';
import { SharedPoolManager } from '../bots/shared-pool.js';
import { auditBotSkills } from '../bots/skill-auditor.js';
import { WorkspaceSync } from '../bots/workspace-sync.js';
import {
  BotConfigSchema,
  BotIdSchema,
  ChannelBindingSchema,
  QuotaAlertConfigSchema,
  WebhookEndpointSchema,
  type BotConfig,
} from '../config/schema.js';
import { loadGlobalConfig, upsertHomeEnvSecret } from '../config/store.js';
import type { EvolutionEngine } from '../evolution/evolution-engine.js';
import { analyzeMemoryHealth } from '../evolution/memory-consolidator.js';
import { ProposalManager } from '../evolution/proposal-manager.js';
import { WebhookHttpError, type WebhookService } from '../hooks/webhook-service.js';
import { syncBotMemoryMarkdown } from '../memory/markdown-sync.js';
import type { CronExecutionMode, CronJobType } from '../memory/sqlite-store.js';
import type { TaskKind, TaskStatus } from '../memory/task-ledger-store.js';
import type { BotRuntimePool } from '../runtime/bot-runtime-pool.js';
import type { GatewayDrainer } from '../runtime/gateway-drainer.js';
import { fetchAgyUsage, type AgyUsageResult } from '../runtime/usage-fetcher.js';
import type { SchedulerService, UpdateCronJobInput } from '../scheduler/cron-service.js';
import type { WatchdogService } from '../scheduler/watchdog-service.js';
import type { ChannelManager } from '../semantic/channel-adapter.js';
import type { SessionStore } from '../semantic/session-store.js';
import { renderDashboardHtml } from './dashboard-html.js';

export type ControlLogLevel = 'info' | 'warn' | 'error';

export interface ControlLogEntry {
  id: number;
  ts: number;
  level: ControlLogLevel;
  source: string;
  message: string;
}

export interface ControlEventEntry {
  id: number;
  ts: number;
  type: string;
  data: unknown;
}

const MAX_LOG_ENTRIES = 300;
const MAX_EVENT_HISTORY = 100;
const SSE_HEARTBEAT_MS = 25_000;
const MAX_SSE_CLIENTS = 32;
const MAX_SSE_BACKPRESSURE_BYTES = 512 * 1024;
const BODY_READ_TIMEOUT_MS = 30_000;

function inferLogLevel(msg: string): ControlLogLevel {
  const lower = msg.toLowerCase();
  if (lower.includes('error') || lower.includes('failed') || lower.includes('exception')) {
    return 'error';
  }
  if (lower.includes('warn') || lower.includes('timeout') || lower.includes('retry')) {
    return 'warn';
  }
  return 'info';
}

function inferLogSource(msg: string): string {
  const m = /^\[([^\]]+)\]/.exec(msg.trim());
  return m ? m[1] : 'gateway';
}

export interface DelegationTargetSummary {
  id: string;
  name: string;
  description: string;
  running: boolean;
  activeTurns: number;
}

export interface DelegationRunRequest {
  sourceBotId: string;
  targetBotId: string;
  task: string;
  mode?: 'sync' | 'async';
  sessionId?: string;
  continueLatest?: boolean;
  timeoutSec?: number;
  callChain?: string[];
  parentTaskId?: string;
  sourceChatKey?: string;
  originChannelId?: string;
  originChatId?: string;
  originChatType?: 'p2p' | 'group';
  originUserId?: string;
}

export interface DelegationArtifactSummary {
  filePath: string;
  fileName: string;
  caption?: string;
  delivered: boolean;
}

export interface DelegationRunResult {
  taskId: string;
  sessionId?: string;
  targetBotId: string;
  status: string;
  summary?: string;
  response?: string;
  artifacts?: DelegationArtifactSummary[];
  durationMs?: number;
  requestedModel?: string;
  actualModel?: string;
  fallbackReason?: string;
  error?: string;
}

export interface ActiveDelegationSummary {
  taskId: string;
  sourceBotId: string;
  targetBotId: string;
  mode: 'sync' | 'async';
  startedAt: number;
  callChain: string[];
}

export interface DelegationControlBridge {
  listAllowedTargets(sourceBotId: string): DelegationTargetSummary[];
  delegate(req: DelegationRunRequest): Promise<DelegationRunResult>;
  getTaskStatus(sourceBotId: string, taskId: string): unknown | null;
  cancelTask(botId: string, taskId: string): Promise<boolean>;
  listActiveDelegations(): ActiveDelegationSummary[];
}

export interface PendingInteractionSummary {
  interactionId: string;
  kind: 'approval' | 'question';
  botId: string;
  delegatedByBotId?: string;
  taskId?: string;
  title: string;
  summary?: string;
  options?: Array<{ id?: string; label: string }>;
  createdAt: number;
}

export interface ActiveTurnContext {
  botId?: string;
  parentTaskId?: string;
  callChain?: string[];
  originChannelId?: string;
  originChatId?: string;
  originChatType?: 'p2p' | 'group';
  originUserId?: string;
}

export interface RespondInteractionPayload {
  decision?: 'allow' | 'deny';
  optionId?: string;
  answer?: string;
}

export interface RespondInteractionResult {
  ok: boolean;
  error?: string;
}

const DelegationRunBodySchema = z.object({
  sourceBotId: z.string().trim().min(1).optional(),
  targetBotId: z.string().trim().min(1),
  task: z.string().trim().min(1),
  mode: z.enum(['sync', 'async']).optional(),
  sessionId: z.string().trim().min(1).optional(),
  continueLatest: z.boolean().optional(),
  timeoutSec: z.number().finite().positive().max(86_400).optional(),
  callChain: z.array(z.string().trim().min(1)).optional(),
  parentTaskId: z.string().trim().min(1).optional(),
  sourceChatKey: z.string().trim().min(1).optional(),
  originChannelId: z.string().trim().min(1).optional(),
  originChatId: z.string().trim().min(1).optional(),
  originChatType: z.enum(['p2p', 'group']).optional(),
  originUserId: z.string().trim().min(1).optional(),
});

const RespondInteractionBodySchema = z.object({
  decision: z.enum(['allow', 'deny']).optional(),
  optionId: z.string().trim().min(1).optional(),
  answer: z.string().optional(),
});

function mapDelegationErrorStatus(err: unknown): number {
  if (err && typeof err === 'object' && 'statusCode' in err) {
    const code = (err as { statusCode?: unknown }).statusCode;
    if (typeof code === 'number' && code >= 400 && code < 600) return code;
  }
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  if (msg.includes('draining') || msg.includes('not configured') || msg.includes('unavailable')) {
    return 503;
  }
  if (msg.includes('not allowed') || msg.includes('not enabled') || msg.includes('allowlist') || msg.includes('forbidden') || msg.includes('disabled') || msg.includes('unauthorized') || msg.includes('policy')) {
    return 403;
  }
  if (msg.includes('cycle') || msg.includes('loop') || msg.includes('depth') || msg.includes('concurrent') || msg.includes('concurrency') || msg.includes('conflict') || msg.includes('limit') || msg.includes('busy')) {
    return 409;
  }
  if (msg.includes('not found')) {
    return 404;
  }
  if (msg.includes('required') || msg.includes('invalid') || msg.includes('missing') || msg.includes('must be')) {
    return 400;
  }
  return 500;
}

export interface ControlServerOptions {
  customHome?: string;
  sessionStore: SessionStore;
  channelManager: ChannelManager;
  evolutionEngine: EvolutionEngine;
  scheduler?: SchedulerService;
  webhookService?: WebhookService;
  runtimePool?: BotRuntimePool;
  drainer?: GatewayDrainer;
  watchdogService?: WatchdogService;
  delegationBridge?: DelegationControlBridge;
  resolveActiveTurnContext?: (chatKey: string) => ActiveTurnContext | null;
  listPendingInteractions?: () => PendingInteractionSummary[];
  onRespondInteraction?: (
    interactionId: string,
    payload: RespondInteractionPayload,
  ) => Promise<RespondInteractionResult>;
  onCancelTask?: (botId: string, taskId: string) => Promise<boolean> | boolean;
  onDrainShutdown?: () => Promise<void> | void;
  fetchUsage?: () => Promise<AgyUsageResult>;
  onReloadChannels?: (botId?: string) => Promise<{ started: string[]; stopped: string[] }>;
  allowedHosts?: string[];
}

const VALID_TASK_KINDS = new Set<TaskKind>(['im_turn', 'cron', 'webhook', 'delegation']);
const VALID_TASK_STATUSES = new Set<TaskStatus>([
  'queued',
  'running',
  'succeeded',
  'failed',
  'cancelled',
  'interrupted',
]);
const ACTIVE_TASK_STATUSES = new Set<TaskStatus>(['queued', 'running']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mergeEntrypointModels(
  current: BotConfig['runtime']['entrypointModels'],
  patch: unknown,
): BotConfig['runtime']['entrypointModels'] {
  if (!isPlainObject(patch)) return current;
  const next: Record<string, string | undefined> = { ...current };
  for (const key of ['chat', 'cron', 'webhook', 'delegation'] as const) {
    if (!(key in patch)) continue;
    const raw = patch[key];
    if (raw === null || raw === undefined) {
      delete next[key];
    } else if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (trimmed) next[key] = trimmed;
      else delete next[key];
    } else {
      next[key] = raw as string;
    }
  }
  return next;
}

function mergeRuntimePatch(
  current: BotConfig['runtime'],
  patch: Record<string, unknown>,
): BotConfig['runtime'] {
  const next: Record<string, unknown> = { ...current };
  if ('defaultModel' in patch) {
    if (patch.defaultModel === null || patch.defaultModel === '') {
      next.defaultModel = undefined;
    } else if (typeof patch.defaultModel === 'string') {
      next.defaultModel = patch.defaultModel.trim() || undefined;
    } else {
      next.defaultModel = patch.defaultModel;
    }
  }
  if ('defaultEffort' in patch) {
    if (patch.defaultEffort === null || patch.defaultEffort === '') {
      next.defaultEffort = undefined;
    } else {
      next.defaultEffort = patch.defaultEffort;
    }
  }
  if ('defaultMode' in patch) next.defaultMode = patch.defaultMode;
  if ('approvalPolicy' in patch) next.approvalPolicy = patch.approvalPolicy;
  if ('idleTimeoutMs' in patch) next.idleTimeoutMs = patch.idleTimeoutMs;
  if ('fallbackModels' in patch) next.fallbackModels = patch.fallbackModels;
  if ('autoFallback' in patch) {
    next.autoFallback = isPlainObject(patch.autoFallback)
      ? { ...current.autoFallback, ...patch.autoFallback }
      : patch.autoFallback;
  }
  if ('entrypointModels' in patch) {
    next.entrypointModels = mergeEntrypointModels(current.entrypointModels, patch.entrypointModels);
  }
  return next as BotConfig['runtime'];
}

function parseCronExecutionMode(value: unknown): { ok: true; value?: CronExecutionMode } | { ok: false; error: string } {
  if (value === undefined) return { ok: true, value: undefined };
  if (value === 'acp' || value === 'headless') return { ok: true, value };
  return { ok: false, error: 'Field "executionMode" must be "acp" or "headless"' };
}

function validateInternalBotId(
  registry: BotRegistry,
  res: ServerResponse,
  rawBotId: string,
  label = 'botId',
): string | null {
  const parsed = BotIdSchema.safeParse(rawBotId);
  if (!parsed.success) {
    sendJson(res, 400, {
      error: `Invalid ${label}: ${parsed.error.issues[0]?.message ?? rawBotId}`,
    });
    return null;
  }
  if (!registry.hasBot(parsed.data)) {
    sendJson(res, 404, { error: `Bot "${parsed.data}" not found` });
    return null;
  }
  return parsed.data;
}

const MAX_BODY_BYTES = 512 * 1024;

function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  res.writeHead(statusCode, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function isValidControlToken(token: unknown): token is string {
  if (typeof token !== 'string') return false;
  const trimmed = token.trim();
  return trimmed.length >= 16 && !/^0+$/.test(trimmed);
}

function isLoopbackBindHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return (
    normalized === '127.0.0.1' ||
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === '[::1]'
  );
}

function extractHostnameFromHostHeader(hostHeader: string): string | null {
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed || /[\s/@\\]/.test(trimmed)) return null;
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx < 0) return null;
    const rest = trimmed.slice(closeIdx + 1);
    if (rest && !/^:\d+$/.test(rest)) return null;
    return trimmed.slice(1, closeIdx);
  }
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx >= 0) {
    const port = trimmed.slice(colonIdx + 1);
    if (!/^\d+$/.test(port)) return null;
    return trimmed.slice(0, colonIdx);
  }
  return trimmed;
}

function isAllowedLoopbackHostHeader(
  hostHeader: string | undefined,
  extraAllowedHosts?: string[],
): boolean {
  if (!hostHeader) return false;
  const hostname = extractHostnameFromHostHeader(hostHeader);
  if (!hostname) return false;
  if (hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1') {
    return true;
  }
  if (extraAllowedHosts && extraAllowedHosts.length > 0) {
    return extraAllowedHosts.some((allowed) => allowed.trim().toLowerCase() === hostname);
  }
  return false;
}

function parseRollbackRef(rawRef: unknown): string | number {
  if (rawRef === undefined || rawRef === null) return 1;
  if (typeof rawRef === 'number') {
    if (!Number.isInteger(rawRef) || rawRef < 1 || rawRef > 1000) {
      throw new WebhookHttpError(400, 'Rollback ref number must be an integer between 1 and 1000');
    }
    return rawRef;
  }
  if (typeof rawRef === 'string') {
    const trimmed = rawRef.trim();
    if (!trimmed) {
      throw new WebhookHttpError(400, 'Rollback ref must not be empty');
    }
    if (
      trimmed.startsWith('-') ||
      trimmed.includes('..') ||
      trimmed.includes('@{') ||
      !/^[A-Za-z0-9][A-Za-z0-9._/~^-]{0,127}$/.test(trimmed)
    ) {
      throw new WebhookHttpError(400, 'Invalid rollback ref format');
    }
    return trimmed;
  }
  throw new WebhookHttpError(400, 'Invalid rollback ref');
}

function classifyErrorStatus(err: unknown): number {
  const message = err instanceof Error ? err.message : String(err);
  if (/not found/i.test(message)) return 404;
  if (/already exists/i.test(message)) return 409;
  if (
    /invalid|required|must be|cannot|unsupported|out of range|cron|timezone|unknown/i.test(message)
  ) {
    return 400;
  }
  return 500;
}

function safeTokenEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

async function readRawBody(
  req: IncomingMessage,
  maxBytes = MAX_BODY_BYTES,
  timeoutMs = BODY_READ_TIMEOUT_MS,
): Promise<Buffer> {
  return await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const timer = setTimeout(() => {
      const err = new WebhookHttpError(408, 'Request body read timed out');
      fail(err);
      req.destroy();
    }, timeoutMs);
    timer.unref?.();

    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        fail(new WebhookHttpError(413, `Payload exceeds maximum size of ${maxBytes} bytes`));
        req.pause();
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks, total));
    };

    const onError = (err: Error) => {
      fail(err);
    };

    const onAborted = () => {
      fail(new WebhookHttpError(400, 'Request body stream aborted'));
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = (await readRawBody(req)).toString('utf8').trim();
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new WebhookHttpError(400, 'JSON request body must be a plain object');
  }
  return parsed as Record<string, unknown>;
}

function redactSecretRef(value: string): string {
  return value.startsWith('env:') ? value : '***';
}

function redactBotForApi(bot: BotConfig): BotConfig {
  return {
    ...bot,
    channels: bot.channels.map((ch) => {
      if (ch.type === 'feishu') {
        return { ...ch, appSecret: redactSecretRef(ch.appSecret) };
      }
      return { ...ch, botToken: redactSecretRef(ch.botToken) };
    }),
    hindsight: bot.hindsight.apiKey
      ? { ...bot.hindsight, apiKey: redactSecretRef(bot.hindsight.apiKey) }
      : bot.hindsight,
    webhooks: bot.webhooks.map((w) => ({
      ...w,
      secret: redactSecretRef(w.secret),
    })),
  };
}

export class ControlPlaneServer {
  private server: Server | null = null;
  private readonly sseClients = new Set<ServerResponse>();
  private sseHeartbeat: NodeJS.Timeout | null = null;
  private readonly logBuffer: ControlLogEntry[] = [];
  private readonly eventHistory: ControlEventEntry[] = [];
  private readonly writeLocks = new Map<string, Promise<void>>();
  private logSeq = 0;
  private eventSeq = 0;
  private boundPort = 0;
  private boundHost = '127.0.0.1';
  private boundAllowedHosts: string[] = [];
  private cachedUsage: { data: AgyUsageResult; fetchedAt: number } | null = null;
  private inFlightUsage: Promise<AgyUsageResult> | null = null;

  constructor(private readonly options: ControlServerOptions) {}

  private async withWriteLock<T>(key: string, fn: () => Promise<T> | T): Promise<T> {
    const prev = this.writeLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = prev.then(() => current);
    this.writeLocks.set(key, queued);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.writeLocks.get(key) === queued) {
        this.writeLocks.delete(key);
      }
    }
  }

  get port(): number {
    return this.boundPort;
  }

  get baseUrl(): string {
    const cfg = loadGlobalConfig(this.options.customHome);
    return `http://${cfg.controlPlane.host}:${this.boundPort || cfg.controlPlane.port}`;
  }

  appendLog(
    message: string,
    opts?: { level?: ControlLogLevel; source?: string },
  ): ControlLogEntry {
    const entry: ControlLogEntry = {
      id: ++this.logSeq,
      ts: Date.now(),
      level: opts?.level ?? inferLogLevel(message),
      source: opts?.source ?? inferLogSource(message),
      message,
    };
    this.logBuffer.push(entry);
    if (this.logBuffer.length > MAX_LOG_ENTRIES) {
      this.logBuffer.splice(0, this.logBuffer.length - MAX_LOG_ENTRIES);
    }
    this.broadcastSse('log', entry);
    return entry;
  }

  getLogs(opts?: { limit?: number; level?: string; q?: string }): ControlLogEntry[] {
    const limit = Math.min(MAX_LOG_ENTRIES, Math.max(1, opts?.limit ?? 150));
    const level = opts?.level?.trim().toLowerCase();
    const q = opts?.q?.trim().toLowerCase();
    let entries = this.logBuffer;
    if (level && level !== 'all') {
      entries = entries.filter((e) => e.level === level);
    }
    if (q) {
      entries = entries.filter(
        (e) =>
          e.message.toLowerCase().includes(q) || e.source.toLowerCase().includes(q),
      );
    }
    return entries.slice(-limit);
  }

  getRecentEvents(limit = 50): ControlEventEntry[] {
    const clamped = Math.min(MAX_EVENT_HISTORY, Math.max(1, limit));
    return this.eventHistory.slice(-clamped);
  }

  private pruneDeadSseClients(): void {
    for (const res of Array.from(this.sseClients)) {
      if (res.destroyed || res.writableEnded) {
        this.sseClients.delete(res);
      }
    }
  }

  private writeSsePayload(res: ServerResponse, payload: string): void {
    if (res.destroyed || res.writableEnded) {
      this.sseClients.delete(res);
      return;
    }
    if (res.writableLength > MAX_SSE_BACKPRESSURE_BYTES) {
      this.sseClients.delete(res);
      try {
        res.destroy();
      } catch {
        // ignore destroy failure
      }
      return;
    }
    try {
      res.write(payload);
    } catch {
      this.sseClients.delete(res);
      try {
        res.destroy();
      } catch {
        // ignore destroy failure
      }
    }
  }

  private broadcastSse(type: string, data: unknown): void {
    if (this.sseClients.size === 0) return;
    const payload = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of Array.from(this.sseClients)) {
      this.writeSsePayload(res, payload);
    }
  }

  emitEvent(event: { type: string; data: unknown }): void {
    const entry: ControlEventEntry = {
      id: ++this.eventSeq,
      ts: Date.now(),
      type: event.type,
      data: event.data,
    };
    this.eventHistory.push(entry);
    if (this.eventHistory.length > MAX_EVENT_HISTORY) {
      this.eventHistory.splice(0, this.eventHistory.length - MAX_EVENT_HISTORY);
    }
    this.broadcastSse(event.type, event.data);
  }

  async start(): Promise<void> {
    const cfg = loadGlobalConfig(this.options.customHome);
    if (!cfg.controlPlane.enabled || this.server) return;

    this.boundHost = cfg.controlPlane.host;
    this.boundAllowedHosts = cfg.controlPlane.allowedHosts ?? [];
    if (!isValidControlToken(cfg.controlPlane.token)) {
      this.appendLog(
        '[control-plane] error: controlPlane.token is missing, shorter than 16 chars, or an all-zero placeholder; protected routes will fail closed',
        { level: 'error', source: 'control-plane' },
      );
    }

    this.server = createServer((req, res) => {
      void this.handleRequest(req, res, cfg.controlPlane.token).catch((err) => {
        if (err instanceof WebhookHttpError) {
          if (err.statusCode === 413) {
            res.setHeader('connection', 'close');
            res.once('finish', () => {
              req.destroy();
            });
          }
          sendJson(res, err.statusCode, { error: err.message });
          return;
        }
        if (err instanceof SyntaxError) {
          sendJson(res, 400, { error: `Invalid JSON body: ${err.message}` });
          return;
        }
        if (err instanceof ZodError) {
          sendJson(res, 400, {
            error: err.issues.map((i) => `${i.path.join('.') || 'payload'}: ${i.message}`).join('; '),
          });
          return;
        }
        const statusCode = classifyErrorStatus(err);
        sendJson(res, statusCode, { error: err instanceof Error ? err.message : String(err) });
      });
    });
    // Disable Node's default 300s requestTimeout so long synchronous delegations are not aborted mid-flight
    this.server.requestTimeout = 0;

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(cfg.controlPlane.port, cfg.controlPlane.host, () => {
        const addr = this.server!.address();
        if (addr && typeof addr === 'object') {
          this.boundPort = addr.port;
        }
        resolve();
      });
    });

    this.sseHeartbeat = setInterval(() => {
      for (const res of Array.from(this.sseClients)) {
        this.writeSsePayload(res, ': ping\n\n');
      }
    }, SSE_HEARTBEAT_MS);
    this.sseHeartbeat.unref?.();
  }

  async stop(): Promise<void> {
    if (this.sseHeartbeat) {
      clearInterval(this.sseHeartbeat);
      this.sseHeartbeat = null;
    }
    for (const res of Array.from(this.sseClients)) {
      try {
        res.end();
      } catch {
        // ignore end error
      }
      if (!res.destroyed) {
        try {
          res.destroy();
        } catch {
          // ignore destroy error
        }
      }
    }
    this.sseClients.clear();
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    const closePromise = new Promise<void>((resolve) => srv.close(() => resolve()));
    srv.closeAllConnections?.();
    await closePromise;
  }

  private async getUsage(forceRefresh: boolean): Promise<AgyUsageResult> {
    const now = Date.now();
    if (!forceRefresh && this.cachedUsage && now - this.cachedUsage.fetchedAt < 60_000) {
      return this.cachedUsage.data;
    }
    if (!this.inFlightUsage) {
      const fetcher = this.options.fetchUsage ?? (() => fetchAgyUsage({ customHome: this.options.customHome }));
      this.inFlightUsage = fetcher()
        .then((data) => {
          this.cachedUsage = { data, fetchedAt: Date.now() };
          return data;
        })
        .finally(() => {
          this.inFlightUsage = null;
        });
    }
    return await this.inFlightUsage;
  }

  private async handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
    expectedToken: string,
  ): Promise<void> {
    // DNS Rebinding protection when bound to loopback interfaces
    if (isLoopbackBindHost(this.boundHost)) {
      const hostHeader = typeof req.headers.host === 'string' ? req.headers.host : undefined;
      const allowedHosts =
        this.boundAllowedHosts.length > 0 || (this.options.allowedHosts?.length ?? 0) > 0
          ? [...this.boundAllowedHosts, ...(this.options.allowedHosts ?? [])]
          : undefined;
      if (!isAllowedLoopbackHostHeader(hostHeader, allowedHosts)) {
        sendJson(res, 403, { error: 'Forbidden Host header' });
        return;
      }
    }

    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname;
    const method = (req.method ?? 'GET').toUpperCase();

    if (path === '/api/v1/health' && method === 'GET') {
      sendJson(res, 200, { ok: true, ts: Date.now() });
      return;
    }

    // Static lightweight Web Console HTML shell (contains no secrets; all API calls require Bearer token)
    if ((path === '/' || path === '/ui') && method === 'GET') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'x-frame-options': 'DENY',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'content-security-policy':
          "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:",
      });
      res.end(renderDashboardHtml());
      return;
    }

    // External webhook receiver: authenticated per-hook via Bearer / X-Webhook-Secret / GitHub HMAC-SHA256
    const webhookMatch = /^\/api\/v1\/hooks\/([a-z0-9_-]+)\/([a-z0-9_-]+)$/.exec(path);
    if (webhookMatch && method === 'POST') {
      if (!this.options.webhookService) {
        sendJson(res, 503, { error: 'Webhook service is not enabled' });
        return;
      }
      const rawBody = await readRawBody(req);
      const outcome = await this.options.webhookService.trigger(
        webhookMatch[1],
        webhookMatch[2],
        rawBody,
        req.headers,
      );
      sendJson(res, outcome.ok ? 200 : 500, outcome);
      return;
    }

    if (!isValidControlToken(expectedToken)) {
      sendJson(res, 503, { error: 'Control plane authentication is not properly configured' });
      return;
    }

    const authHeader = req.headers.authorization ?? '';
    const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!bearerToken || !safeTokenEquals(bearerToken, expectedToken)) {
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }

    const registry = new BotRegistry(this.options.customHome);
    const pool = new SharedPoolManager(this.options.customHome);
    const pm = new ProposalManager(this.options.customHome);

    if (path === '/api/v1/events' && method === 'GET') {
      this.pruneDeadSseClients();
      if (this.sseClients.size >= MAX_SSE_CLIENTS) {
        sendJson(res, 429, { error: 'Too many active SSE connections' });
        return;
      }
      req.setTimeout(0);
      res.setTimeout(0);
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache, no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      this.sseClients.add(res);
      const cleanup = () => {
        this.sseClients.delete(res);
      };
      req.on('close', cleanup);
      res.on('close', cleanup);
      res.on('error', cleanup);
      this.writeSsePayload(res, 'event: ready\ndata: {"ok":true}\n\n');
      return;
    }

    if (path === '/api/v1/events/recent' && method === 'GET') {
      const limit = Number(url.searchParams.get('limit') ?? 50) || 50;
      sendJson(res, 200, { events: this.getRecentEvents(limit) });
      return;
    }

    if (path === '/api/v1/logs' && method === 'GET') {
      const limit = Number(url.searchParams.get('limit') ?? 150) || 150;
      const level = url.searchParams.get('level') ?? undefined;
      const q = url.searchParams.get('q') ?? undefined;
      sendJson(res, 200, { logs: this.getLogs({ limit, level, q }) });
      return;
    }

    if (path === '/api/v1/usage' && method === 'GET') {
      const forceRefresh = url.searchParams.get('refresh') === '1';
      const usage = await this.getUsage(forceRefresh);
      sendJson(res, 200, { usage });
      return;
    }

    if (path === '/api/v1/status' && method === 'GET') {
      const botList = registry.listBots();
      let activeTasksCount = 0;
      const bots = botList.map((b) => {
        activeTasksCount += this.options.sessionStore
          .getStore(b.id)
          .listTaskRuns({ activeOnly: true, limit: 200 }).length;
        return {
          id: b.id,
          name: b.name,
          channels: this.options.channelManager.listByBot(b.id).map((c) => ({
            id: c.channelId,
            type: c.type,
            ...c.getStatus(),
          })),
        };
      });
      const watchdogStatus = this.options.watchdogService?.getStatus() ?? null;
      sendJson(res, 200, {
        bots,
        drainState: this.options.drainer?.getState() ?? 'running',
        activeTasksCount,
        pool: this.options.runtimePool?.getPoolStatus() ?? [],
        watchdog: watchdogStatus
          ? {
              enabled: watchdogStatus.enabled,
              running: watchdogStatus.running,
              activeFindingsCount: watchdogStatus.activeFindings.length,
              lastCheckAt: watchdogStatus.lastCheckAt,
            }
          : {
              enabled: false,
              running: false,
              activeFindingsCount: 0,
              lastCheckAt: null,
            },
      });
      return;
    }

    if (path === '/api/v1/watchdog' && method === 'GET') {
      sendJson(res, 200, {
        watchdog: this.options.watchdogService?.getStatus() ?? null,
        pool: this.options.runtimePool?.getPoolStatus() ?? [],
        drainState: this.options.drainer?.getState() ?? 'running',
        activeDrainTasks: this.options.drainer?.getActiveLabels() ?? [],
      });
      return;
    }

    if (path === '/api/v1/drain' && method === 'POST') {
      const body = await readJsonBody(req);
      let timeoutMs = 30_000;
      if (body.timeoutMs !== undefined) {
        const parsed = Number(body.timeoutMs);
        if (!Number.isFinite(parsed) || parsed < 0) {
          sendJson(res, 400, { error: 'Field "timeoutMs" must be a non-negative finite number' });
          return;
        }
        timeoutMs = Math.min(300_000, parsed);
      }
      const result = this.options.drainer
        ? await this.options.drainer.beginDrain(timeoutMs)
        : { drained: true, remaining: [], durationMs: 0 };
      const state = this.options.drainer?.getState() ?? 'running';
      sendJson(res, 200, { ok: true, ...result, state });
      if (body.shutdown === true && this.options.onDrainShutdown) {
        const shutdownFn = this.options.onDrainShutdown;
        const timer = setTimeout(() => {
          void Promise.resolve(shutdownFn()).catch((err) => {
            this.appendLog(
              `[drain] shutdown callback failed: ${err instanceof Error ? err.message : String(err)}`,
              { level: 'error', source: 'drain' },
            );
          });
        }, 50);
        timer.unref?.();
      }
      return;
    }

    if (path === '/api/v1/pool/skills' && method === 'GET') {
      sendJson(res, 200, { skills: pool.listSkills() });
      return;
    }

    if (path === '/api/v1/pool/mcp' && method === 'GET') {
      sendJson(res, 200, { servers: Object.keys(pool.listMcpServers()) });
      return;
    }

    if (path === '/api/v1/delegations/graph' && method === 'GET') {
      const allBots = registry.listBots();
      const bots = allBots.map((b) => ({
        id: b.id,
        name: b.name,
        description: b.description,
        delegation: b.delegation,
      }));
      const edges: Array<{ from: string; to: string }> = [];
      for (const b of allBots) {
        if (!b.delegation.enabled) continue;
        const seen = new Set<string>();
        for (const target of b.delegation.allowedTargets) {
          if (seen.has(target)) continue;
          seen.add(target);
          edges.push({ from: b.id, to: target });
        }
      }
      sendJson(res, 200, {
        bots,
        edges,
        active: this.options.delegationBridge?.listActiveDelegations() ?? [],
        pendingInteractions: this.options.listPendingInteractions?.() ?? [],
      });
      return;
    }

    const interactionRespondMatch = /^\/api\/v1\/interactions\/([^/]+)\/respond$/.exec(path);
    if (interactionRespondMatch && method === 'POST') {
      if (!this.options.onRespondInteraction) {
        sendJson(res, 503, { error: 'Interaction response handler is not configured' });
        return;
      }
      let interactionId = interactionRespondMatch[1];
      try {
        interactionId = decodeURIComponent(interactionId);
      } catch {
        sendJson(res, 400, { error: 'Invalid URL-encoded interactionId' });
        return;
      }
      const payload = RespondInteractionBodySchema.parse(await readJsonBody(req));
      const outcome = await this.options.onRespondInteraction(interactionId, payload);
      if (!outcome.ok) {
        const errMsg = outcome.error ?? 'Interaction not found';
        const status =
          !outcome.error || /not found|missing|unknown|expired/i.test(errMsg)
            ? 404
            : /already|resolved|conflict/i.test(errMsg)
              ? 409
              : 400;
        sendJson(res, status, { ok: false, error: errMsg });
        return;
      }
      this.emitEvent({
        type: 'interaction_responded',
        data: { interactionId, decision: payload.decision ?? null },
      });
      sendJson(res, 200, { ok: true });
      return;
    }

    if (path === '/api/v1/bots' && method === 'GET') {
      sendJson(res, 200, { bots: registry.listBots().map(redactBotForApi) });
      return;
    }

    if (path === '/api/v1/bots' && method === 'POST') {
      const body = await readJsonBody(req);
      const created = registry.createBot({
        id: String(body.id ?? ''),
        name: typeof body.name === 'string' ? body.name : undefined,
        description: typeof body.description === 'string' ? body.description : undefined,
      });
      sendJson(res, 201, { bot: redactBotForApi(created) });
      return;
    }

    const botMatch = /^\/api\/v1\/bots\/([a-z0-9_-]+)(?:\/(.*))?$/.exec(path);
    if (botMatch) {
      const botId = botMatch[1];
      const sub = botMatch[2] ?? '';

      if (!sub && method === 'GET') {
        sendJson(res, 200, { bot: redactBotForApi(registry.getBot(botId)) });
        return;
      }

      if (!sub && method === 'PATCH') {
        if (!registry.hasBot(botId)) {
          sendJson(res, 404, { error: `Bot "${botId}" not found` });
          return;
        }
        const body = await readJsonBody(req);
        const runtimePatch = isPlainObject(body.runtime) ? body.runtime : {};
        const evolutionPatch = isPlainObject(body.evolution) ? body.evolution : {};
        const hindsightPatch: Record<string, unknown> = isPlainObject(body.hindsight)
          ? { ...body.hindsight }
          : {};
        const delegationPatch = isPlainObject(body.delegation) ? body.delegation : {};
        let pendingHindsightSecret: { envKey: string; value: string } | null = null;
        if ('apiKey' in hindsightPatch) {
          if (hindsightPatch.apiKey === null) {
            hindsightPatch.apiKey = undefined;
          } else if (typeof hindsightPatch.apiKey === 'string') {
            const trimmed = hindsightPatch.apiKey.trim();
            if (!trimmed || trimmed === '***') {
              delete hindsightPatch.apiKey;
            } else if (!trimmed.startsWith('env:')) {
              const envKey = `AGY_BOT_HINDSIGHT_KEY_${botId.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
              pendingHindsightSecret = { envKey, value: trimmed };
              hindsightPatch.apiKey = `env:${envKey}`;
            } else {
              hindsightPatch.apiKey = trimmed;
            }
          }
        }
        const updated = await this.withWriteLock(`bot:${botId}`, () =>
          registry.updateBot(botId, (bot) => {
            const parsed = BotConfigSchema.parse({
              ...bot,
              ...(typeof body.name === 'string' ? { name: body.name } : {}),
              ...(typeof body.description === 'string' ? { description: body.description } : {}),
              runtime: mergeRuntimePatch(bot.runtime, runtimePatch),
              evolution: { ...bot.evolution, ...evolutionPatch },
              hindsight: { ...bot.hindsight, ...hindsightPatch },
              delegation: { ...bot.delegation, ...delegationPatch },
            });
            if (pendingHindsightSecret) {
              upsertHomeEnvSecret(
                pendingHindsightSecret.envKey,
                pendingHindsightSecret.value,
                this.options.customHome,
              );
            }
            return parsed;
          }),
        );
        sendJson(res, 200, { bot: redactBotForApi(updated) });
        return;
      }

      if (sub === 'delegate' && method === 'POST') {
        if (!this.options.delegationBridge) {
          sendJson(res, 503, { error: 'Delegation bridge is not available' });
          return;
        }
        if (!registry.hasBot(botId)) {
          sendJson(res, 404, { error: `Bot "${botId}" not found` });
          return;
        }
        const parsed = DelegationRunBodySchema.parse(await readJsonBody(req));
        try {
          const result = await this.options.delegationBridge.delegate({
            ...parsed,
            sourceBotId: botId,
            sourceChatKey: parsed.sourceChatKey ?? `control-plane:${botId}`,
          });
          sendJson(res, 200, { ok: true, result });
        } catch (err) {
          sendJson(res, mapDelegationErrorStatus(err), {
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      if (sub === 'tasks' && method === 'GET') {
        if (!registry.hasBot(botId)) {
          sendJson(res, 404, { error: `Bot "${botId}" not found` });
          return;
        }
        const rawStatus = (url.searchParams.get('status') ?? '').trim();
        let status: TaskStatus | TaskStatus[] | undefined;
        if (rawStatus) {
          const parts = rawStatus
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
          for (const s of parts) {
            if (!VALID_TASK_STATUSES.has(s as TaskStatus)) {
              sendJson(res, 400, { error: `Invalid task status filter: "${s}"` });
              return;
            }
          }
          status = parts.length === 1 ? (parts[0] as TaskStatus) : (parts as TaskStatus[]);
        }
        const rawKind = (url.searchParams.get('kind') ?? '').trim();
        let kind: TaskKind | undefined;
        if (rawKind) {
          if (!VALID_TASK_KINDS.has(rawKind as TaskKind)) {
            sendJson(res, 400, { error: `Invalid task kind filter: "${rawKind}"` });
            return;
          }
          kind = rawKind as TaskKind;
        }
        const rawActiveOnly = url.searchParams.get('activeOnly');
        const activeOnly =
          rawActiveOnly === 'true' ? true : rawActiveOnly === 'false' ? false : undefined;
        const limitParam = Number(url.searchParams.get('limit') ?? 50);
        const limit = Number.isFinite(limitParam)
          ? Math.min(500, Math.max(1, Math.trunc(limitParam)))
          : 50;
        const tasks = this.options.sessionStore
          .getStore(botId)
          .listTaskRuns({ status, kind, activeOnly, limit });
        sendJson(res, 200, { tasks });
        return;
      }

      const taskCancelMatch = /^tasks\/([^/]+)\/cancel$/.exec(sub);
      if (taskCancelMatch && method === 'POST') {
        if (!registry.hasBot(botId)) {
          sendJson(res, 404, { error: `Bot "${botId}" not found` });
          return;
        }
        let taskId = taskCancelMatch[1];
        try {
          taskId = decodeURIComponent(taskId);
        } catch {
          sendJson(res, 400, { error: 'Invalid URL-encoded taskId' });
          return;
        }
        let cancelled = Boolean(await this.options.onCancelTask?.(botId, taskId));
        const store = this.options.sessionStore.getStore(botId);
        let task = store.getTaskRun(taskId);
        if (!cancelled && task && ACTIVE_TASK_STATUSES.has(task.status)) {
          task = store.finishTaskRun(taskId, {
            status: 'cancelled',
            errorMessage: 'Cancelled via Control Plane',
          });
          cancelled = Boolean(task);
        }
        if (cancelled) {
          this.emitEvent({ type: 'task_cancelled', data: { botId, taskId } });
        }
        if (!cancelled && !task) {
          sendJson(res, 404, { ok: false, cancelled: false, task: null, error: 'Task not found' });
          return;
        }
        sendJson(res, 200, { ok: true, cancelled, task });
        return;
      }

      if (!sub && method === 'DELETE') {
        await this.withWriteLock(`bot:${botId}`, async () => {
          if (!registry.hasBot(botId)) {
            throw new WebhookHttpError(404, `Bot "${botId}" not found`);
          }
          const storeWithClose = this.options.sessionStore as SessionStore & {
            closeBot?: (id: string) => void;
          };
          storeWithClose.closeBot?.(botId);
          registry.deleteBot(botId);
          try {
            await this.options.onReloadChannels?.(botId);
          } catch (err) {
            this.appendLog(
              `[control-plane] warn: channel reload after deleting bot "${botId}" failed: ${err instanceof Error ? err.message : String(err)}`,
              { level: 'warn', source: 'control-plane' },
            );
          }
        });
        sendJson(res, 200, { deleted: true });
        return;
      }

      if (sub === 'channels' && method === 'POST') {
        const body = await readJsonBody(req);
        const channel = ChannelBindingSchema.parse(body);
        const { updated, reload } = await this.withWriteLock(`bot:${botId}`, async () => {
          const nextBot = registry.addChannel(botId, channel);
          const nextReload = this.options.onReloadChannels
            ? await this.options.onReloadChannels(botId)
            : undefined;
          return { updated: nextBot, reload: nextReload };
        });
        sendJson(res, 201, { bot: redactBotForApi(updated), reload });
        return;
      }

      if (sub === 'identity' && method === 'GET') {
        sendJson(res, 200, { identity: registry.readIdentityFiles(botId) });
        return;
      }

      if (sub === 'identity' && method === 'PUT') {
        const body = await readJsonBody(req);
        const patch: Partial<{ soul: string; user: string; memory: string }> = {};
        if (typeof body.soul === 'string') patch.soul = body.soul;
        if (typeof body.user === 'string') patch.user = body.user;
        if (typeof body.memory === 'string') patch.memory = body.memory;
        const result = await this.withWriteLock(`bot:${botId}`, () =>
          registry.writeIdentityFiles(
            botId,
            patch,
            '[console] Update identity markdown files via Web Console',
          ),
        );
        sendJson(res, 200, result);
        return;
      }

      if (sub === 'git-log' && method === 'GET') {
        const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit') ?? 15) || 15));
        const commits = new GitVersioner(botId, this.options.customHome).log(limit);
        sendJson(res, 200, { commits });
        return;
      }

      if (sub === 'rollback' && method === 'POST') {
        const body = await readJsonBody(req);
        const ref = parseRollbackRef(body.ref);
        const result = await this.withWriteLock(`bot:${botId}`, () => {
          const bot = registry.getBot(botId);
          const rollbackRes = new GitVersioner(botId, this.options.customHome).rollback(ref);
          new WorkspaceSync(this.options.customHome).syncBotWorkspace(registry.getBot(bot.id));
          return rollbackRes;
        });
        sendJson(res, 200, result);
        return;
      }

      if (sub === 'memory' && method === 'GET') {
        const identity = registry.readIdentityFiles(botId);
        const q = (url.searchParams.get('q') ?? '').trim();
        const store = this.options.sessionStore.getStore(botId);
        const notes = q ? store.searchMemoryNotes(q) : store.listMemoryNotes();
        const health = analyzeMemoryHealth(botId, store, { customHome: this.options.customHome });
        sendJson(res, 200, { identity, notes, health });
        return;
      }

      if (sub === 'memory/stats' && method === 'GET') {
        const store = this.options.sessionStore.getStore(botId);
        const health = analyzeMemoryHealth(botId, store, { customHome: this.options.customHome });
        sendJson(res, 200, { health });
        return;
      }

      if (sub === 'memory/notes' && method === 'POST') {
        const body = await readJsonBody(req);
        const scope = body.scope === 'user' ? 'user' : body.scope === 'memory' ? 'memory' : null;
        const key = typeof body.key === 'string' ? body.key.trim() : '';
        const content = typeof body.content === 'string' ? body.content.trim() : '';
        const category = typeof body.category === 'string' && body.category.trim() ? body.category.trim() : 'general';
        const salience =
          typeof body.salience === 'number' && Number.isFinite(body.salience)
            ? Math.max(0, Math.min(1, body.salience))
            : 0.7;
        if (!scope || !key || !content) {
          sendJson(res, 400, { error: 'Fields "scope" (memory|user), "key", and "content" are required' });
          return;
        }
        const payload = await this.withWriteLock(`bot:${botId}`, () => {
          registry.getBot(botId);
          const store = this.options.sessionStore.getStore(botId);
          const note = store.upsertMemoryNote({ scope, category, key, content, salience });
          syncBotMemoryMarkdown(botId, store, {
            customHome: this.options.customHome,
            commitGit: true,
            commitMessage: `[console] Upsert ${scope} note "${key}"`,
          });
          const health = analyzeMemoryHealth(botId, store, { customHome: this.options.customHome });
          const identity = registry.readIdentityFiles(botId);
          return { note, health, identity };
        });
        this.emitEvent({ type: 'memory_updated', data: { botId, action: 'upsert', scope, key } });
        sendJson(res, 200, payload);
        return;
      }

      const noteDelMatch = /^memory\/notes\/(memory|user)\/(.+)$/.exec(sub);
      if (noteDelMatch && method === 'DELETE') {
        const scope = noteDelMatch[1] as 'memory' | 'user';
        let keyOrId = noteDelMatch[2];
        try {
          keyOrId = decodeURIComponent(keyOrId);
        } catch {
          sendJson(res, 400, { error: 'Invalid URL-encoded note key' });
          return;
        }
        const payload = await this.withWriteLock(`bot:${botId}`, () => {
          registry.getBot(botId);
          const store = this.options.sessionStore.getStore(botId);
          const deleted = store.deleteMemoryNote(keyOrId, scope);
          if (!deleted) {
            throw new WebhookHttpError(
              404,
              `Memory note "${keyOrId}" not found in scope "${scope}"`,
            );
          }
          syncBotMemoryMarkdown(botId, store, {
            customHome: this.options.customHome,
            commitGit: true,
            commitMessage: `[console] Delete ${scope} note "${keyOrId}"`,
          });
          const health = analyzeMemoryHealth(botId, store, { customHome: this.options.customHome });
          const identity = registry.readIdentityFiles(botId);
          return { deleted: true, health, identity };
        });
        this.emitEvent({ type: 'memory_updated', data: { botId, action: 'delete', scope, key: keyOrId } });
        sendJson(res, 200, payload);
        return;
      }

      if (sub === 'memory/compact' && method === 'POST') {
        const body = await readJsonBody(req);
        const dryRun = Boolean(body.dryRun);
        const force = Boolean(body.force);
        const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined;
        const outcome = await this.options.evolutionEngine.compactMemory(botId, {
          dryRun,
          force,
          model,
        });
        sendJson(res, 200, outcome);
        return;
      }

      if (sub === 'proposals' && method === 'GET') {
        const proposals = this.options.sessionStore.getStore(botId).listProposals();
        sendJson(res, 200, { proposals });
        return;
      }

      const propAction = /^proposals\/([^/]+)\/(approve|reject)$/.exec(sub);
      if (propAction && method === 'POST') {
        const pid = propAction[1];
        const act = propAction[2];
        const updated = await this.withWriteLock(`bot:${botId}`, () => {
          const store = this.options.sessionStore.getStore(botId);
          return act === 'approve'
            ? pm.applyProposal(botId, pid, store)
            : pm.rejectProposal(botId, pid, store);
        });
        sendJson(res, 200, { proposal: updated });
        return;
      }

      if (sub === 'hooks' && method === 'GET') {
        const bot = redactBotForApi(registry.getBot(botId));
        sendJson(res, 200, { webhooks: bot.webhooks });
        return;
      }

      if (sub === 'hooks' && method === 'POST') {
        const body = await readJsonBody(req);
        const result = await this.withWriteLock(`bot:${botId}`, async () => {
          const currentBot = registry.getBot(botId);
          const rawId = String(body.id ?? '').trim();
          let secretInput = typeof body.secret === 'string' ? body.secret.trim() : '';
          let generatedSecret: string | undefined;
          if (!secretInput) {
            generatedSecret = randomBytes(24).toString('hex');
            secretInput = generatedSecret;
          }
          const needsEnvWrite = !secretInput.startsWith('env:');
          const envKey = `WEBHOOK_SECRET_${botId}_${rawId}`
            .toUpperCase()
            .replace(/[^A-Z0-9_]/g, '_');
          const prospectiveSecretRef = needsEnvWrite ? `env:${envKey}` : secretInput;

          // Validate full schema & duplicate conflict BEFORE touching .env
          const endpoint = WebhookEndpointSchema.parse({
            ...body,
            id: rawId,
            name: typeof body.name === 'string' && body.name.trim() ? body.name.trim() : rawId,
            secret: prospectiveSecretRef,
          });
          if (currentBot.webhooks.some((w) => w.id === endpoint.id)) {
            throw new WebhookHttpError(409, `Webhook "${endpoint.id}" already exists on bot "${botId}"`);
          }

          let finalSecretRef = endpoint.secret;
          if (needsEnvWrite) {
            finalSecretRef = await this.withWriteLock('env:home', () =>
              upsertHomeEnvSecret(envKey, secretInput, this.options.customHome),
            );
          }
          const finalEndpoint = { ...endpoint, secret: finalSecretRef };
          const updated = registry.addWebhook(botId, finalEndpoint);
          return {
            webhook: { ...finalEndpoint, secret: redactSecretRef(finalEndpoint.secret) },
            generatedSecret,
            bot: redactBotForApi(updated),
          };
        });
        sendJson(res, 201, result);
        return;
      }

      if (sub === 'hooks/runs' && method === 'GET') {
        const hookId = (url.searchParams.get('hookId') ?? '').trim() || undefined;
        const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') ?? 30) || 30));
        const runs = this.options.sessionStore.getStore(botId).listWebhookRuns(hookId, limit);
        sendJson(res, 200, { runs });
        return;
      }

      const hookItemMatch = /^hooks\/([a-z0-9_-]+)$/.exec(sub);
      if (hookItemMatch && method === 'PATCH') {
        const hookId = hookItemMatch[1];
        const body = await readJsonBody(req);
        const result = await this.withWriteLock(`bot:${botId}`, async () => {
          const currentBot = registry.getBot(botId);
          const idx = currentBot.webhooks.findIndex((w) => w.id === hookId);
          if (idx === -1) {
            throw new WebhookHttpError(404, `Webhook "${hookId}" not found on bot "${botId}"`);
          }
          const existing = currentBot.webhooks[idx];
          const rawSecret = typeof body.secret === 'string' ? body.secret.trim() : '';
          const needsEnvWrite = Boolean(rawSecret && !rawSecret.startsWith('env:'));
          const envKey = `WEBHOOK_SECRET_${botId}_${hookId}`
            .toUpperCase()
            .replace(/[^A-Z0-9_]/g, '_');
          const prospectiveSecretRef = rawSecret
            ? needsEnvWrite
              ? `env:${envKey}`
              : rawSecret
            : existing.secret;

          // Validate full schema BEFORE touching .env
          const parsed = WebhookEndpointSchema.parse({
            ...existing,
            ...body,
            id: existing.id,
            secret: prospectiveSecretRef,
          });

          let finalSecretRef = parsed.secret;
          if (needsEnvWrite) {
            finalSecretRef = await this.withWriteLock('env:home', () =>
              upsertHomeEnvSecret(envKey, rawSecret, this.options.customHome),
            );
          }
          const finalEndpoint = { ...parsed, secret: finalSecretRef };
          const updatedBot = registry.updateBot(botId, (bot) => {
            const targetIdx = bot.webhooks.findIndex((w) => w.id === hookId);
            if (targetIdx === -1) {
              throw new WebhookHttpError(404, `Webhook "${hookId}" not found on bot "${botId}"`);
            }
            const nextHooks = [...bot.webhooks];
            nextHooks[targetIdx] = finalEndpoint;
            return { ...bot, webhooks: nextHooks };
          });
          return {
            webhook: { ...finalEndpoint, secret: redactSecretRef(finalEndpoint.secret) },
            bot: redactBotForApi(updatedBot),
          };
        });
        sendJson(res, 200, result);
        return;
      }

      if (hookItemMatch && method === 'DELETE') {
        await this.withWriteLock(`bot:${botId}`, () => {
          registry.removeWebhook(botId, hookItemMatch[1]);
        });
        sendJson(res, 200, { deleted: true, hookId: hookItemMatch[1] });
        return;
      }

      if (sub === 'cron' && method === 'GET') {
        const jobs = this.options.scheduler
          ? this.options.scheduler.listJobs(botId)
          : this.options.sessionStore.getStore(botId).listCronJobs();
        sendJson(res, 200, { jobs });
        return;
      }

      if (sub === 'cron' && method === 'POST') {
        if (!this.options.scheduler) {
          sendJson(res, 503, { error: 'Scheduler is not enabled' });
          return;
        }
        const body = await readJsonBody(req);
        const execMode = parseCronExecutionMode(body.executionMode);
        if (!execMode.ok) {
          sendJson(res, 400, { error: execMode.error });
          return;
        }
        const created = this.options.scheduler.createJob(botId, {
          name: typeof body.name === 'string' ? body.name : undefined,
          schedule: String(body.schedule ?? ''),
          timezone: typeof body.timezone === 'string' ? body.timezone : 'auto',
          jobType: (typeof body.jobType === 'string' ? body.jobType : 'prompt') as CronJobType,
          ...(execMode.value !== undefined ? { executionMode: execMode.value } : {}),
          prompt: String(body.prompt ?? ''),
          model: typeof body.model === 'string' ? body.model : null,
          preflightCmd: typeof body.preflightCmd === 'string' ? body.preflightCmd : null,
          silentToken: typeof body.silentToken === 'string' ? body.silentToken : null,
          channelId: String(body.channelId ?? ''),
          chatId: String(body.chatId ?? ''),
          chatType: body.chatType === 'group' ? 'group' : 'p2p',
          threadId: typeof body.threadId === 'string' ? body.threadId : null,
          enabled: body.enabled !== false,
        });
        sendJson(res, 201, { job: created });
        return;
      }

      if (sub === 'skills/audit' && method === 'GET') {
        const store = this.options.sessionStore.getStore(botId);
        const report = auditBotSkills(botId, store, { customHome: this.options.customHome });
        sendJson(res, 200, { report });
        return;
      }

      const cronRunsMatch = /^cron\/([^/]+)\/runs$/.exec(sub);
      if (cronRunsMatch && method === 'GET') {
        const runs = this.options.sessionStore.getStore(botId).listCronRuns(cronRunsMatch[1], 20);
        sendJson(res, 200, { runs });
        return;
      }

      const cronRunMatch = /^cron\/([^/]+)\/run$/.exec(sub);
      if (cronRunMatch && method === 'POST') {
        if (!this.options.scheduler) {
          sendJson(res, 503, { error: 'Scheduler is not enabled' });
          return;
        }
        const outcome = await this.options.scheduler.runJobNow(botId, cronRunMatch[1]);
        sendJson(res, 200, outcome);
        return;
      }

      const cronJobMatch = /^cron\/([^/]+)$/.exec(sub);
      if (cronJobMatch && method === 'PATCH') {
        if (!this.options.scheduler) {
          sendJson(res, 503, { error: 'Scheduler is not enabled' });
          return;
        }
        const body = await readJsonBody(req);
        const patch: UpdateCronJobInput = {};
        if (typeof body.name === 'string') patch.name = body.name;
        if (typeof body.schedule === 'string') patch.schedule = body.schedule;
        if (typeof body.timezone === 'string') patch.timezone = body.timezone;
        if (typeof body.jobType === 'string') patch.jobType = body.jobType as CronJobType;
        if ('executionMode' in body && body.executionMode !== undefined) {
          const execMode = parseCronExecutionMode(body.executionMode);
          if (!execMode.ok) {
            sendJson(res, 400, { error: execMode.error });
            return;
          }
          patch.executionMode = execMode.value;
        }
        if (typeof body.prompt === 'string') patch.prompt = body.prompt;
        if (body.model === null || typeof body.model === 'string') patch.model = body.model;
        if (body.preflightCmd === null || typeof body.preflightCmd === 'string') {
          patch.preflightCmd = body.preflightCmd;
        }
        if (body.silentToken === null || typeof body.silentToken === 'string') {
          patch.silentToken = body.silentToken;
        }
        if (typeof body.channelId === 'string') patch.channelId = body.channelId;
        if (typeof body.chatId === 'string') patch.chatId = body.chatId;
        if (body.chatType === 'group' || body.chatType === 'p2p') patch.chatType = body.chatType;
        if (body.threadId === null || typeof body.threadId === 'string') {
          patch.threadId = body.threadId;
        }
        if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;

        if (Object.keys(patch).length === 0) {
          sendJson(res, 400, { error: 'No valid cron job fields provided to update' });
          return;
        }
        const job = this.options.scheduler.updateJob(botId, cronJobMatch[1], patch);
        sendJson(res, 200, { job });
        return;
      }

      if (cronJobMatch && method === 'DELETE') {
        if (!this.options.scheduler) {
          sendJson(res, 503, { error: 'Scheduler is not enabled' });
          return;
        }
        const deleted = this.options.scheduler.deleteJob(botId, cronJobMatch[1]);
        sendJson(res, 200, { deleted: true, job: deleted });
        return;
      }

      if (sub === 'quota-alert' && method === 'GET') {
        sendJson(res, 200, { quotaAlert: registry.getBot(botId).quotaAlert });
        return;
      }

      if (sub === 'quota-alert' && method === 'PATCH') {
        const body = await readJsonBody(req);
        const updated = await this.withWriteLock(`bot:${botId}`, () => {
          const current = registry.getBot(botId).quotaAlert;
          const parsed = QuotaAlertConfigSchema.parse({ ...current, ...body });
          return this.options.scheduler
            ? this.options.scheduler.updateQuotaAlertConfig(botId, parsed)
            : registry.updateBot(botId, (b) => ({ ...b, quotaAlert: parsed })).quotaAlert;
        });
        sendJson(res, 200, { quotaAlert: updated });
        return;
      }

      if (sub === 'quota-alert/check' && method === 'POST') {
        if (!this.options.scheduler) {
          sendJson(res, 503, { error: 'Scheduler is not enabled' });
          return;
        }
        const body = await readJsonBody(req);
        const outcome = await this.options.scheduler.checkQuotaAlertsForBot(botId, {
          force: body.force === true,
        });
        sendJson(res, 200, outcome);
        return;
      }
    }

    if (path === '/api/v1/reload' && method === 'POST') {
      const body = await readJsonBody(req);
      const botId = typeof body.botId === 'string' && body.botId.trim() ? body.botId.trim() : undefined;
      if (!this.options.onReloadChannels) {
        sendJson(res, 200, { started: [], stopped: [] });
        return;
      }
      const result = await this.options.onReloadChannels(botId);
      sendJson(res, 200, result);
      return;
    }

    if (path === '/api/v1/internal/delegations/targets' && method === 'GET') {
      if (!this.options.delegationBridge) {
        sendJson(res, 503, { error: 'Delegation bridge is not available' });
        return;
      }
      const rawBotId = (url.searchParams.get('botId') ?? '').trim();
      if (!rawBotId) {
        sendJson(res, 400, { error: 'Query parameter "botId" is required' });
        return;
      }
      const botId = validateInternalBotId(registry, res, rawBotId, 'botId');
      if (!botId) return;
      try {
        const targets = this.options.delegationBridge.listAllowedTargets(botId);
        sendJson(res, 200, { targets });
      } catch (err) {
        sendJson(res, mapDelegationErrorStatus(err), {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (path === '/api/v1/internal/delegations/run' && method === 'POST') {
      if (!this.options.delegationBridge) {
        sendJson(res, 503, { error: 'Delegation bridge is not available' });
        return;
      }
      const parsed = DelegationRunBodySchema.parse(await readJsonBody(req));
      if (!parsed.sourceBotId) {
        sendJson(res, 400, { error: 'Field "sourceBotId" is required' });
        return;
      }
      const sourceBotId = validateInternalBotId(registry, res, parsed.sourceBotId, 'sourceBotId');
      if (!sourceBotId) return;
      const targetBotId = validateInternalBotId(registry, res, parsed.targetBotId, 'targetBotId');
      if (!targetBotId) return;

      const reqPayload: DelegationRunRequest = {
        ...parsed,
        sourceBotId,
        targetBotId,
      };
      if (parsed.sourceChatKey && !parsed.sourceChatKey.startsWith('delegation:')) {
        const live = this.options.resolveActiveTurnContext?.(parsed.sourceChatKey) ?? null;
        if (live && (!live.botId || live.botId === sourceBotId)) {
          if ('parentTaskId' in live) reqPayload.parentTaskId = live.parentTaskId;
          if ('callChain' in live) reqPayload.callChain = live.callChain;
          if ('originChannelId' in live) reqPayload.originChannelId = live.originChannelId;
          if ('originChatId' in live) reqPayload.originChatId = live.originChatId;
          if ('originChatType' in live) reqPayload.originChatType = live.originChatType;
          if ('originUserId' in live) reqPayload.originUserId = live.originUserId;
        }
      }
      try {
        const result = await this.options.delegationBridge.delegate(reqPayload);
        sendJson(res, 200, { ok: true, result });
      } catch (err) {
        sendJson(res, mapDelegationErrorStatus(err), {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    const internalDelCancelMatch = /^\/api\/v1\/internal\/delegations\/tasks\/([^/]+)\/cancel$/.exec(path);
    if (internalDelCancelMatch && method === 'POST') {
      if (!this.options.delegationBridge) {
        sendJson(res, 503, { error: 'Delegation bridge is not available' });
        return;
      }
      let taskId = internalDelCancelMatch[1];
      try {
        taskId = decodeURIComponent(taskId);
      } catch {
        sendJson(res, 400, { error: 'Invalid URL-encoded taskId' });
        return;
      }
      const body = await readJsonBody(req);
      const rawBotId = typeof body.botId === 'string' ? body.botId.trim() : '';
      if (!rawBotId) {
        sendJson(res, 400, { error: 'Field "botId" is required' });
        return;
      }
      const botId = validateInternalBotId(registry, res, rawBotId, 'botId');
      if (!botId) return;
      try {
        const cancelled = await this.options.delegationBridge.cancelTask(botId, taskId);
        sendJson(res, 200, { ok: true, cancelled });
      } catch (err) {
        sendJson(res, mapDelegationErrorStatus(err), {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    const internalDelTaskMatch = /^\/api\/v1\/internal\/delegations\/tasks\/([^/]+)$/.exec(path);
    if (internalDelTaskMatch && method === 'GET') {
      if (!this.options.delegationBridge) {
        sendJson(res, 503, { error: 'Delegation bridge is not available' });
        return;
      }
      let taskId = internalDelTaskMatch[1];
      try {
        taskId = decodeURIComponent(taskId);
      } catch {
        sendJson(res, 400, { error: 'Invalid URL-encoded taskId' });
        return;
      }
      const rawBotId = (url.searchParams.get('botId') ?? '').trim();
      if (!rawBotId) {
        sendJson(res, 400, { error: 'Query parameter "botId" is required' });
        return;
      }
      const botId = validateInternalBotId(registry, res, rawBotId, 'botId');
      if (!botId) return;
      try {
        const task = this.options.delegationBridge.getTaskStatus(botId, taskId);
        sendJson(res, 200, { ok: true, task });
      } catch (err) {
        sendJson(res, mapDelegationErrorStatus(err), {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (path === '/api/v1/internal/notify-proposal' && method === 'POST') {
      const body = await readJsonBody(req);
      const botId = String(body.botId ?? '');
      const proposalId = String(body.proposalId ?? '');
      if (botId && proposalId) {
        await this.options.evolutionEngine.dispatchProposalCard(botId, proposalId);
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    if (path === '/api/v1/internal/register-artifact' && method === 'POST') {
      const body = await readJsonBody(req);
      this.emitEvent({ type: 'artifact_registered', data: body });
      sendJson(res, 200, { ok: true });
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  }
}
