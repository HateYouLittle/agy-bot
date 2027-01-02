import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ControlPlaneServer,
  type DelegationControlBridge,
  type PendingInteractionSummary,
  type RespondInteractionPayload,
} from '../../src/api/control-server.js';
import { DEFAULT_CONSOLE_TABS, renderDashboardHtml } from '../../src/api/dashboard-html.js';
import { BotRegistry } from '../../src/bots/bot-registry.js';
import { buildCli } from '../../src/cli/index.js';
import { getHomePaths } from '../../src/config/paths.js';
import { initHomeStorage, loadGlobalConfig, writeJsonAtomic } from '../../src/config/store.js';
import { EvolutionEngine } from '../../src/evolution/evolution-engine.js';
import { ChannelManager } from '../../src/semantic/channel-adapter.js';
import { SessionStore } from '../../src/semantic/session-store.js';

const tempDirs: string[] = [];

function createTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bot-v04-acc-'));
  tempDirs.push(dir);
  const cfg = initHomeStorage(dir);
  cfg.controlPlane.port = 0;
  cfg.controlPlane.token = 'v04-api-console-cli-token-123456';
  writeJsonAtomic(getHomePaths(dir).configFile, cfg);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Control Plane API v0.4 delegation & interactions', () => {
  it('enforces fail-closed Bearer auth on all new v0.4 endpoints', async () => {
    const home = createTempHome();
    new BotRegistry(home).createBot({ id: 'chief', name: 'Chief' });
    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const evolutionEngine = new EvolutionEngine({ customHome: home, sessionStore, channelManager });
    const server = new ControlPlaneServer({
      customHome: home,
      sessionStore,
      channelManager,
      evolutionEngine,
    });
    await server.start();
    const base = `http://127.0.0.1:${server.port}`;

    try {
      const checks: Array<[string, string]> = [
        ['GET', '/api/v1/internal/delegations/targets?botId=chief'],
        ['POST', '/api/v1/internal/delegations/run'],
        ['GET', '/api/v1/internal/delegations/tasks/del_1?botId=chief'],
        ['POST', '/api/v1/internal/delegations/tasks/del_1/cancel'],
        ['GET', '/api/v1/delegations/graph'],
        ['POST', '/api/v1/bots/chief/delegate'],
        ['POST', '/api/v1/interactions/int_1/respond'],
      ];
      for (const [method, path] of checks) {
        const noAuth = await fetch(`${base}${path}`, { method });
        expect(noAuth.status, `${method} ${path} without auth`).toBe(401);

        const badAuth = await fetch(`${base}${path}`, {
          method,
          headers: { authorization: 'Bearer wrong-token' },
        });
        expect(badAuth.status, `${method} ${path} with bad auth`).toBe(401);
      }
    } finally {
      await server.stop();
      evolutionEngine.stop();
      sessionStore.closeAll();
    }
  });

  it('returns 503 cleanly when delegation bridge or interaction handler is unconfigured', async () => {
    const home = createTempHome();
    const cfg = loadGlobalConfig(home);
    new BotRegistry(home).createBot({ id: 'chief', name: 'Chief' });
    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const evolutionEngine = new EvolutionEngine({ customHome: home, sessionStore, channelManager });
    const server = new ControlPlaneServer({
      customHome: home,
      sessionStore,
      channelManager,
      evolutionEngine,
    });
    await server.start();
    const base = `http://127.0.0.1:${server.port}`;
    const headers = {
      authorization: `Bearer ${cfg.controlPlane.token}`,
      'content-type': 'application/json',
    };

    try {
      expect(
        (await fetch(`${base}/api/v1/internal/delegations/targets?botId=chief`, { headers })).status,
      ).toBe(503);
      expect(
        (
          await fetch(`${base}/api/v1/internal/delegations/run`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ sourceBotId: 'chief', targetBotId: 'coder', task: 'hi' }),
          })
        ).status,
      ).toBe(503);
      expect(
        (await fetch(`${base}/api/v1/internal/delegations/tasks/t1?botId=chief`, { headers })).status,
      ).toBe(503);
      expect(
        (
          await fetch(`${base}/api/v1/internal/delegations/tasks/t1/cancel`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ botId: 'chief' }),
          })
        ).status,
      ).toBe(503);
      expect(
        (
          await fetch(`${base}/api/v1/bots/chief/delegate`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ targetBotId: 'coder', task: 'hi' }),
          })
        ).status,
      ).toBe(503);
      expect(
        (
          await fetch(`${base}/api/v1/interactions/int_1/respond`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ decision: 'allow' }),
          })
        ).status,
      ).toBe(503);

      // Graph route still works gracefully with empty active/pending lists
      const graphRes = await fetch(`${base}/api/v1/delegations/graph`, { headers });
      expect(graphRes.status).toBe(200);
      const graph = (await graphRes.json()) as {
        bots: Array<{ id: string }>;
        edges: unknown[];
        active: unknown[];
        pendingInteractions: unknown[];
      };
      expect(graph.bots.map((b) => b.id)).toEqual(['chief']);
      expect(graph.edges).toEqual([]);
      expect(graph.active).toEqual([]);
      expect(graph.pendingInteractions).toEqual([]);
    } finally {
      await server.stop();
      evolutionEngine.stop();
      sessionStore.closeAll();
    }
  });

  it('routes internal delegation bridge, management graph, /bots/:id/delegate, error status mapping, and interactions', async () => {
    const home = createTempHome();
    const cfg = loadGlobalConfig(home);
    const registry = new BotRegistry(home);
    registry.createBot({ id: 'chief', name: 'Chief Bot', description: 'Coordinator' });
    registry.createBot({ id: 'coder', name: 'Coder Bot', description: 'Implementation' });
    registry.createBot({ id: 'ops', name: 'Ops Bot', description: 'Operations' });
    registry.updateBot('chief', (b) => ({
      ...b,
      delegation: { ...b.delegation, enabled: true, allowedTargets: ['coder', 'ops'] },
    }));
    registry.updateBot('coder', (b) => ({
      ...b,
      delegation: { ...b.delegation, enabled: false, allowedTargets: ['ops'] },
    }));

    const pendingInteractions: PendingInteractionSummary[] = [
      {
        interactionId: 'int_99',
        kind: 'approval',
        botId: 'coder',
        delegatedByBotId: 'chief',
        taskId: 'del_42',
        title: 'Run shell command',
        summary: 'npm test',
        createdAt: 1_700_000_000_000,
      },
    ];

    const bridge: DelegationControlBridge = {
      listAllowedTargets: vi.fn((sourceBotId: string) =>
        sourceBotId === 'chief'
          ? [
              { id: 'coder', name: 'Coder Bot', description: 'Implementation', running: true, activeTurns: 1 },
              { id: 'ops', name: 'Ops Bot', description: 'Operations', running: false, activeTurns: 0 },
            ]
          : [],
      ),
      delegate: vi.fn(async (req) => {
        if (req.task === 'TRIGGER_FORBIDDEN') throw new Error('Target bot not allowed by allowlist');
        if (req.task === 'TRIGGER_DISABLED') throw new Error('Delegation is not enabled for bot');
        if (req.task === 'TRIGGER_CYCLE') throw new Error('Delegation cycle detected');
        if (req.task === 'TRIGGER_DRAINING') throw new Error('Gateway is draining');
        if (req.task === 'TRIGGER_INVALID') throw new Error('Invalid task payload');
        return {
          taskId: 'del_42',
          sessionId: req.sessionId ?? 'sess_coder_1',
          targetBotId: req.targetBotId,
          status: req.mode === 'async' ? 'running' : 'succeeded',
          summary: 'Delegation executed',
          response: req.mode === 'async' ? undefined : `Done: ${req.task}`,
          durationMs: 1250,
          actualModel: 'gemini-4-neon',
        };
      }),
      getTaskStatus: vi.fn((_botId: string, taskId: string) =>
        taskId === 'del_42' ? { taskId: 'del_42', status: 'succeeded' } : null,
      ),
      cancelTask: vi.fn(async (_botId: string, taskId: string) => taskId === 'del_42'),
      listActiveDelegations: vi.fn(() => [
        {
          taskId: 'del_42',
          sourceBotId: 'chief',
          targetBotId: 'coder',
          mode: 'async',
          startedAt: 1_700_000_000_000,
          callChain: ['chief', 'coder'],
        },
      ]),
    };

    const onRespondInteraction = vi.fn(
      async (interactionId: string, payload: RespondInteractionPayload) => {
        if (interactionId === 'missing') return { ok: false, error: 'Interaction not found' };
        if (interactionId === 'resolved') return { ok: false, error: 'Interaction already resolved' };
        expect(payload.decision).toBe('allow');
        return { ok: true };
      },
    );

    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const evolutionEngine = new EvolutionEngine({ customHome: home, sessionStore, channelManager });
    const server = new ControlPlaneServer({
      customHome: home,
      sessionStore,
      channelManager,
      evolutionEngine,
      delegationBridge: bridge,
      listPendingInteractions: () => pendingInteractions,
      onRespondInteraction,
    });
    await server.start();
    const base = `http://127.0.0.1:${server.port}`;
    const headers = {
      authorization: `Bearer ${cfg.controlPlane.token}`,
      'content-type': 'application/json',
    };

    try {
      // 1. Internal targets: missing botId -> 400, valid -> 200
      expect(
        (await fetch(`${base}/api/v1/internal/delegations/targets`, { headers })).status,
      ).toBe(400);
      const targetsRes = await fetch(`${base}/api/v1/internal/delegations/targets?botId=chief`, { headers });
      expect(targetsRes.status).toBe(200);
      const targetsData = (await targetsRes.json()) as { targets: Array<{ id: string }> };
      expect(targetsData.targets.map((t) => t.id)).toEqual(['coder', 'ops']);

      // 2. Internal run: missing fields -> 400, valid -> 200
      expect(
        (
          await fetch(`${base}/api/v1/internal/delegations/run`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ targetBotId: 'coder', task: 'hello' }),
          })
        ).status,
      ).toBe(400);

      const runRes = await fetch(`${base}/api/v1/internal/delegations/run`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          sourceBotId: 'chief',
          targetBotId: 'coder',
          task: 'run unit tests',
          mode: 'sync',
          callChain: ['chief'],
          parentTaskId: 'parent_1',
        }),
      });
      expect(runRes.status).toBe(200);
      const runData = (await runRes.json()) as { ok: boolean; result: { taskId: string; response: string } };
      expect(runData.ok).toBe(true);
      expect(runData.result.taskId).toBe('del_42');
      expect(runData.result.response).toBe('Done: run unit tests');

      // Error status mapping
      const errCases: Array<[string, number]> = [
        ['TRIGGER_FORBIDDEN', 403],
        ['TRIGGER_DISABLED', 403],
        ['TRIGGER_CYCLE', 409],
        ['TRIGGER_DRAINING', 503],
        ['TRIGGER_INVALID', 400],
      ];
      for (const [task, expectedStatus] of errCases) {
        const res = await fetch(`${base}/api/v1/internal/delegations/run`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ sourceBotId: 'chief', targetBotId: 'coder', task }),
        });
        expect(res.status, task).toBe(expectedStatus);
      }

      // 3. Task status & cancel
      expect(
        (await fetch(`${base}/api/v1/internal/delegations/tasks/del_42`, { headers })).status,
      ).toBe(400);
      const taskRes = await fetch(`${base}/api/v1/internal/delegations/tasks/del_42?botId=chief`, {
        headers,
      });
      expect(taskRes.status).toBe(200);
      expect(await taskRes.json()).toEqual({ ok: true, task: { taskId: 'del_42', status: 'succeeded' } });

      expect(
        (
          await fetch(`${base}/api/v1/internal/delegations/tasks/del_42/cancel`, {
            method: 'POST',
            headers,
            body: JSON.stringify({}),
          })
        ).status,
      ).toBe(400);
      const cancelRes = await fetch(`${base}/api/v1/internal/delegations/tasks/del_42/cancel`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ botId: 'chief' }),
      });
      expect(cancelRes.status).toBe(200);
      expect(await cancelRes.json()).toEqual({ ok: true, cancelled: true });

      // 4. Management graph (only enabled bots emit edges)
      const graphRes = await fetch(`${base}/api/v1/delegations/graph`, { headers });
      expect(graphRes.status).toBe(200);
      const graphData = (await graphRes.json()) as {
        bots: Array<{ id: string }>;
        edges: Array<{ from: string; to: string }>;
        active: Array<{ taskId: string }>;
        pendingInteractions: Array<{ interactionId: string }>;
      };
      expect(graphData.bots.map((b) => b.id)).toEqual(['chief', 'coder', 'ops']);
      expect(graphData.edges).toEqual([
        { from: 'chief', to: 'coder' },
        { from: 'chief', to: 'ops' },
      ]);
      expect(graphData.active).toHaveLength(1);
      expect(graphData.pendingInteractions).toHaveLength(1);

      // 5. POST /api/v1/bots/:id/delegate forces sourceBotId from URL param
      expect(
        (
          await fetch(`${base}/api/v1/bots/ghost/delegate`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ targetBotId: 'coder', task: 'hi' }),
          })
        ).status,
      ).toBe(404);

      const botDelRes = await fetch(`${base}/api/v1/bots/chief/delegate`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          sourceBotId: 'spoofed',
          targetBotId: 'ops',
          task: 'check disk',
          mode: 'async',
          continueLatest: true,
        }),
      });
      expect(botDelRes.status).toBe(200);
      const botDelData = (await botDelRes.json()) as { ok: boolean; result: { status: string } };
      expect(botDelData.ok).toBe(true);
      expect(botDelData.result.status).toBe('running');
      expect(bridge.delegate).toHaveBeenLastCalledWith(
        expect.objectContaining({
          sourceBotId: 'chief',
          targetBotId: 'ops',
          task: 'check disk',
          mode: 'async',
          continueLatest: true,
        }),
      );

      // 6. POST /api/v1/interactions/:interactionId/respond
      const badDec = await fetch(`${base}/api/v1/interactions/int_99/respond`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'maybe' }),
      });
      expect(badDec.status).toBe(400);

      const missingInt = await fetch(`${base}/api/v1/interactions/missing/respond`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'deny' }),
      });
      expect(missingInt.status).toBe(404);

      const resolvedInt = await fetch(`${base}/api/v1/interactions/resolved/respond`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'allow' }),
      });
      expect(resolvedInt.status).toBe(409);

      const okInt = await fetch(`${base}/api/v1/interactions/int_99/respond`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'allow' }),
      });
      expect(okInt.status).toBe(200);
      expect(await okInt.json()).toEqual({ ok: true });
      expect(onRespondInteraction).toHaveBeenLastCalledWith('int_99', { decision: 'allow' });
    } finally {
      await server.stop();
      evolutionEngine.stop();
      sessionStore.closeAll();
    }
  });
});

