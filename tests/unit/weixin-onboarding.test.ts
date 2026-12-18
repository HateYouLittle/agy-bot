import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BotRegistry } from '../../src/bots/bot-registry.js';
import {
  loginWeixinViaQr,
  type LoginWeixinViaQrOptions,
} from '../../src/channels/weixin/weixin-onboarding.js';
import type { WeixinApi, WeixinLoginPollResponse } from '../../src/channels/weixin/weixin-api.js';
import { buildCli } from '../../src/cli/index.js';
import { formatChannelIdentity } from '../../src/cli/setup-menu.js';
import { makeWeixinEnvKey, runWeixinChannelBinding } from '../../src/cli/weixin-bind.js';
import {
  FeishuChannelBindingSchema,
  WeixinChannelBindingSchema,
} from '../../src/config/schema.js';
import { initHomeStorage, upsertHomeEnvSecret } from '../../src/config/store.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createLoginApi(
  responses: WeixinLoginPollResponse[],
  captured?: {
    begin?: Parameters<WeixinApi['beginLogin']>[0];
    polls?: Array<Parameters<WeixinApi['pollLogin']>[0]>;
  },
): Pick<WeixinApi, 'beginLogin' | 'pollLogin'> {
  let index = 0;
  return {
    beginLogin: async (options) => {
      if (captured) captured.begin = options;
      return {
        qrcode: 'qr-secret-token',
        qrcodeUrl: 'https://ilinkai.weixin.qq.com/qr-secret-content',
      };
    },
    pollLogin: async (options) => {
      if (captured) {
        captured.polls = captured.polls ?? [];
        captured.polls.push(options);
      }
      const response = responses[index] ?? { status: 'wait' as const };
      index += 1;
      return response;
    },
  };
}

function baseLoginOptions(overrides: Partial<LoginWeixinViaQrOptions> = {}): LoginWeixinViaQrOptions {
  return {
    watchCancelKeys: false,
    log: () => {},
    renderQr: async () => ({ terminalText: 'QR_ART' }),
    ...overrides,
  };
}

