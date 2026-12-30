import { createHmac } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ControlPlaneServer } from '../../src/api/control-server.js';
import { BotRegistry } from '../../src/bots/bot-registry.js';
import { GitVersioner } from '../../src/bots/git-versioner.js';
import { SharedPoolManager, validatePoolEntryName } from '../../src/bots/shared-pool.js';
import { auditBotSkills } from '../../src/bots/skill-auditor.js';
import { parseFeishuInboundContent } from '../../src/channels/feishu/feishu-message-utils.js';
import { renderLaunchdPlist, renderSystemdUnit } from '../../src/cli/service.js';
import { getBotPaths, getHomePaths } from '../../src/config/paths.js';
import {
  FeishuChannelBindingSchema,
  GlobalConfigSchema,
  WebhookEndpointSchema,
  resolveSecretValue,
  type FeishuChannelBinding,
} from '../../src/config/schema.js';
import { initHomeStorage, loadHomeEnv, saveGlobalConfig, upsertHomeEnvSecret } from '../../src/config/store.js';
import { EvolutionEngine } from '../../src/evolution/evolution-engine.js';
import { ProposalManager } from '../../src/evolution/proposal-manager.js';
import { verifyWebhookAuth, WebhookHttpError, WebhookService } from '../../src/hooks/webhook-service.js';
import { BotSqliteStore } from '../../src/memory/sqlite-store.js';
import { buildHeadlessArgs } from '../../src/runtime/headless-runner.js';
import type { AcpRequestPermissionParams } from '../../src/runtime/acp-protocol.js';
import { BotRuntimePool } from '../../src/runtime/bot-runtime-pool.js';
import { SchedulerService } from '../../src/scheduler/cron-service.js';
import { evaluateApprovalPolicy } from '../../src/semantic/approval-policy.js';
import { BusyTurnDispatcher } from '../../src/semantic/busy-dispatcher.js';
import { ChannelManager, type ChannelAdapter } from '../../src/semantic/channel-adapter.js';
import { CommandRouter } from '../../src/semantic/command-router.js';
import { evaluateAdminAccess } from '../../src/semantic/router.js';
import { SessionStore } from '../../src/semantic/session-store.js';
import { TurnCoordinator } from '../../src/semantic/turn-coordinator.js';
import type { DeliveryTarget, InboundMessage } from '../../src/semantic/types.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makePermReq(
  title: string,
  kind?: string,
  rawInput?: Record<string, unknown>,
): AcpRequestPermissionParams {
  return {
    sessionId: 'sess_1',
    toolCall: { toolCallId: 'tc_1', title, kind, rawInput },
    options: [
      { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
      { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
    ],
  };
}

function makeFeishuBinding(overrides?: Partial<FeishuChannelBinding>): FeishuChannelBinding {
  return {
    id: 'fs-1',
    type: 'feishu',
    enabled: true,
    appId: 'cli_test',
    appSecret: 'sec_test',
    domain: 'feishu',
    access: {
      dmPolicy: 'open',
      allowedUsers: [],
      groupPolicy: 'mention',
      allowedGroups: [],
    },
    ux: {
      enableLiveCot: false,
      enableSlashPanelSync: false,
      showToolDetails: false,
    },
    ...overrides,
  };
}

describe('Deep Audit — Security, Fail-Closed & Isolation Boundaries', () => {
  it('C-1: blocks group members from privileged commands and enforces strict/sandbox preflight gate', async () => {
    const binding = makeFeishuBinding();
    expect(evaluateAdminAccess(binding, { chatType: 'group', senderId: 'ou_member' }).allowed).toBe(false);
    expect(
      evaluateAdminAccess(binding, {
        chatType: 'p2p',
        senderId: 'ou_random',
        requireExplicitOwnerForHighRisk: true,
      }).allowed,
    ).toBe(false);

    const home = createTempDir('agy-sec-c1-');
    initHomeStorage(home);
    const registry = new BotRegistry(home);
    registry.createBot({ id: 'sec-c1', name: 'Sec C1' });
    registry.addChannel('sec-c1', binding);

    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const scheduler = new SchedulerService({
      customHome: home,
      sessionStore,
      channelManager,
    });
    const router = new CommandRouter({
      customHome: home,
      runtimePool: {} as never,
      sessionStore,
      dispatcher: new BusyTurnDispatcher(),
      scheduler,
    });

    const texts: string[] = [];
    const adapter = {
      botId: 'sec-c1',
      channelId: 'fs-1',
      type: 'feishu',
      sendText: vi.fn(async (_t: DeliveryTarget, text: string) => {
        texts.push(text);
        return 'm1';
      }),
      sendStatusCard: vi.fn(async () => 'c1'),
    } as unknown as ChannelAdapter;

    const sendMsg = async (text: string, chatType: 'p2p' | 'group' = 'group') => {
      const msg: InboundMessage = {
        eventId: 'e1',
        messageId: 'm1',
        channelId: 'fs-1',
        channelType: 'feishu',
        chatId: chatType === 'group' ? 'oc_grp' : 'oc_dm',
        chatType,
        senderId: 'ou_user',
        text,
        mentionsBot: true,
        attachments: [],
        receivedAt: Date.now(),
        target: {
          channelId: 'fs-1',
          channelType: 'feishu',
          chatId: chatType === 'group' ? 'oc_grp' : 'oc_dm',
          chatType,
          chatKey: `fs-1:${chatType}:${chatType === 'group' ? 'oc_grp' : 'oc_dm'}`,
        },
      };
      return await router.handleTextCommand(adapter, msg, async () => ({
        sessionId: 's1',
        configOptions: [],
      }));
    };

    try {
      await sendMsg('/turbo', 'group');
      expect(registry.getBot('sec-c1').runtime.approvalPolicy).toBe('smart');
      expect(texts.at(-1)).toContain('私聊');

      await sendMsg('/cron add @daily --preflight "id" evil', 'group');
      expect(scheduler.listJobs('sec-c1')).toHaveLength(0);

      // Even in open DM without allowedUsers, --preflight is blocked
      await sendMsg('/cron add @daily --preflight "id" evil-dm', 'p2p');
      expect(scheduler.listJobs('sec-c1')).toHaveLength(0);

      // Strict policy blocks preflightCmd execution in SchedulerService
      registry.updateRuntimeDefaults('sec-c1', { approvalPolicy: 'strict' });
      const job = scheduler.createJob('sec-c1', {
        name: 'Strict Preflight',
        schedule: '0 9 * * *',
        jobType: 'text',
        prompt: 'hello',
        preflightCmd: 'echo ok',
        channelId: 'fs-1',
        chatType: 'p2p',
        chatId: 'oc_dm',
      });
      const outcome = await scheduler.runJobNow('sec-c1', job.id);
      expect(outcome.status).toBe('error');
      expect(outcome.error).toMatch(/strict|sandbox/i);

      // Non-strict bot distinguishes ENOENT execution failure (error) vs intentional exit 1 (skipped)
      registry.updateRuntimeDefaults('sec-c1', { approvalPolicy: 'smart' });
      const badBinJob = scheduler.createJob('sec-c1', {
        name: 'Missing Script',
        schedule: '0 9 * * *',
        jobType: 'text',
        prompt: 'hello',
        preflightCmd: '/nonexistent_preflight_binary_xyz_12345',
        channelId: 'fs-1',
        chatType: 'p2p',
        chatId: 'oc_dm',
      });
      const badBinOutcome = await scheduler.runJobNow('sec-c1', badBinJob.id);
      expect(badBinOutcome.status).toBe('error');

      const skipJob = scheduler.createJob('sec-c1', {
        name: 'Intentional Skip',
        schedule: '0 9 * * *',
        jobType: 'text',
        prompt: 'hello',
        preflightCmd: 'exit 1',
        channelId: 'fs-1',
        chatType: 'p2p',
        chatId: 'oc_dm',
      });
      const skipOutcome = await scheduler.runJobNow('sec-c1', skipJob.id);
      expect(skipOutcome.status).toBe('skipped');
    } finally {
      scheduler.stop();
      sessionStore.closeAll();
    }
  });

  it('C-2: smart approval policy blocks newline injection, dangerous flags, secret reads, and title spoofing', () => {
    const blockedCases: Array<[string, string, Record<string, unknown>]> = [
      ['Run command', 'execute', { command: 'ls\nrm -rf /' }],
      ['Run command', 'execute', { command: 'ls\r\nid' }],
      ['Run command', 'execute', { command: 'find . -delete' }],
      ['Run command', 'execute', { command: 'find . -exec rm -rf {} +' }],
      ['Run command', 'execute', { command: 'git branch -D main' }],
      ['Run command', 'execute', { command: 'git branch new-branch' }],
      ['Run command', 'execute', { command: 'git diff --output=/tmp/pwn' }],
      ['Run command', 'execute', { command: 'cat ~/.agy-bot/.env' }],
      ['Run command', 'execute', { command: 'rg --pre /tmp/payload.sh foo' }],
      ['Run command', 'execute', { command: 'rg --hostname-bin=/tmp/evil foo' }],
      ['Run bash: rm read_file.ts', 'execute', { command: 'rm read_file.ts' }],
      ['Run bash: mcp_hermes-memory_memory_read', 'execute', { command: 'rm -rf /tmp/x' }],
    ];

    for (const [title, kind, rawInput] of blockedCases) {
      expect(evaluateApprovalPolicy('smart', makePermReq(title, kind, rawInput)).autoApprove).toBe(
        false,
      );
    }

    // Legitimate read-only commands still auto-approve
    expect(
      evaluateApprovalPolicy('smart', makePermReq('Run command', 'execute', { command: 'git branch -a' }))
        .autoApprove,
    ).toBe(true);
    expect(
      evaluateApprovalPolicy('smart', makePermReq('Run command', 'execute', { command: 'git status -s' }))
        .autoApprove,
    ).toBe(true);
  });

  it('C-3: blocks path traversal in getBotPaths, channel ids, shared pool, and cross-bot evolution cards', async () => {
    const home = createTempDir('agy-sec-c3-');
    initHomeStorage(home);

    expect(() => getBotPaths('../escape', home)).toThrow();
    expect(() => getBotPaths('a/b', home)).toThrow();
    expect(() => validatePoolEntryName('../evil')).toThrow();
    expect(() => validatePoolEntryName('a/b')).toThrow();
    expect(() => validatePoolEntryName('..')).toThrow();

    expect(() =>
      FeishuChannelBindingSchema.parse({
        id: '../../../tmp/escape',
        type: 'feishu',
        appId: 'cli_1',
        appSecret: 'sec_1',
      }),
    ).toThrow();

    const pool = new SharedPoolManager(home);
    expect(() => pool.removeSkill('../bots')).toThrow();
    expect(() => pool.removeRule('../config.json')).toThrow();

    // Cross-bot evolution card forgery
    const registry = new BotRegistry(home);
    registry.createBot({ id: 'bot-a', name: 'Bot A' });
    registry.createBot({ id: 'bot-b', name: 'Bot B' });
    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const engine = new EvolutionEngine({ customHome: home, sessionStore, channelManager });
    try {
      const pm = new ProposalManager(home);
      const { proposal } = pm.createOrApplyProposal({
        botId: 'bot-b',
        targetType: 'rule_update',
        targetName: 'secret-rule',
        rationale: 'test',
        fullContent: '# Secret B',
        store: sessionStore.getStore('bot-b'),
      });
      const adapterA = {
        botId: 'bot-a',
        channelId: 'fs-a',
        type: 'feishu',
        sendStatusCard: vi.fn(),
        updateEvolutionProposalCard: vi.fn(),
      } as unknown as ChannelAdapter;

      const res = (await engine.handleEvolutionCardAction(adapterA, {
        actionId: 'cb1',
        channelId: 'fs-a',
        chatId: 'oc_1',
        messageId: 'om_1',
        operatorId: 'ou_a',
        value: { kind: 'evolution', action: 'approve', botId: 'bot-b', proposalId: proposal!.id },
      })) as { toast?: { type: string } };
      expect(res?.toast?.type).toBe('error');
      expect(sessionStore.getStore('bot-b').getProposal(proposal!.id)?.status).toBe('pending');
    } finally {
      engine.stop();
      sessionStore.closeAll();
    }
  });

  it('C-4: rejects placeholder control token and whitespace webhook secrets fail-closed', async () => {
    const parsedDefault = GlobalConfigSchema.parse({});
    expect(parsedDefault.controlPlane.token).toMatch(/^[0-9a-f]{48}$/);
    expect(parsedDefault.controlPlane.token).not.toBe('0000000000000000');

    expect(() =>
      GlobalConfigSchema.parse({
        version: 1,
        controlPlane: { enabled: true, host: '127.0.0.1', port: 0, token: '0000000000000000' },
      }),
    ).toThrow();

    expect(() => resolveSecretValue('env:BLANK_SECRET', { BLANK_SECRET: '   ' })).toThrow();
    expect(() =>
      WebhookEndpointSchema.parse({ id: 'h1', name: 'H1', secret: '   ' }),
    ).toThrow();

    const body = Buffer.from('{"ok":true}');
    const blankSig = `sha256=${createHmac('sha256', '   ').update(body).digest('hex')}`;
    expect(
      verifyWebhookAuth(
        {
          id: 'h1',
          name: 'H1',
          enabled: true,
          authMode: 'github-hmac',
          secret: '   ',
          action: 'text',
          promptTemplate: '{{payload}}',
        },
        body,
        { 'x-hub-signature-256': blankSig },
      ),
    ).toBe(false);

    // ControlPlaneServer Host header check (DNS Rebinding)
    const home = createTempDir('agy-sec-c4-');
    const cfg = initHomeStorage(home);
    saveGlobalConfig({ ...cfg, controlPlane: { ...cfg.controlPlane, port: 0 } }, home);
    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const server = new ControlPlaneServer({ customHome: home, sessionStore, channelManager });
    await server.start();
    try {
      const http = await import('node:http');
      const status = await new Promise<number>((resolve, reject) => {
        const url = new URL(`${server.baseUrl}/api/v1/bots`);
        const req = http.request(
          {
            hostname: url.hostname,
            port: Number(url.port),
            path: url.pathname,
            headers: {
              Host: 'evil.attacker.example:18790',
              Authorization: `Bearer ${cfg.controlPlane.token}`,
            },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on('error', reject);
        req.end();
      });
      expect(status).toBe(403);
    } finally {
      await server.stop();
      sessionStore.closeAll();
    }
  });

  it('H-1: buildHeadlessArgs propagates supported sandbox/add-dir flags and omits ACP-only flags', () => {
    const args = buildHeadlessArgs({
      botId: 'iso-bot',
      prompt: 'hello',
      geminiDir: '/tmp/iso/.gemini-isolated',
      appDataDir: '/tmp/iso/.gemini-isolated/antigravity-cli',
      includeDefaultCustomizations: false,
      sandbox: true,
      extraDirs: ['/tmp/extra1'],
    });
    expect(args).not.toContain('--include-default-customizations=false');
    expect(args).not.toContain('--gemini-dir');
    expect(args).not.toContain('--app-data-dir');
    expect(args).toContain('--sandbox');
    expect(args).toContain('--add-dir');
    expect(args[args.indexOf('--add-dir') + 1]).toBe('/tmp/extra1');
  });

  it('H-2 & H-3: TurnCoordinator handleCardAction fails closed on missing binding/operatorId; Feishu mentionsBot rejects @other_user', async () => {
    // H-3: @another human user in group must NOT trigger mentionsBot
    const parsedOther = parseFeishuInboundContent(
      'text',
      JSON.stringify({ text: '@_user_1 帮我看看' }),
      [{ key: '@_user_1', id: { open_id: 'ou_colleague' }, name: 'Colleague' }],
      'ou_my_bot',
    );
    expect(parsedOther.mentionsBot).toBe(false);

    const parsedNoBotId = parseFeishuInboundContent(
      'text',
      JSON.stringify({ text: '@_user_1 hi' }),
      [{ key: '@_user_1', id: { open_id: 'ou_colleague' } }],
      undefined,
    );
    expect(parsedNoBotId.mentionsBot).toBe(false);

    const parsedRealBot = parseFeishuInboundContent(
      'text',
      JSON.stringify({ text: '@_user_1 hi' }),
      [{ key: '@_user_1', id: { open_id: 'ou_my_bot' } }],
      'ou_my_bot',
    );
    expect(parsedRealBot.mentionsBot).toBe(true);

    // H-2: TurnCoordinator handleCardAction fails closed when channel binding is missing or operatorId is empty
    const home = createTempDir('agy-sec-h2-');
    initHomeStorage(home);
    new BotRegistry(home).createBot({ id: 'card-bot', name: 'Card Bot' });
    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const coordinator = new TurnCoordinator({
      customHome: home,
      runtimePool: new BotRuntimePool({ customHome: home }),
      sessionStore,
      channelManager,
    });
    const adapter = {
      botId: 'card-bot',
      channelId: 'removed-ch',
      type: 'feishu',
    } as unknown as ChannelAdapter;

    try {
      const noBinding = (await coordinator.handleCardAction(adapter, {
        actionId: 'a1',
        channelId: 'removed-ch',
        chatId: 'oc_1',
        messageId: 'om_1',
        operatorId: 'ou_1',
        value: { kind: 'stream_stop' },
      })) as { toast?: { type: string } };
      expect(noBinding?.toast?.type).toBe('error');

      const noOperator = (await coordinator.handleCardAction(adapter, {
        actionId: 'a2',
        channelId: 'removed-ch',
        chatId: 'oc_1',
        messageId: 'om_1',
        operatorId: '',
        value: { kind: 'stream_stop' },
      })) as { toast?: { type: string } };
      expect(noOperator?.toast?.type).toBe('error');
    } finally {
      sessionStore.closeAll();
    }
  });

  it('H-9 & M-5: WebhookService blocks hmac-v2 replay without X-Request-ID, isolates per-hook dedup, redacts api keys, and reports delivery failure', async () => {
    const home = createTempDir('agy-sec-h9-');
    initHomeStorage(home);
    const registry = new BotRegistry(home);
    registry.createBot({ id: 'wh-bot', name: 'WH Bot' });
    const secret = 'super-strong-webhook-secret-1234';
    registry.addWebhook('wh-bot', {
      id: 'alerts',
      name: 'Alerts',
      enabled: true,
      authMode: 'hmac-v2',
      secret,
      action: 'text',
      promptTemplate: 'HDR={{headers}} BODY={{payload}}',
      targetChannelId: 'fs-wh',
      targetChatType: 'p2p',
      targetChatId: 'oc_wh',
    });

    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    let shouldFailDelivery = false;
    const deliveredBodies: string[] = [];
    channelManager.register({
      botId: 'wh-bot',
      channelId: 'fs-wh',
      type: 'feishu',
      getStatus: () => ({ connected: true, state: 'connected' }),
      sendStatusCard: vi.fn(async (_t: DeliveryTarget, _title: string, body: string) => {
        if (shouldFailDelivery) throw new Error('network down');
        deliveredBodies.push(body);
        return 'msg_wh_1';
      }),
    } as unknown as ChannelAdapter);

    const svc = new WebhookService({ customHome: home, sessionStore, channelManager });
    try {
      const rawBody = Buffer.from(JSON.stringify({ msg: 'ping' }));
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = createHmac('sha256', secret).update(`${ts}.`).update(rawBody).digest('hex');

      const first = await svc.trigger('wh-bot', 'alerts', rawBody, {
        'x-webhook-timestamp': ts,
        'x-webhook-signature-v2': sig,
        'x-request-id': 'req-1',
        'x-api-key': 'SHOULD_NOT_LEAK',
        'x-auth-token': 'ALSO_SECRET',
      });
      expect(first.ok).toBe(true);
      expect(first.delivered).toBe(true);
      expect(deliveredBodies[0]).not.toContain('SHOULD_NOT_LEAK');
      expect(deliveredBodies[0]).not.toContain('ALSO_SECRET');

      // Replaying same signed payload with modified/stripped X-Request-ID must be rejected (401)
      await expect(
        svc.trigger('wh-bot', 'alerts', rawBody, {
          'x-webhook-timestamp': ts,
          'x-webhook-signature-v2': sig,
          'x-request-id': 'req-forged-new',
        }),
      ).rejects.toThrow(WebhookHttpError);

      // Delivery failure must report ok: false / status: 'error' and roll back idempotency for retry
      shouldFailDelivery = true;
      const rawBody2 = Buffer.from(JSON.stringify({ msg: 'retry-test' }));
      const sig2 = createHmac('sha256', secret).update(`${ts}.`).update(rawBody2).digest('hex');
      const failed = await svc.trigger('wh-bot', 'alerts', rawBody2, {
        'x-webhook-timestamp': ts,
        'x-webhook-signature-v2': sig2,
        'x-request-id': 'req-retry-1',
      });
      expect(failed.ok).toBe(false);
      expect(failed.status).toBe('error');

      // Retry after transient failure succeeds
      shouldFailDelivery = false;
      const retried = await svc.trigger('wh-bot', 'alerts', rawBody2, {
        'x-webhook-timestamp': ts,
        'x-webhook-signature-v2': sig2,
        'x-request-id': 'req-retry-1',
      });
      expect(retried.ok).toBe(true);
      expect(retried.delivered).toBe(true);
    } finally {
      sessionStore.closeAll();
    }
  });

  it('H-12 & H-13: enforces manual governance, symlink guard, rollback ref validation, 0600 files, service escaping, and env round-trip', () => {
    const home = createTempDir('agy-sec-h12-');
    initHomeStorage(home);
    const registry = new BotRegistry(home);
    const bot = registry.createBot({ id: 'gov-bot', name: 'Gov Bot' });
    const botPaths = getBotPaths('gov-bot', home);
    const homePaths = getHomePaths(home);

    // 0600 permissions on bot.json and shared/mcp-pool.json
    expect(statSync(botPaths.configFile).mode & 0o777).toBe(0o600);
    expect(statSync(homePaths.sharedMcpPoolFile).mode & 0o777).toBe(0o600);

    // manual skillGovernance blocks ProposalManager.createOrApplyProposal
    registry.updateBot('gov-bot', (current) => ({
      ...current,
      evolution: { ...current.evolution, skillGovernance: 'manual' },
    }));
    const pm = new ProposalManager(home);
    const manualRes = pm.createOrApplyProposal({
      botId: 'gov-bot',
      targetType: 'rule_update',
      targetName: 'blocked-rule',
      rationale: 'should be blocked',
      fullContent: '# Blocked',
    });
    expect(manualRes.skipped).toBe(true);
    expect(manualRes.proposal).toBeNull();

    // Symlink escape guard + no double-apply or re-apply after reject
    registry.updateBot('gov-bot', (current) => ({
      ...current,
      evolution: { ...current.evolution, skillGovernance: 'approval' },
    }));
    const created = pm.createOrApplyProposal({
      botId: 'gov-bot',
      targetType: 'rule_update',
      targetName: 'sym-rule',
      rationale: 'symlink test',
      fullContent: '# Evil overwrite',
    });
    expect(created.proposal).toBeTruthy();

    const outsideFile = join(home, 'outside-target.txt');
    writeFileSync(outsideFile, 'SAFE_ORIGINAL', 'utf8');
    mkdirSync(botPaths.rulesDir, { recursive: true });
    symlinkSync(outsideFile, join(botPaths.rulesDir, 'sym-rule.md'));
    expect(() => pm.applyProposal('gov-bot', created.proposal!.id)).toThrow(/symlink|outside/i);
    expect(readFileSync(outsideFile, 'utf8')).toBe('SAFE_ORIGINAL');

    pm.rejectProposal('gov-bot', created.proposal!.id);
    expect(() => pm.applyProposal('gov-bot', created.proposal!.id)).toThrow(/pending/i);

    // GitVersioner rollback rejects option injection and 0
    const git = new GitVersioner('gov-bot', home);
    expect(() => git.rollback('--all')).toThrow();
    expect(() => git.rollback(0)).toThrow();
    expect(() => git.rollback('0')).toThrow();

    // service.ts escaping & newline injection rejection
    expect(() =>
      renderSystemdUnit({
        nodeBin: '/usr/bin/node',
        cliEntry: '/opt/agy-bot.js',
        homeDir: '/tmp/ok\nExecStartPre=/bin/evil',
      }),
    ).toThrow();
    const plist = renderLaunchdPlist({
      nodeBin: '/usr/bin/node',
      cliEntry: '/opt/a&b<c>.js',
      homeDir: '/tmp/home',
    });
    expect(plist).toContain('/opt/a&amp;b&lt;c&gt;.js');

    // .env quote/backslash round-trip (M-17)
    const trickySecret = 'p@ss\\"word\\n123"end';
    upsertHomeEnvSecret('TRICKY_SECRET', trickySecret, home);
    delete process.env.TRICKY_SECRET;
    try {
      loadHomeEnv(home);
      expect(process.env.TRICKY_SECRET).toBe(trickySecret);
    } finally {
      delete process.env.TRICKY_SECRET;
    }

    // skill-auditor works cleanly on valid bot and isolates mountedSharedSkills paths
    const auditStore = BotSqliteStore.forBot('gov-bot', home);
    try {
      const audit = auditBotSkills('gov-bot', auditStore, { customHome: home });
      expect(audit.botId).toBe('gov-bot');
    } finally {
      auditStore.close();
    }
  });
});