describe('Web Console v0.4 Delegation tab', () => {
  it('registers Delegation tab, renders all sections & controls, and compiles valid inline JS', () => {
    const html = renderDashboardHtml();
    expect(DEFAULT_CONSOLE_TABS.some((t) => t.id === 'delegation')).toBe(true);
    expect(html).toContain('data-tab="delegation"');
    expect(html).toContain('<section id="tab-delegation" class="hidden">');
    expect(html).toContain('id="delegation-active-badge"');

    // Topology & config form
    expect(html).toContain('id="del-graph-edges"');
    expect(html).toContain('id="del-enabled"');
    expect(html).toContain('id="del-targets-box"');
    expect(html).toContain('id="del-max-depth"');
    expect(html).toContain('id="del-max-out"');
    expect(html).toContain('id="del-max-in"');
    expect(html).toContain('id="del-sync-timeout"');
    expect(html).toContain('id="del-async-timeout"');
    expect(html).toContain('id="save-del-cfg-btn"');

    // Quick Delegate runner
    expect(html).toContain('id="qdel-target"');
    expect(html).toContain('id="qdel-mode"');
    expect(html).toContain('id="qdel-continue"');
    expect(html).toContain('id="qdel-task"');
    expect(html).toContain('id="qdel-run-btn"');
    expect(html).toContain('id="qdel-result"');

    // Active delegations & pending interactions
    expect(html).toContain('id="del-active-list"');
    expect(html).toContain('id="del-interactions-list"');
    expect(html).toContain('/api/v1/delegations/graph');
    expect(html).toContain('/interactions/');
    expect(html).toContain('/respond');

    // Zero EventSource regressions & syntactically valid JS
    expect(html).not.toContain('EventSource(');
    const match = /<script>([\s\S]*?)<\/script>/.exec(html);
    expect(match).toBeTruthy();
    expect(() => new Function(match![1])).not.toThrow();
    expect(() => new vm.Script(match![1], { filename: 'console-v04.js' })).not.toThrow();
  });
});

