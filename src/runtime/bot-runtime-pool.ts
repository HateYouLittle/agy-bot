import { join } from 'node:path';
import { BotRegistry } from '../bots/bot-registry.js';
import { WorkspaceSync, type DelegationMcpContext } from '../bots/workspace-sync.js';
import { detectAgyBinary, getBotPaths } from '../config/paths.js';
import { loadGlobalConfig } from '../config/store.js';
import { AcpClient } from './acp-client.js';

export interface BotCrashLoopEvent {
  botId: string;
  crashesInWindow: number;
  threshold: number;
  windowMs: number;
  cooldownUntil: number;
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface BotCrashStats {
  botId: string;
  crashesInWindow: number;
  totalCrashes: number;
  threshold: number;
  windowMs: number;
  lastCrashAt: number | null;
  cooldownUntil: number | null;
  inCooldown: boolean;
}

export interface BotPoolStatusEntry {
  botId: string;
  running: boolean;
  activeTurns: number;
  lastActivityAt: number | null;
  idleMs: number | null;
  idleTimeoutMs: number | null;
  crashStats: BotCrashStats;
}

export interface BotRuntimePoolOptions {
  customHome?: string;
  controlUrl?: string | (() => string | undefined);
  controlToken?: string;
  idleSweepIntervalMs?: number;
  crashLoopThreshold?: number;
  crashLoopWindowMs?: number;
  crashCooldownMs?: number;
  onCrashLoop?: (event: BotCrashLoopEvent) => void;
  now?: () => number;
  clientFactory?: (botId: string) => Promise<{ client: AcpClient; idleTimeoutMs: number }>;
}

const DEFAULT_IDLE_SWEEP_INTERVAL_MS = 60_000;
const DEFAULT_CRASH_LOOP_THRESHOLD = 3;
const DEFAULT_CRASH_LOOP_WINDOW_MS = 300_000;
const DEFAULT_CRASH_COOLDOWN_MS = 60_000;

export class BotRuntimePool {
  private readonly clients = new Map<string, AcpClient>();
  private readonly starting = new Map<string, Promise<AcpClient>>();
  private readonly startingClients = new Map<string, AcpClient>();
  private readonly activeTurns = new Map<string, number>();
  private readonly lastActivityAt = new Map<string, number>();
  private readonly clientIdleTimeoutMs = new Map<string, number>();
  private readonly crashTimestamps = new Map<string, number[]>();
  private readonly totalCrashes = new Map<string, number>();
  private readonly cooldownUntil = new Map<string, number>();
  private readonly manualStops = new WeakSet<AcpClient>();
  private readonly stopPromises = new WeakMap<AcpClient, Promise<void>>();
  private readonly botStopGen = new Map<string, number>();
  private globalStopGen = 0;
  private reaperTimer: NodeJS.Timeout | null = null;
  private sweeping = false;

  private readonly now: () => number;
  private readonly crashLoopThreshold: number;
  private readonly crashLoopWindowMs: number;
  private readonly crashCooldownMs: number;

  constructor(private readonly options: BotRuntimePoolOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.crashLoopThreshold = Math.max(1, options.crashLoopThreshold ?? DEFAULT_CRASH_LOOP_THRESHOLD);
    this.crashLoopWindowMs = Math.max(1000, options.crashLoopWindowMs ?? DEFAULT_CRASH_LOOP_WINDOW_MS);
    this.crashCooldownMs = Math.max(0, options.crashCooldownMs ?? DEFAULT_CRASH_COOLDOWN_MS);
  }

  private stopClientOnce(client: AcpClient): Promise<void> {
    this.manualStops.add(client);
    const existing = this.stopPromises.get(client);
    if (existing) {
      return existing;
    }
    const p = client.stop();
    this.stopPromises.set(client, p);
    return p;
  }

