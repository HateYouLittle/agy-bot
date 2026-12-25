import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import { ControlPlaneServer } from '../../src/api/control-server.js';
import { renderDashboardHtml } from '../../src/api/dashboard-html.js';
import { BotRegistry } from '../../src/bots/bot-registry.js';
import { getHomePaths } from '../../src/config/paths.js';
import { initHomeStorage, loadGlobalConfig, writeJsonAtomic } from '../../src/config/store.js';
import { EvolutionEngine } from '../../src/evolution/evolution-engine.js';
import { SchedulerService } from '../../src/scheduler/cron-service.js';
import { ChannelManager } from '../../src/semantic/channel-adapter.js';
import { SessionStore } from '../../src/semantic/session-store.js';

const tempDirs: string[] = [];

function createTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bot-console2-'));
  tempDirs.push(dir);
  const cfg = initHomeStorage(dir);
  cfg.controlPlane.port = 0;
  cfg.controlPlane.token = 'console2-secret-token-abcdef123456';
  writeJsonAtomic(getHomePaths(dir).configFile, cfg);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Web Console 2.0 & ControlPlaneServer APIs', () => {
  it('renders valid inline JS without syntax errors and uses header-authenticated SSE', () => {
    const html = renderDashboardHtml();
    expect(html).toContain('agy-bot Console 2.0');
    expect(html).toContain('Control Plane 2.0');
    expect(html).toContain('hmac-v2');
    expect(html).toContain('/api/v1/logs');
    expect(html).toContain('/memory/notes');
    expect(html).toContain('/memory/compact');
    // Must not use EventSource query-string token leak
    expect(html).not.toContain('EventSource(');
    expect(html).toContain("accept: 'text/event-stream'");

    const match = /<script>([\s\S]*?)<\/script>/.exec(html);
    expect(match).toBeTruthy();
    // Validate JS syntax strictly using Node VM Script compilation
    expect(() => new vm.Script(match![1], { filename: 'dashboard-inline.js' })).not.toThrow();
  });

  it('supports logs ring buffer, recent events, Bearer SSE, memory note CRUD, full cron edit, and webhook PATCH', async () => {
    const home = createTempHome();
    const cfg = loadGlobalConfig(home);
    const registry = new BotRegistry(home);
    registry.createBot({ id: 'studio', name: 'Studio Bot' });

    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const evolutionEngine = new EvolutionEngine({ customHome: home, sessionStore, channelManager });
    const scheduler = new SchedulerService({
      customHome: home,
      sessionStore,
      channelManager,
    });

    const server = new ControlPlaneServer({
      customHome: home,
      sessionStore,
      channelManager,
      evolutionEngine,
      scheduler,
    });
    await server.start();
    const base = `http://127.0.0.1:${server.port}`;
    const authHeaders = {
      authorization: `Bearer ${cfg.controlPlane.token}`,
      'content-type': 'application/json',
    };

    try {
      // 1. Security headers on Web Console HTML
      const uiResp = await fetch(`${base}/ui`);
      expect(uiResp.status).toBe(200);
      expect(uiResp.headers.get('x-frame-options')).toBe('DENY');
      expect(uiResp.headers.get('x-content-type-options')).toBe('nosniff');
      expect(uiResp.headers.get('referrer-policy')).toBe('no-referrer');
      expect(uiResp.headers.get('content-security-policy')).toContain("default-src 'self'");

      // 2. Malformed JSON returns 400 (not 500)
      const badJson = await fetch(`${base}/api/v1/bots`, {
        method: 'POST',
        headers: authHeaders,
        body: '{invalid-json',
      });
      expect(badJson.status).toBe(400);

      // 3. Logs ring buffer & filtering + recent events
      server.appendLog('[scheduler] tick ok');
      server.appendLog('[weixin] warn: timeout retrying');
      server.appendLog('[feishu] error: failed to send');
      server.emitEvent({ type: 'cron_job_created', data: { botId: 'studio', jobId: 'j1' } });

      const allLogs = (await (await fetch(`${base}/api/v1/logs`, { headers: authHeaders })).json()) as {
        logs: Array<{ level: string; source: string; message: string }>;
      };
      expect(allLogs.logs).toHaveLength(3);
      expect(allLogs.logs[0].level).toBe('info');
      expect(allLogs.logs[1].level).toBe('warn');
      expect(allLogs.logs[2].level).toBe('error');

      const errLogs = (await (
        await fetch(`${base}/api/v1/logs?level=error&q=feishu`, { headers: authHeaders })
      ).json()) as { logs: Array<{ message: string }> };
      expect(errLogs.logs).toHaveLength(1);
      expect(errLogs.logs[0].message).toContain('failed to send');

      const recentEvts = (await (
        await fetch(`${base}/api/v1/events/recent?limit=10`, { headers: authHeaders })
      ).json()) as { events: Array<{ type: string }> };
      expect(recentEvts.events.some((e) => e.type === 'cron_job_created')).toBe(true);

      // 4. Bearer-authenticated SSE stream receives live log events without ?token=
      const sseAbort = new AbortController();
      const sseResp = await fetch(`${base}/api/v1/events`, {
        headers: { authorization: `Bearer ${cfg.controlPlane.token}` },
        signal: sseAbort.signal,
      });
      expect(sseResp.status).toBe(200);
      const reader = sseResp.body!.getReader();
      const decoder = new TextDecoder();
      const first = decoder.decode((await reader.read()).value);
      expect(first).toContain('event: ready');

      server.appendLog('[live-test] hello sse');
      const second = decoder.decode((await reader.read()).value);
      expect(second).toContain('event: log');
      expect(second).toContain('hello sse');
      sseAbort.abort();

      // 5. Structured Memory Note CRUD + Markdown sync + scoped delete
      const upsertResp = await fetch(`${base}/api/v1/bots/studio/memory/notes`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          scope: 'memory',
          category: 'project',
          key: 'console_v2_release',
          content: 'Web Console 2.0 supports live logs and memory CRUD.',
          salience: 0.9,
        }),
      });
      expect(upsertResp.status).toBe(200);
      const upserted = (await upsertResp.json()) as {
        note: { key: string; scope: string; salience: number };
        health: { memoryCount: number };
        identity: { memory: string };
      };
      expect(upserted.note.key).toBe('console_v2_release');
      expect(upserted.health.memoryCount).toBe(1);
      expect(upserted.identity.memory).toContain('console_v2_release');

      // Also upsert same key in 'user' scope to verify scope isolation on delete
      await fetch(`${base}/api/v1/bots/studio/memory/notes`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          scope: 'user',
          category: 'preference',
          key: 'console_v2_release',
          content: 'User prefers dark mode.',
          salience: 0.85,
        }),
      });

      const delResp = await fetch(
        `${base}/api/v1/bots/studio/memory/notes/memory/${encodeURIComponent('console_v2_release')}`,
        { method: 'DELETE', headers: authHeaders },
      );
      expect(delResp.status).toBe(200);
      const delData = (await delResp.json()) as {
        deleted: boolean;
        health: { memoryCount: number; userCount: number };
      };
      expect(delData.deleted).toBe(true);
      expect(delData.health.memoryCount).toBe(0);
      expect(delData.health.userCount).toBe(1);

      // 6. Cron full PATCH editing
      const createCron = await fetch(`${base}/api/v1/bots/studio/cron`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          name: 'Morning Brief',
          schedule: '0 8 * * *',
          timezone: 'Asia/Shanghai',
          jobType: 'prompt',
          prompt: 'Check weather',
          channelId: 'feishu-1',
          chatId: 'oc_1',
        }),
      });
      expect(createCron.status).toBe(201);
      const createdJob = ((await createCron.json()) as { job: { id: string } }).job;

      const patchCron = await fetch(`${base}/api/v1/bots/studio/cron/${createdJob.id}`, {
        method: 'PATCH',
        headers: authHeaders,
        body: JSON.stringify({
          name: 'Evening Brief',
          schedule: '30 20 * * *',
          model: 'gemini-helium-medium',
          preflightCmd: 'echo ok',
          enabled: false,
        }),
      });
      expect(patchCron.status).toBe(200);
      const patchedJob = ((await patchCron.json()) as {
        job: { name: string; schedule: string; model: string | null; preflightCmd: string | null; enabled: boolean; nextRunAt: number | null };
      }).job;
      expect(patchedJob.name).toBe('Evening Brief');
      expect(patchedJob.schedule).toBe('30 20 * * *');
      expect(patchedJob.model).toBe('gemini-helium-medium');
      expect(patchedJob.preflightCmd).toBe('echo ok');
      expect(patchedJob.enabled).toBe(false);
      expect(patchedJob.nextRunAt).toBeNull();

      // 7. Webhook PATCH preserves secret while toggling enabled & updating fields
      const createHook = await fetch(`${base}/api/v1/bots/studio/hooks`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          id: 'ops-hook',
          name: 'Ops Hook',
          authMode: 'hmac-v2',
          action: 'text',
        }),
      });
      expect(createHook.status).toBe(201);
      const hookSecretRef = ((await createHook.json()) as { webhook: { secret: string } }).webhook.secret;

      const patchHook = await fetch(`${base}/api/v1/bots/studio/hooks/ops-hook`, {
        method: 'PATCH',
        headers: authHeaders,
        body: JSON.stringify({ enabled: false, name: 'Ops Hook Paused' }),
      });
      expect(patchHook.status).toBe(200);
      const patchedHook = ((await patchHook.json()) as {
        webhook: { enabled: boolean; name: string; secret: string };
      }).webhook;
      expect(patchedHook.enabled).toBe(false);
      expect(patchedHook.name).toBe('Ops Hook Paused');
      expect(patchedHook.secret).toBe(hookSecretRef);
    } finally {
      await server.stop();
      evolutionEngine.stop();
      sessionStore.closeAll();
    }
  });
});