describe('Weixin QR onboarding state machine', () => {
  it('handles wait -> scaned -> scaned_but_redirect -> need_verifycode -> confirmed', async () => {
    const captured: {
      begin?: Parameters<WeixinApi['beginLogin']>[0];
      polls?: Array<Parameters<WeixinApi['pollLogin']>[0]>;
    } = {};
    const api = createLoginApi(
      [
        { status: 'wait' },
        { status: 'scaned' },
        { status: 'scaned_but_redirect', redirect_host: 'api.weixin.qq.com' },
        { status: 'need_verifycode' },
        {
          status: 'confirmed',
          bot_token: 'wx-bot-token-secret',
          ilink_bot_id: 'bot@im.bot',
          ilink_user_id: 'owner@im.wechat',
          baseurl: 'api.weixin.qq.com',
        },
      ],
      captured,
    );
    const dir = makeTempDir('agy-wx-login-');
    const pngPath = join(dir, 'qr.png');
    const logs: string[] = [];
    const promptVerifyCode = vi.fn(async () => '123456');

    const result = await loginWeixinViaQr(
      baseLoginOptions({
        localTokens: ['tok-1', 'tok-1', 'tok-2'],
        api,
        qrPngPath: pngPath,
        renderQr: async (_url, path) => {
          if (path) writeFileSync(path, 'png-bytes');
          return { terminalText: 'QR_ART', pngPath: path };
        },
        promptVerifyCode,
        log: (message) => logs.push(message),
      }),
    );

    expect(captured.begin?.localTokens).toEqual(['tok-1', 'tok-2']);
    expect(result).toEqual({
      botToken: 'wx-bot-token-secret',
      accountId: 'bot@im.bot',
      ownerUserId: 'owner@im.wechat',
      baseUrl: 'https://api.weixin.qq.com/',
    });
    expect(promptVerifyCode).toHaveBeenCalledTimes(1);
    const polls = captured.polls ?? [];
    expect(polls.length).toBe(5);
    expect(polls[3].baseUrl).toBe('https://api.weixin.qq.com/');
    expect(polls[4].verifyCode).toBe('123456');
    expect(polls[4].baseUrl).toBe('https://api.weixin.qq.com/');

    expect(existsSync(pngPath)).toBe(false);
    const joinedLogs = logs.join('\n');
    expect(joinedLogs).toContain('已扫码');
    expect(joinedLogs).toContain('配对码');
    expect(joinedLogs).not.toContain('wx-bot-token-secret');
    expect(joinedLogs).not.toContain('qr-secret-token');
    expect(joinedLogs).not.toContain('qr-secret-content');
  });

  it('reports expired, verify_code_blocked and binded_redirect errors clearly', async () => {
    await expect(
      loginWeixinViaQr(
        baseLoginOptions({
          api: createLoginApi([{ status: 'expired' }]),
        }),
      ),
    ).rejects.toThrow(/二维码已过期/);

    await expect(
      loginWeixinViaQr(
        baseLoginOptions({
          api: createLoginApi([{ status: 'verify_code_blocked' }]),
        }),
      ),
    ).rejects.toThrow(/配对码多次错误/);

    await expect(
      loginWeixinViaQr(
        baseLoginOptions({
          api: createLoginApi([{ status: 'binded_redirect' }]),
          existingBindings: [{ botId: 'bot-1', channelId: 'weixin-old', token: 'tok-1' }],
        }),
      ),
    ).rejects.toThrow(/weixin-old/);

    await expect(
      loginWeixinViaQr(
        baseLoginOptions({
          api: createLoginApi([{ status: 'binded_redirect' }]),
          existingBindings: [],
        }),
      ),
    ).rejects.toThrow(/清理旧绑定/);
  });

  it('cancels cleanly when the abort signal fires during polling', async () => {
    const ac = new AbortController();
    let pollStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      pollStarted = resolve;
    });
    const api: Pick<WeixinApi, 'beginLogin' | 'pollLogin'> = {
      beginLogin: async () => ({
        qrcode: 'qr-token',
        qrcodeUrl: 'https://ilinkai.weixin.qq.com/qr',
      }),
      pollLogin: async ({ signal }) => {
        pollStarted();
        return await new Promise<WeixinLoginPollResponse>((_resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      },
    };

    const loginPromise = loginWeixinViaQr(
      baseLoginOptions({ api, signal: ac.signal }),
    ).catch((error: unknown) => error);
    await started;
    ac.abort();
    const error = await loginPromise;
    expect(error).toMatchObject({ name: 'UserCancelledError' });
  });
});

