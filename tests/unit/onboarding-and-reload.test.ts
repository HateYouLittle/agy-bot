import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ControlPlaneServer } from '../../src/api/control-server.js';
import {
  FEISHU_ONBOARD_ADDONS,
  registerFeishuAppViaQr,
  renderQrForTerminalAndFile,
} from '../../src/channels/feishu/feishu-onboarding.js';
import { initHomeStorage, reloadHomeEnv, saveGlobalConfig, upsertHomeEnvSecret } from '../../src/config/store.js';
import { EvolutionEngine } from '../../src/evolution/evolution-engine.js';
import { ChannelManager } from '../../src/semantic/channel-adapter.js';
import { SessionStore } from '../../src/semantic/session-store.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Feishu Onboarding, .env Secret Store & Hot-Reload', () => {
  it('writes and updates secrets in .env with 0600 permissions and reloads process.env', () => {
    const home = mkdtempSync(join(tmpdir(), 'agy-bot-env-'));
    tempDirs.push(home);

    const ref1 = upsertHomeEnvSecret('TEST_FEISHU_SEC_A', 'secret_v1', home);
    expect(ref1).toBe('env:TEST_FEISHU_SEC_A');
    expect(process.env.TEST_FEISHU_SEC_A).toBe('secret_v1');

    upsertHomeEnvSecret('TEST_FEISHU_SEC_B', 'secret_b', home);
    upsertHomeEnvSecret('TEST_FEISHU_SEC_A', 'secret_v2', home);

    const envFile = join(home, '.env');
    const mode = statSync(envFile).mode & 0o777;
    expect(mode).toBe(0o600);

    const content = readFileSync(envFile, 'utf8');
    expect(content).toContain('TEST_FEISHU_SEC_A="secret_v2"');
    expect(content).toContain('TEST_FEISHU_SEC_B="secret_b"');

    delete process.env.TEST_FEISHU_SEC_A;
    reloadHomeEnv(home);
    expect(process.env.TEST_FEISHU_SEC_A).toBe('secret_v2');
  });

  it('calls registerApp with preset + addons and renders QR terminal + PNG', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-bot-qr-'));
    tempDirs.push(dir);
    const pngPath = join(dir, 'qr.png');

    let seenUrl = '';
    const reg = await registerFeishuAppViaQr({
      botName: 'Research Bot',
      botDescription: 'Helps with research',
      domain: 'feishu',
      onQRCodeReady: ({ url }) => {
        seenUrl = url;
      },
      registerAppFn: async (opts) => {
        expect(opts.domain).toBe('accounts.feishu.cn');
        expect(opts.createOnly).toBe(true);
        expect(opts.appPreset?.name).toBe('Research Bot');
        expect(opts.addons).toEqual(FEISHU_ONBOARD_ADDONS);
        opts.onQRCodeReady({ url: 'https://open.feishu.cn/qr/demo', expireIn: 180 });
        return {
          client_id: 'cli_mock_123',
          client_secret: 'sec_mock_456',
          user_info: { open_id: 'ou_owner_789', tenant_brand: 'feishu' },
        };
      },
    });

    expect(seenUrl).toBe('https://open.feishu.cn/qr/demo');
    expect(reg).toEqual({
      appId: 'cli_mock_123',
      appSecret: 'sec_mock_456',
      domain: 'feishu',
      ownerOpenId: 'ou_owner_789',
    });

    const rendered = await renderQrForTerminalAndFile(seenUrl, pngPath);
    expect(rendered.terminalText.length).toBeGreaterThan(20);
    expect(existsSync(pngPath)).toBe(true);
  });

  it('exposes authenticated POST /api/v1/reload on ControlPlaneServer', async () => {
    const home = mkdtempSync(join(tmpdir(), 'agy-bot-reload-'));
    tempDirs.push(home);
    const cfg = initHomeStorage(home);
    saveGlobalConfig({ ...cfg, controlPlane: { ...cfg.controlPlane, port: 0 } }, home);

    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const evolutionEngine = new EvolutionEngine({ customHome: home, sessionStore, channelManager });
    let reloadedBot: string | undefined;

    const server = new ControlPlaneServer({
      customHome: home,
      sessionStore,
      channelManager,
      evolutionEngine,
      onReloadChannels: async (botId) => {
        reloadedBot = botId;
        return { started: ['feishu-new'], stopped: [] };
      },
    });

    await server.start();
    try {
      const unauth = await fetch(`${server.baseUrl}/api/v1/reload`, { method: 'POST' });
      expect(unauth.status).toBe(401);

      const okResp = await fetch(`${server.baseUrl}/api/v1/reload`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${cfg.controlPlane.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ botId: 'assistant' }),
      });
      expect(okResp.status).toBe(200);
      expect(await okResp.json()).toEqual({ started: ['feishu-new'], stopped: [] });
      expect(reloadedBot).toBe('assistant');
    } finally {
      await server.stop();
      evolutionEngine.stop();
      sessionStore.closeAll();
    }
  });
});