  async getClient(botId: string): Promise<AcpClient> {
    const existing = this.clients.get(botId);
    if (existing && existing.isRunning) {
      this.touch(botId);
      return existing;
    }

    const inFlight = this.starting.get(botId);
    if (inFlight) {
      const client = await inFlight;
      this.touch(botId);
      return client;
    }

    const startBotGen = this.botStopGen.get(botId) ?? 0;
    const startGlobalGen = this.globalStopGen;
    const isStale = () =>
      startBotGen !== (this.botStopGen.get(botId) ?? 0) || startGlobalGen !== this.globalStopGen;

    const startup = (async (): Promise<AcpClient> => {
      let client: AcpClient;
      let idleTimeoutMs: number;

      if (this.options.clientFactory) {
        const created = await this.options.clientFactory(botId);
        client = created.client;
        idleTimeoutMs = created.idleTimeoutMs;
      } else {
        const globalConfig = loadGlobalConfig(this.options.customHome);
        const registry = new BotRegistry(this.options.customHome);
        const bot = registry.getBot(botId);
        const paths = getBotPaths(botId, this.options.customHome);
        new WorkspaceSync(this.options.customHome).syncBotWorkspace(bot);

        if (isStale()) {
          throw new Error(`Bot "${botId}" startup aborted by stop`);
        }

        client = new AcpClient({
          agyBinary: detectAgyBinary(globalConfig.agyBinary),
          cwd: paths.workspaceDir,
          geminiDir: bot.isolation.shieldHostGeminiConfig ? paths.geminiIsolatedDir : undefined,
          appDataDir: bot.isolation.shieldHostGeminiConfig
            ? undefined
            : join(paths.geminiIsolatedDir, 'antigravity-cli'),
          includeDefaultCustomizations: bot.isolation.includeDefaultCustomizations,
          sandbox: bot.runtime.sandbox,
          addDirs: bot.runtime.extraDirs,
        });
        idleTimeoutMs = bot.runtime.idleTimeoutMs;
      }

      if (isStale()) {
        await this.stopClientOnce(client).catch(() => undefined);
        throw new Error(`Bot "${botId}" startup aborted by stop`);
      }

      this.startingClients.set(botId, client);

      client.on('exit', (info?: { code?: number | null; signal?: NodeJS.Signals | null }) => {
        const isManual = this.manualStops.has(client);
        if (this.clients.get(botId) === client) {
          this.clients.delete(botId);
          this.clientIdleTimeoutMs.delete(botId);
        }
        if (!isManual) {
          this.recordUnexpectedExit(botId, info?.code ?? null, info?.signal ?? null);
        }
      });

      try {
        await client.start();
      } finally {
        if (this.startingClients.get(botId) === client) {
          this.startingClients.delete(botId);
        }
      }

      if (isStale()) {
        await this.stopClientOnce(client).catch(() => undefined);
        throw new Error(`Bot "${botId}" startup aborted by stop`);
      }
      this.clients.set(botId, client);
      this.clientIdleTimeoutMs.set(botId, idleTimeoutMs);
      this.touch(botId);
      return client;
    })();

    this.starting.set(botId, startup);
    try {
      return await startup;
    } finally {
      if (this.starting.get(botId) === startup) {
        this.starting.delete(botId);
      }
    }
  }

  getRunningClient(botId: string): AcpClient | undefined {
    const client = this.clients.get(botId);
    return client?.isRunning ? client : undefined;
  }

  touch(botId: string): void {
    this.lastActivityAt.set(botId, this.now());
  }

  acquireTurn(botId: string): () => void {
    const current = this.activeTurns.get(botId) ?? 0;
    this.activeTurns.set(botId, current + 1);
    this.touch(botId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = Math.max(0, (this.activeTurns.get(botId) ?? 1) - 1);
      if (next === 0) {
        this.activeTurns.delete(botId);
      } else {
        this.activeTurns.set(botId, next);
      }
      this.touch(botId);
    };
  }

  startIdleReaper(sweepIntervalMs?: number): void {
    if (this.reaperTimer) {
      this.stopIdleReaper();
    }
    const interval = Math.max(
      10,
      sweepIntervalMs ?? this.options.idleSweepIntervalMs ?? DEFAULT_IDLE_SWEEP_INTERVAL_MS,
    );
    this.reaperTimer = setInterval(() => {
      void this.reapIdleClients().catch(() => undefined);
    }, interval);
    this.reaperTimer.unref();
  }

  stopIdleReaper(): void {
    if (this.reaperTimer) {
      clearInterval(this.reaperTimer);
      this.reaperTimer = null;
    }
  }

  async reapIdleClients(nowMs?: number): Promise<string[]> {
    if (this.sweeping) return [];
    this.sweeping = true;
    const reaped: string[] = [];
    try {
      const entries = Array.from(this.clients.entries());
      for (const [botId, client] of entries) {
        if (this.clients.get(botId) !== client) continue;
        if (!client.isRunning) {
          this.clients.delete(botId);
          this.clientIdleTimeoutMs.delete(botId);
          continue;
        }
        const turns = this.activeTurns.get(botId) ?? 0;
        if (turns > 0) continue;

        const idleTimeoutMs = this.resolveIdleTimeoutMs(botId);
        if (!idleTimeoutMs || idleTimeoutMs <= 0) continue;

        const ts = nowMs ?? this.now();
        const last = this.lastActivityAt.get(botId) ?? ts;
        if (ts - last >= idleTimeoutMs) {
          if (this.clients.get(botId) !== client) continue;
          this.clients.delete(botId);
          this.clientIdleTimeoutMs.delete(botId);
          reaped.push(botId);
          try {
            await this.stopClientOnce(client);
          } catch {
            // Continue reaping other idle clients even if one stop() rejects
          }
        }
      }
    } finally {
      this.sweeping = false;
    }
    return reaped;
  }

  getCrashStats(botId: string): BotCrashStats {
    const ts = this.now();
    const recent = this.pruneCrashWindow(botId, ts);
    const cooldown = this.cooldownUntil.get(botId) ?? null;
    const inCooldown = cooldown !== null && ts < cooldown;
    return {
      botId,
      crashesInWindow: recent.length,
      totalCrashes: this.totalCrashes.get(botId) ?? 0,
      threshold: this.crashLoopThreshold,
      windowMs: this.crashLoopWindowMs,
      lastCrashAt: recent.length > 0 ? recent[recent.length - 1] : null,
      cooldownUntil: inCooldown ? cooldown : null,
      inCooldown,
    };
  }

