import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ControlPlaneServer } from '../../src/api/control-server.js';
import { BotRegistry } from '../../src/bots/bot-registry.js';
import { initHomeStorage, loadGlobalConfig, writeJsonAtomic } from '../../src/config/store.js';
import { getHomePaths } from '../../src/config/paths.js';
import { EvolutionEngine } from '../../src/evolution/evolution-engine.js';
import { WebhookService } from '../../src/hooks/webhook-service.js';
import { ChannelManager, type ChannelAdapter } from '../../src/semantic/channel-adapter.js';
import { SessionStore } from '../../src/semantic/session-store.js';

const tempDirs: string[] = [];

function createTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bot-hooks-ui-'));
  tempDirs.push(dir);
  const cfg = initHomeStorage(dir);
  cfg.controlPlane.port = 0;
  cfg.controlPlane.token = 'test-control-plane-token-123456';
  writeJsonAtomic(getHomePaths(dir).configFile, cfg);
  return dir;
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

function createMockAdapter(botId: string, channelId: string, sentCards: Array<{ title: string; md: string }>): ChannelAdapter {
  let seq = 100;
  return {
    channelId,
    botId,
    type: 'feishu',
    async start() {},
    async stop() {},
    getStatus: () => ({ connected: true, state: 'connected' }),
    async openStream() {
      throw new Error('not used');
    },
    async sendText() {
      return `msg_${++seq}`;
    },
    async sendApprovalCard() {
      throw new Error('not used');
    },
    async updateApprovalCard() {},
    async sendQuestionCard() {
      throw new Error('not used');
    },
    async updateQuestionCard() {},
    async sendEvolutionProposalCard() {
      throw new Error('not used');
    },
    async updateEvolutionProposalCard() {},
    async sendMenuCard() {},
    async sendStatusCard(_target, title, md) {
      sentCards.push({ title, md });
      return `card_${++seq}`;
    },
    async sendArtifact() {},
  };
}