describe('Weixin binding persistence, masking and CLI helper', () => {
  it('writes WEIXIN_BOT_TOKEN_<SLUG> with 0600 and masks botToken in bot show', async () => {
    expect(makeWeixinEnvKey('my-bot', 'weixin-1')).toBe(
      'WEIXIN_BOT_TOKEN_MY_BOT_WEIXIN_1',
    );
    const weixinBinding = WeixinChannelBindingSchema.parse({
      id: 'weixin-1',
      type: 'weixin',
      accountId: 'bot@im.bot',
      botToken: 'env:WEIXIN_BOT_TOKEN_DEMO',
    });
    expect(formatChannelIdentity(weixinBinding)).toBe('accountId=bot@im.bot');
    const feishuBinding = FeishuChannelBindingSchema.parse({
      id: 'feishu-1',
      type: 'feishu',
      appId: 'cli_demo',
      appSecret: 'secret',
    });
    expect(formatChannelIdentity(feishuBinding)).toBe('appId=cli_demo');

    const home = makeTempDir('agy-wx-env-');
    const ref = upsertHomeEnvSecret(
      'WEIXIN_BOT_TOKEN_MY_BOT_WEIXIN_1',
      'plain-bot-token-value',
      home,
    );
    expect(ref).toBe('env:WEIXIN_BOT_TOKEN_MY_BOT_WEIXIN_1');
    const envFile = join(home, '.env');
    expect(statSync(envFile).mode & 0o777).toBe(0o600);
    expect(readFileSync(envFile, 'utf8')).toContain(
      'WEIXIN_BOT_TOKEN_MY_BOT_WEIXIN_1="plain-bot-token-value"',
    );

    initHomeStorage(home);
    const registry = new BotRegistry(home);
    registry.createBot({ id: 'wx-bot', name: 'WX Bot' });
    registry.addChannel(
      'wx-bot',
      FeishuChannelBindingSchema.parse({
        id: 'feishu-demo',
        type: 'feishu',
        appId: 'cli_demo',
        appSecret: 'plain-feishu-secret',
      }),
    );
    registry.addChannel(
      'wx-bot',
      WeixinChannelBindingSchema.parse({
        id: 'weixin-demo',
        type: 'weixin',
        accountId: 'bot@im.bot',
        botToken: 'plain-weixin-secret',
      }),
    );
    registry.addChannel(
      'wx-bot',
      WeixinChannelBindingSchema.parse({
        id: 'weixin-env-demo',
        type: 'weixin',
        accountId: 'bot2@im.bot',
        botToken: 'env:WEIXIN_BOT_TOKEN_MY_BOT_WEIXIN_1',
      }),
    );

    const logs: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
    try {
      await buildCli().parseAsync(['node', 'agy-bot', '--home', home, 'bot', 'show', 'wx-bot']);
    } finally {
      spy.mockRestore();
    }
    const output = logs.join('\n');
    expect(output).not.toContain('plain-weixin-secret');
    expect(output).not.toContain('plain-feishu-secret');
    expect(output).toContain('***REDACTED***');
    expect(output).toContain('WEIXIN_BOT_TOKEN_MY_BOT_WEIXIN_1');

    delete process.env.WEIXIN_BOT_TOKEN_MY_BOT_WEIXIN_1;
  });

  it('binds Weixin channel through helper: env secret + schema defaults + reload', async () => {
    const home = makeTempDir('agy-wx-bind-');
    initHomeStorage(home);
    const registry = new BotRegistry(home);
    registry.createBot({ id: 'wx-bot', name: 'WX Bot' });
    const reloadFetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ started: ['weixin-1'], stopped: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', reloadFetch);

    const api = createLoginApi([
      {
        status: 'confirmed',
        bot_token: 'weixin-secret-token-999',
        ilink_bot_id: 'bot@im.bot',
        ilink_user_id: 'owner@im.wechat',
        baseurl: 'https://ilinkai.weixin.qq.com/',
      },
    ]);
    const envKey = 'WEIXIN_BOT_TOKEN_WX_BOT_WEIXIN_1';
    try {
      const result = await runWeixinChannelBinding({
        botId: 'wx-bot',
        customHome: home,
        channelId: 'weixin-1',
        dmPolicy: 'allowlist',
        progress: 'typing',
        maxChunks: 2,
        log: () => {},
        loginOptions: baseLoginOptions({ api }),
      });

      expect(result.secretRef).toBe(`env:${envKey}`);
      expect(result.binding.botToken).toBe(`env:${envKey}`);
      expect(result.binding.ownerUserId).toBe('owner@im.wechat');
      expect(result.binding.access).toMatchObject({
        dmPolicy: 'allowlist',
        allowedUsers: ['owner@im.wechat'],
        groupPolicy: 'disabled',
      });
      expect(result.binding.ux.maxChunksPerTurn).toBe(2);

      const envContent = readFileSync(join(home, '.env'), 'utf8');
      expect(envContent).toContain(`${envKey}="weixin-secret-token-999"`);
      const botJson = readFileSync(join(home, 'bots', 'wx-bot', 'bot.json'), 'utf8');
      expect(botJson).not.toContain('weixin-secret-token-999');
      expect(botJson).toContain(`env:${envKey}`);
      expect(reloadFetch).toHaveBeenCalled();
      const reloadUrl = String(reloadFetch.mock.calls[0][0]);
      expect(reloadUrl).toContain('/api/v1/reload');
    } finally {
      delete process.env[envKey];
    }
  });
});