  isInCrashCooldown(botId: string): boolean {
    const cooldown = this.cooldownUntil.get(botId);
    if (cooldown === undefined) return false;
    return this.now() < cooldown;
  }

  getPoolStatus(): BotPoolStatusEntry[] {
    const ts = this.now();
    const botIds = new Set<string>([
      ...this.clients.keys(),
      ...this.activeTurns.keys(),
      ...this.lastActivityAt.keys(),
      ...this.crashTimestamps.keys(),
      ...this.totalCrashes.keys(),
    ]);

    return Array.from(botIds)
      .sort()
      .map((botId) => {
        const client = this.clients.get(botId);
        const running = Boolean(client?.isRunning);
        const last = this.lastActivityAt.get(botId) ?? null;
        return {
          botId,
          running,
          activeTurns: this.activeTurns.get(botId) ?? 0,
          lastActivityAt: last,
          idleMs: last !== null ? Math.max(0, ts - last) : null,
          idleTimeoutMs: this.clientIdleTimeoutMs.get(botId) ?? null,
          crashStats: this.getCrashStats(botId),
        };
      });
  }

  async stopBot(botId: string): Promise<void> {
    this.botStopGen.set(botId, (this.botStopGen.get(botId) ?? 0) + 1);
    const inFlight = this.starting.get(botId);
    if (inFlight) {
      this.starting.delete(botId);
    }
    const startingClient = this.startingClients.get(botId);
    if (startingClient) {
      this.startingClients.delete(botId);
    }
    const client = this.clients.get(botId);
    if (client) {
      this.clients.delete(botId);
      this.clientIdleTimeoutMs.delete(botId);
    }
    const tasks: Array<Promise<unknown>> = [];
    if (client) tasks.push(this.stopClientOnce(client));
    if (startingClient && startingClient !== client) tasks.push(this.stopClientOnce(startingClient));
    if (inFlight) tasks.push(inFlight.catch(() => undefined));
    if (tasks.length > 0) {
      await Promise.all(tasks);
    }
  }

  async stopAll(): Promise<void> {
    this.stopIdleReaper();
    this.globalStopGen += 1;
    const inFlight = Array.from(this.starting.values());
    this.starting.clear();
    const startingList = Array.from(this.startingClients.values());
    this.startingClients.clear();
    const all = Array.from(this.clients.values());
    const uniqueClients = new Set<AcpClient>([...all, ...startingList]);
    this.clients.clear();
    this.clientIdleTimeoutMs.clear();
    await Promise.all([
      ...Array.from(uniqueClients).map((c) => this.stopClientOnce(c)),
      ...inFlight.map((p) => p.catch(() => undefined)),
    ]);
  }

  buildMcpServers(
    botId: string,
    activeTurnChatKey?: string,
    delegationContext?: DelegationMcpContext,
  ) {
    const bot = new BotRegistry(this.options.customHome).getBot(botId);
    const controlUrl =
      typeof this.options.controlUrl === 'function'
        ? this.options.controlUrl()
        : this.options.controlUrl;
    return new WorkspaceSync(this.options.customHome).buildAcpMcpServers(bot, {
      controlUrl,
      controlToken: this.options.controlToken,
      activeTurnChatKey,
      delegationContext,
    });
  }

  private resolveIdleTimeoutMs(botId: string): number | undefined {
    const cached = this.clientIdleTimeoutMs.get(botId);
    if (cached !== undefined) return cached;
    try {
      const bot = new BotRegistry(this.options.customHome).getBot(botId);
      return bot.runtime.idleTimeoutMs;
    } catch {
      return undefined;
    }
  }

  private pruneCrashWindow(botId: string, nowMs: number): number[] {
    const list = this.crashTimestamps.get(botId);
    if (!list || list.length === 0) return [];
    const cutoff = nowMs - this.crashLoopWindowMs;
    const recent = list.filter((t) => t > cutoff);
    if (recent.length === 0) {
      this.crashTimestamps.delete(botId);
    } else if (recent.length !== list.length) {
      this.crashTimestamps.set(botId, recent);
    }
    return recent;
  }

  private recordUnexpectedExit(
    botId: string,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    const ts = this.now();
    const wasInCooldown = this.isInCrashCooldown(botId);
    const recent = this.pruneCrashWindow(botId, ts);
    recent.push(ts);
    this.crashTimestamps.set(botId, recent);
    this.totalCrashes.set(botId, (this.totalCrashes.get(botId) ?? 0) + 1);

    if (recent.length >= this.crashLoopThreshold) {
      const until = ts + this.crashCooldownMs;
      this.cooldownUntil.set(botId, until);
      if (!wasInCooldown) {
        this.options.onCrashLoop?.({
          botId,
          crashesInWindow: recent.length,
          threshold: this.crashLoopThreshold,
          windowMs: this.crashLoopWindowMs,
          cooldownUntil: until,
          code,
          signal,
        });
      }
    }
  }
}