describe('Webhooks & Web Console on ControlPlaneServer', () => {
  it('serves Web Console HTML, protects APIs, supports SSE ?token=, identity PUT + Git snapshot, and webhooks', async () => {
    const home = createTempHome();
    const cfg = loadGlobalConfig(home);
    const registry = new BotRegistry(home);
    registry.createBot({ id: 'alpha', name: 'Alpha Bot' });

    const sessionStore = new SessionStore(home);
    sessionStore.saveSession('alpha', {
      chatKey: 'feishu-alpha-1:p2p:oc_123',
      channelId: 'feishu-alpha-1',
      agySessionId: 'sess_1',
      title: 'Main',
      model: null,
      effort: null,
      mode: null,
    });

    const sentCards: Array<{ title: string; md: string }> = [];
    const channelManager = new ChannelManager();
    channelManager.register(createMockAdapter('alpha', 'feishu-alpha-1', sentCards));

    const evolutionEngine = new EvolutionEngine({
      customHome: home,
      sessionStore,
      channelManager,
    });

    let nextPromptReply = '告警摘要：磁盘使用率 92%';
    const webhookService = new WebhookService({
      customHome: home,
      sessionStore,
      channelManager,
      runPrompt: async () => nextPromptReply,
    });

    const server = new ControlPlaneServer({
      customHome: home,
      sessionStore,
      channelManager,
      evolutionEngine,
      webhookService,
      fetchUsage: async () => ({
        fetchedAt: Date.now(),
        rawText: 'ok',
        groups: [
          {
            group_name: 'Gemini Models',
            buckets: [{ label: 'weekly', remaining_fraction: 0.45, reset_time: '2026-12-20T10:19:00+08:00' }],
          },
        ],
      }),
    });

    await server.start();
    const base = `http://127.0.0.1:${server.port}`;
    const authHeaders = { authorization: `Bearer ${cfg.controlPlane.token}` };

    try {
      // 1. Web Console HTML serves without Bearer auth
      const htmlResp = await fetch(`${base}/`);
      expect(htmlResp.status).toBe(200);
      const html = await htmlResp.text();
      expect(html).toContain('agy-bot Console');

      // 2. Unauthorized API request rejected
      const unauth = await fetch(`${base}/api/v1/bots`);
      expect(unauth.status).toBe(401);

      // 3. Usage endpoint works
      const usageResp = await fetch(`${base}/api/v1/usage`, { headers: authHeaders });
      expect(usageResp.status).toBe(200);
      const usageData = (await usageResp.json()) as { usage: { groups: Array<{ group_name: string }> } };
      expect(usageData.usage.groups[0].group_name).toBe('Gemini Models');

      // 4. Identity PUT writes SOUL.md and records Git snapshot
      const idPut = await fetch(`${base}/api/v1/bots/alpha/identity`, {
        method: 'PUT',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ soul: '# SOUL — Updated Alpha' }),
      });
      expect(idPut.status).toBe(200);
      const idData = (await idPut.json()) as { identity: { soul: string }; commitSha: string | null };
      expect(idData.identity.soul).toContain('Updated Alpha');
      expect(idData.commitSha).toBeTruthy();

      const gitResp = await fetch(`${base}/api/v1/bots/alpha/git-log`, { headers: authHeaders });
      const gitData = (await gitResp.json()) as { commits: Array<{ message: string }> };
      expect(gitData.commits[0].message).toContain('Web Console');

      // 5. SSE rejects ?token= query parameter (H-11) and accepts Authorization: Bearer header
      const sseQueryResp = await fetch(
        `${base}/api/v1/events?token=${encodeURIComponent(cfg.controlPlane.token)}`,
      );
      expect(sseQueryResp.status).toBe(401);

      const sseAbort = new AbortController();
      const sseResp = await fetch(`${base}/api/v1/events`, {
        headers: authHeaders,
        signal: sseAbort.signal,
      });
      expect(sseResp.status).toBe(200);
      const reader = sseResp.body!.getReader();
      const firstChunk = await reader.read();
      expect(new TextDecoder().decode(firstChunk.value)).toContain('event: ready');
      sseAbort.abort();

      // 6. Create webhook via API (auto-generates secret stored in 0600 .env)
      const createHookResp = await fetch(`${base}/api/v1/bots/alpha/hooks`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({
          id: 'email-alert',
          name: 'Email Alert',
          authMode: 'either',
          action: 'prompt',
        }),
      });
      expect(createHookResp.status).toBe(201);
      const createdHook = (await createHookResp.json()) as {
        generatedSecret: string;
        webhook: { secret: string };
      };
      expect(createdHook.generatedSecret).toMatch(/^[0-9a-f]{48}$/);
      expect(createdHook.webhook.secret).toMatch(/^env:WEBHOOK_SECRET_/);

      // 7. Reject invalid webhook secret with 401
      const badHook = await fetch(`${base}/api/v1/hooks/alpha/email-alert`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-webhook-secret': 'wrong-secret' },
        body: JSON.stringify({ subject: 'bad' }),
      });
      expect(badHook.status).toBe(401);

      // 8. Accept valid GitHub HMAC-SHA256 signature and deliver card + broadcast_messages
      const payloadStr = JSON.stringify({
        event: 'alert.disk',
        from: 'nas@wdshare.men',
        subject: 'Disk full warning',
        body: '/vol1 usage reached 92%',
      });
      const sig = `sha256=${createHmac('sha256', createdHook.generatedSecret).update(payloadStr).digest('hex')}`;
      const goodHook = await fetch(`${base}/api/v1/hooks/alpha/email-alert`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-hub-signature-256': sig,
        },
        body: payloadStr,
      });
      expect(goodHook.status).toBe(200);
      const goodData = (await goodHook.json()) as { status: string; delivered: boolean; messageId: string };
      expect(goodData.status).toBe('ok');
      expect(goodData.delivered).toBe(true);
      expect(sentCards).toHaveLength(1);
      expect(sentCards[0].md).toContain('磁盘使用率 92%');

      const bc = sessionStore.getStore('alpha').getBroadcastMessage(goodData.messageId);
      expect(bc?.kind).toBe('webhook');
      expect(bc?.sourceId).toBe('email-alert');

      // 9. Suppress [NO_ALERT] output without sending card
      nextPromptReply = '[NO_ALERT]';
      const quietHook = await fetch(`${base}/api/v1/hooks/alpha/email-alert`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${createdHook.generatedSecret}`,
        },
        body: JSON.stringify({ subject: 'Weekly newsletter', body: 'promo' }),
      });
      expect(quietHook.status).toBe(200);
      const quietData = (await quietHook.json()) as { status: string; delivered: boolean };
      expect(quietData.status).toBe('suppressed');
      expect(quietData.delivered).toBe(false);
      expect(sentCards).toHaveLength(1);

      // 10. Verify hook runs history
      const runsResp = await fetch(`${base}/api/v1/bots/alpha/hooks/runs`, { headers: authHeaders });
      const runsData = (await runsResp.json()) as { runs: Array<{ status: string }> };
      expect(runsData.runs).toHaveLength(2);
      expect(runsData.runs[0].status).toBe('suppressed');
      expect(runsData.runs[1].status).toBe('ok');

      // 11. HMAC-V2 auth (life-assistant reminder envelope) + X-Request-ID deduplication + replay rejection
      const createHmacV2 = await fetch(`${base}/api/v1/bots/alpha/hooks`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({
          id: 'life-assistant',
          name: 'Life Assistant',
          authMode: 'hmac-v2',
          action: 'text',
          promptTemplate: '{{payload}}',
        }),
      });
      expect(createHmacV2.status).toBe(201);
      const hmacV2Hook = (await createHmacV2.json()) as { generatedSecret: string };

      const lifePayload = JSON.stringify({
        event_type: 'life_assistant.reminder',
        notification: {
          profileId: 'default',
          source: 'daily_brief',
          title: '每日早报',
          body: '今天多云 12°C，无调休，今日待办 2 项。',
          createdAt: '2026-12-25T07:00:00+08:00',
        },
      });
      const nowSec = String(Math.floor(Date.now() / 1000));
      const v2Sig = createHmac('sha256', hmacV2Hook.generatedSecret)
        .update(`${nowSec}.${lifePayload}`)
        .digest('hex');

      // Reject expired timestamp (> 5 min skew)
      const oldSec = String(Math.floor(Date.now() / 1000) - 600);
      const staleSig = createHmac('sha256', hmacV2Hook.generatedSecret)
        .update(`${oldSec}.${lifePayload}`)
        .digest('hex');
      const staleResp = await fetch(`${base}/api/v1/hooks/alpha/life-assistant`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-webhook-timestamp': oldSec,
          'x-webhook-signature-v2': staleSig,
          'x-request-id': 'req-stale-1',
        },
        body: lifePayload,
      });
      expect(staleResp.status).toBe(401);

      // Accept fresh HMAC-V2 signed reminder and extract clean title/body
      const v2Resp = await fetch(`${base}/api/v1/hooks/alpha/life-assistant`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-webhook-timestamp': nowSec,
          'x-webhook-signature-v2': v2Sig,
          'x-request-id': 'req-life-001',
        },
        body: lifePayload,
      });
      expect(v2Resp.status).toBe(200);
      const v2Data = (await v2Resp.json()) as { status: string; delivered: boolean };
      expect(v2Data.status).toBe('ok');
      expect(v2Data.delivered).toBe(true);
      expect(sentCards).toHaveLength(2);
      expect(sentCards[1].md).toContain('每日早报');
      expect(sentCards[1].md).toContain('今天多云 12°C');

      // Duplicate X-Request-ID is suppressed without double-delivering
      const dupResp = await fetch(`${base}/api/v1/hooks/alpha/life-assistant`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-webhook-timestamp': nowSec,
          'x-webhook-signature-v2': v2Sig,
          'x-request-id': 'req-life-001',
        },
        body: lifePayload,
      });
      expect(dupResp.status).toBe(200);
      const dupData = (await dupResp.json()) as { status: string; delivered: boolean };
      expect(dupData.status).toBe('suppressed');
      expect(dupData.delivered).toBe(false);
      expect(sentCards).toHaveLength(2);
    } finally {
      await server.stop();
      evolutionEngine.stop();
      sessionStore.closeAll();
    }
  });

  it('allows configured controlPlane.allowedHosts behind reverse proxy while blocking unknown Host headers', async () => {
    const home = createTempHome();
    const cfg = loadGlobalConfig(home);
    cfg.controlPlane.allowedHosts = ['hooks.example.com', 'PANEL.EXAMPLE.COM'];
    writeJsonAtomic(getHomePaths(home).configFile, cfg);

    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const evolutionEngine = new EvolutionEngine({
      customHome: home,
      sessionStore,
      channelManager,
      runReflectionPrompt: async () => '',
    });
    const server = new ControlPlaneServer({
      customHome: home,
      sessionStore,
      channelManager,
      evolutionEngine,
    });
    await server.start();

    const { request } = await import('node:http');
    const getWithHost = (hostHeader: string): Promise<{ status: number; body: string }> =>
      new Promise((resolve, reject) => {
        const req = request(
          {
            hostname: '127.0.0.1',
            port: server.port,
            path: '/api/v1/health',
            method: 'GET',
            headers: { Host: hostHeader },
          },
          (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
              body += chunk;
            });
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
          },
        );
        req.on('error', reject);
        req.end();
      });

    try {
      expect((await getWithHost('127.0.0.1')).status).toBe(200);
      expect((await getWithHost('hooks.example.com')).status).toBe(200);
      expect((await getWithHost('HOOKS.EXAMPLE.COM:443')).status).toBe(200);
      expect((await getWithHost('panel.example.com')).status).toBe(200);

      const denied = await getWithHost('evil.example.com');
      expect(denied.status).toBe(403);
      expect(denied.body).toContain('Forbidden Host header');
    } finally {
      await server.stop();
      evolutionEngine.stop();
      sessionStore.closeAll();
    }
  });

  it('suppresses webhook events from configured ignoreSenders with zero LLM execution', async () => {
    const home = createTempHome();
    const registry = new BotRegistry(home);
    registry.createBot({ id: 'alpha', name: 'Alpha Bot' });
    registry.addWebhook('alpha', {
      id: 'github',
      name: 'GitHub Hook',
      enabled: true,
      secret: 'gh_secret_123',
      authMode: 'either',
      action: 'prompt',
      executionMode: 'headless',
      promptTemplate: 'Event={{event}} Sender={{sender}} {{payload}}',
      maxPayloadChars: 8000,
      ignoreSenders: ['HateYouLittle', 'dependabot[bot]'],
    });

    const sessionStore = new SessionStore(home);
    sessionStore.saveSession('alpha', {
      chatKey: 'feishu-a:p2p:oc_chat1',
      channelId: 'feishu-a',
      agySessionId: 'sess_1',
    });

    const sentCards: Array<{ title: string; md: string }> = [];
    const channelManager = new ChannelManager();
    channelManager.register(createMockAdapter('alpha', 'feishu-a', sentCards));

    let promptCalls = 0;
    const webhookService = new WebhookService({
      customHome: home,
      sessionStore,
      channelManager,
      runPrompt: async ({ prompt }) => {
        promptCalls += 1;
        return `Processed: ${prompt}`;
      },
    });

    try {
      // 1. Self-authored GitHub event (case-insensitive) -> suppressed with 0 LLM calls and 0 task runs
      const selfBody = Buffer.from(
        JSON.stringify({
          action: 'created',
          repository: { full_name: 'HateYouLittle/hermes-feishu-card2' },
          sender: { login: 'hateyoulittle' },
          issue: { title: 'PR #29' },
        }),
      );
      const resSelf = await webhookService.trigger('alpha', 'github', selfBody, {
        authorization: 'Bearer gh_secret_123',
        'x-github-event': 'issue_comment',
      });
      expect(resSelf.ok).toBe(true);
      expect(resSelf.status).toBe('suppressed');
      expect(resSelf.delivered).toBe(false);
      expect(resSelf.summary).toContain('Ignored sender');
      expect(promptCalls).toBe(0);
      expect(sentCards).toHaveLength(0);
      expect(sessionStore.getStore('alpha').listTaskRuns()).toHaveLength(0);

      // 2. External contributor GitHub event -> runs prompt and delivers normally
      const otherBody = Buffer.from(
        JSON.stringify({
          action: 'synchronize',
          repository: { full_name: 'HateYouLittle/hermes-feishu-card2' },
          sender: { login: 'Clarence-G' },
          pull_request: { title: 'PR #29' },
        }),
      );
      const resOther = await webhookService.trigger('alpha', 'github', otherBody, {
        authorization: 'Bearer gh_secret_123',
        'x-github-event': 'pull_request',
      });
      expect(resOther.ok).toBe(true);
      expect(resOther.status).toBe('ok');
      expect(resOther.delivered).toBe(true);
      expect(promptCalls).toBe(1);
      expect(sentCards).toHaveLength(1);
      expect(sentCards[0].md).toContain('Sender=Clarence-G');
    } finally {
      sessionStore.closeAll();
    }
  });
});
