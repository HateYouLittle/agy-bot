import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { BotRegistry } from '../bots/bot-registry.js';
import { SharedPoolManager } from '../bots/shared-pool.js';
import { auditBotSkills } from '../bots/skill-auditor.js';
import { ChannelBindingSchema, QuotaAlertConfigSchema } from '../config/schema.js';
import { loadGlobalConfig } from '../config/store.js';
import type { EvolutionEngine } from '../evolution/evolution-engine.js';
import { ProposalManager } from '../evolution/proposal-manager.js';
import type { CronJobType } from '../memory/sqlite-store.js';
import type { SchedulerService } from '../scheduler/cron-service.js';
import type { ChannelManager } from '../semantic/channel-adapter.js';
import type { SessionStore } from '../semantic/session-store.js';

export interface ControlServerOptions {
  customHome?: string;
  sessionStore: SessionStore;
  channelManager: ChannelManager;
  evolutionEngine: EvolutionEngine;
  scheduler?: SchedulerService;
  onReloadChannels?: (botId?: string) => Promise<{ started: string[]; stopped: string[] }>;
}

function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  res.writeHead(statusCode, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

export class ControlPlaneServer {
  private server: Server | null = null;
  private readonly sseClients = new Set<ServerResponse>();
  private boundPort = 0;

  constructor(private readonly options: ControlServerOptions) {}

  get port(): number {
    return this.boundPort;
  }

  get baseUrl(): string {
    const cfg = loadGlobalConfig(this.options.customHome);
    return `http://${cfg.controlPlane.host}:${this.boundPort || cfg.controlPlane.port}`;
  }

  emitEvent(event: { type: string; data: unknown }): void {
    const payload = `event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`;
    for (const res of this.sseClients) {
      res.write(payload);
    }
  }

  async start(): Promise<void> {
    const cfg = loadGlobalConfig(this.options.customHome);
    if (!cfg.controlPlane.enabled || this.server) return;

    this.server = createServer((req, res) => {
      void this.handleRequest(req, res, cfg.controlPlane.token).catch((err) => {
        sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      });
    });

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
  }

  async stop(): Promise<void> {
    for (const res of this.sseClients) {
      res.end();
    }
    this.sseClients.clear();
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  private async handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
    expectedToken: string,
  ): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname;
    const method = (req.method ?? 'GET').toUpperCase();

    if (path === '/api/v1/health' && method === 'GET') {
      sendJson(res, 200, { ok: true, ts: Date.now() });
      return;
    }

    const authHeader = req.headers.authorization ?? '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (token !== expectedToken) {
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }

    const registry = new BotRegistry(this.options.customHome);
    const pool = new SharedPoolManager(this.options.customHome);
    const pm = new ProposalManager(this.options.customHome);

    if (path === '/api/v1/events' && method === 'GET') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      res.write('event: ready\ndata: {"ok":true}\n\n');
      this.sseClients.add(res);
      req.on('close', () => this.sseClients.delete(res));
      return;
    }

    if (path === '/api/v1/status' && method === 'GET') {
      const bots = registry.listBots().map((b) => ({
        id: b.id,
        name: b.name,
        channels: this.options.channelManager.listByBot(b.id).map((c) => ({
          id: c.channelId,
          type: c.type,
          ...c.getStatus(),
        })),
      }));
      sendJson(res, 200, { bots });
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

    if (path === '/api/v1/bots' && method === 'GET') {
      sendJson(res, 200, { bots: registry.listBots() });
      return;
    }

    if (path === '/api/v1/bots' && method === 'POST') {
      const body = await readJsonBody(req);
      const created = registry.createBot({
        id: String(body.id ?? ''),
        name: typeof body.name === 'string' ? body.name : undefined,
        description: typeof body.description === 'string' ? body.description : undefined,
      });
      sendJson(res, 201, { bot: created });
      return;
    }

    const botMatch = /^\/api\/v1\/bots\/([a-z0-9_-]+)(?:\/(.*))?$/.exec(path);
    if (botMatch) {
      const botId = botMatch[1];
      const sub = botMatch[2] ?? '';

      if (!sub && method === 'GET') {
        sendJson(res, 200, { bot: registry.getBot(botId) });
        return;
      }

      if (!sub && method === 'PATCH') {
        const body = await readJsonBody(req);
        const runtimePatch = (body.runtime ?? {}) as Record<string, unknown>;
        const evolutionPatch = (body.evolution ?? {}) as Record<string, unknown>;
        const updated = registry.updateBot(botId, (bot) => ({
          ...bot,
          ...(typeof body.name === 'string' ? { name: body.name } : {}),
          ...(typeof body.description === 'string' ? { description: body.description } : {}),
          runtime: { ...bot.runtime, ...runtimePatch },
          evolution: { ...bot.evolution, ...evolutionPatch },
        }));
        sendJson(res, 200, { bot: updated });
        return;
      }

      if (!sub && method === 'DELETE') {
        registry.deleteBot(botId);
        sendJson(res, 200, { deleted: true });
        return;
      }

      if (sub === 'channels' && method === 'POST') {
        const body = await readJsonBody(req);
        const channel = ChannelBindingSchema.parse(body);
        const updated = registry.addChannel(botId, channel);
        const reload = this.options.onReloadChannels
          ? await this.options.onReloadChannels(botId)
          : undefined;
        sendJson(res, 201, { bot: updated, reload });
        return;
      }

      if (sub === 'memory' && method === 'GET') {
        const identity = registry.readIdentityFiles(botId);
        const notes = this.options.sessionStore.getStore(botId).listMemoryNotes();
        sendJson(res, 200, { identity, notes });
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
        const store = this.options.sessionStore.getStore(botId);
        const updated =
          act === 'approve'
            ? pm.applyProposal(botId, pid, store)
            : pm.rejectProposal(botId, pid, store);
        sendJson(res, 200, { proposal: updated });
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
        const created = this.options.scheduler.createJob(botId, {
          name: typeof body.name === 'string' ? body.name : undefined,
          schedule: String(body.schedule ?? ''),
          timezone: typeof body.timezone === 'string' ? body.timezone : 'auto',
          jobType: (typeof body.jobType === 'string' ? body.jobType : 'prompt') as CronJobType,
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
        if (typeof body.enabled !== 'boolean') {
          sendJson(res, 400, { error: 'Missing boolean field "enabled"' });
          return;
        }
        const job = this.options.scheduler.setJobEnabled(botId, cronJobMatch[1], body.enabled);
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
        const current = registry.getBot(botId).quotaAlert;
        const parsed = QuotaAlertConfigSchema.parse({ ...current, ...body });
        const updated = this.options.scheduler
          ? this.options.scheduler.updateQuotaAlertConfig(botId, parsed)
          : registry.updateBot(botId, (b) => ({ ...b, quotaAlert: parsed })).quotaAlert;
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