describe('CLI v0.4 delegation commands', () => {
  it('supports bot delegation show/set with validation and atomic persistence', async () => {
    const home = createTempHome();
    new BotRegistry(home).createBot({ id: 'chief', name: 'Chief' });
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args) => {
      logs.push(args.map(String).join(' '));
    });

    const runCli = async (...args: string[]) => {
      const program = buildCli();
      program.exitOverride();
      await program.parseAsync(['node', 'agy-bot', '--home', home, ...args]);
    };

    await runCli('bot', 'delegation', 'show', 'chief');
    const initial = JSON.parse(logs.join('\n')) as {
      enabled: boolean;
      allowedTargets: string[];
      maxDepth: number;
    };
    expect(initial.enabled).toBe(false);
    expect(initial.allowedTargets).toEqual([]);
    expect(initial.maxDepth).toBe(2);

    logs.length = 0;
    await runCli(
      'bot',
      'delegation',
      'set',
      'chief',
      '--enable',
      '--targets',
      'coder, ops, coder',
      '--max-depth',
      '3',
      '--max-out',
      '5',
      '--max-in',
      '4',
      '--sync-timeout',
      '180',
      '--async-timeout',
      '1200',
    );
    const updated = new BotRegistry(home).getBot('chief').delegation;
    expect(updated).toEqual({
      enabled: true,
      allowedTargets: ['coder', 'ops'],
      maxDepth: 3,
      maxConcurrentOutgoing: 5,
      maxConcurrentIncoming: 4,
      defaultSyncTimeoutSec: 180,
      defaultAsyncTimeoutSec: 1200,
    });

    logs.length = 0;
    await runCli('bot', 'delegation', 'set', 'chief', '--disable', '--clear-targets');
    const cleared = new BotRegistry(home).getBot('chief').delegation;
    expect(cleared.enabled).toBe(false);
    expect(cleared.allowedTargets).toEqual([]);

    await expect(
      runCli('bot', 'delegation', 'set', 'chief', '--enable', '--disable'),
    ).rejects.toThrow();
    await expect(
      runCli('bot', 'delegation', 'set', 'chief', '--targets', 'a', '--clear-targets'),
    ).rejects.toThrow();
    await expect(
      runCli('bot', 'delegation', 'set', 'chief', '--max-depth', '99'),
    ).rejects.toThrow();
  });

  it('calls Control Plane POST /api/v1/bots/:fromBot/delegate with Bearer auth for agy-bot delegate', async () => {
    const home = createTempHome();
    const cfg = loadGlobalConfig(home);
    const registry = new BotRegistry(home);
    registry.createBot({ id: 'chief', name: 'Chief' });
    registry.createBot({ id: 'coder', name: 'Coder' });

    const bridge: DelegationControlBridge = {
      listAllowedTargets: () => [],
      delegate: vi.fn(async (req) => ({
        taskId: 'del_cli_1',
        sessionId: req.sessionId ?? 'sess_1',
        targetBotId: req.targetBotId,
        status: req.mode === 'async' ? 'running' : 'succeeded',
        response: req.mode === 'async' ? undefined : `Completed: ${req.task}`,
        actualModel: 'gemini-4-neon',
        durationMs: 2100,
      })),
      getTaskStatus: () => null,
      cancelTask: async () => false,
      listActiveDelegations: () => [],
    };

    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const evolutionEngine = new EvolutionEngine({ customHome: home, sessionStore, channelManager });
    const server = new ControlPlaneServer({
      customHome: home,
      sessionStore,
      channelManager,
      evolutionEngine,
      delegationBridge: bridge,
    });
    await server.start();

    cfg.controlPlane.port = server.port;
    writeJsonAtomic(getHomePaths(home).configFile, cfg);

    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args) => {
      logs.push(args.map(String).join(' '));
    });

    const runCli = async (...args: string[]) => {
      const program = buildCli();
      program.exitOverride();
      await program.parseAsync(['node', 'agy-bot', '--home', home, ...args]);
    };

    try {
      await runCli('delegate', 'chief', 'coder', 'fix', 'failing', 'test', '--continue', '--timeout', '60');
      expect(logs.join('\n')).toContain('[succeeded]');
      expect(logs.join('\n')).toContain('del_cli_1');
      expect(logs.join('\n')).toContain('Completed: fix failing test');
      expect(bridge.delegate).toHaveBeenLastCalledWith(
        expect.objectContaining({
          sourceBotId: 'chief',
          targetBotId: 'coder',
          task: 'fix failing test',
          mode: 'sync',
          continueLatest: true,
          timeoutSec: 60,
        }),
      );

      logs.length = 0;
      await runCli('delegate', 'chief', 'coder', 'refactor', 'module', '--async', '--session', 'sess_prev');
      expect(logs.join('\n')).toContain('[running]');
      expect(logs.join('\n')).toContain('del_cli_1');
      expect(bridge.delegate).toHaveBeenLastCalledWith(
        expect.objectContaining({
          sourceBotId: 'chief',
          targetBotId: 'coder',
          task: 'refactor module',
          mode: 'async',
          sessionId: 'sess_prev',
        }),
      );
    } finally {
      await server.stop();
      evolutionEngine.stop();
      sessionStore.closeAll();
    }
  });
});
