import * as lark from '@larksuiteoapi/node-sdk';
import { withTimeout } from './feishu-stream-card.js';
export { renderQrForTerminalAndFile } from '../../cli/qr-utils.js';

const VERIFY_CREDENTIALS_TIMEOUT_MS = 15_000;
const DEFAULT_QR_REGISTRATION_TIMEOUT_MS = 5 * 60_000;

export const FEISHU_ONBOARD_ADDONS: lark.AppAddons = {
  preset: true,
  scopes: {
    tenant: [
      'im:resource',
      'cardkit:card:write',
      'application:app_slash_command:read',
      'application:app_slash_command:write',
    ],
  },
  callbacks: {
    items: ['card.action.trigger'],
  },
};

export interface VerifiedFeishuAppInfo {
  appId: string;
  botName: string | null;
  openId: string | null;
}

export async function verifyFeishuCredentials(input: {
  appId: string;
  appSecret: string;
  domain?: 'feishu' | 'lark';
}): Promise<VerifiedFeishuAppInfo> {
  const domain = input.domain === 'lark' ? lark.Domain.Lark : lark.Domain.Feishu;
  const client = new lark.Client({
    appId: input.appId,
    appSecret: input.appSecret,
    domain,
    loggerLevel: lark.LoggerLevel.error,
  });

  const info = (await withTimeout(
    client.request({
      method: 'GET',
      url: '/open-apis/bot/v3/info',
    }),
    VERIFY_CREDENTIALS_TIMEOUT_MS,
    'bot/v3/info',
  )) as {
    code?: number;
    msg?: string;
    bot?: { app_name?: string; bot_name?: string; open_id?: string };
    data?: { bot?: { app_name?: string; bot_name?: string; open_id?: string } };
  };

  if (info?.code && info.code !== 0) {
    throw new Error(`飞书应用凭证校验失败 (code=${info.code}): ${info.msg ?? 'unknown'}`);
  }

  const bot = info?.bot ?? info?.data?.bot;
  return {
    appId: input.appId,
    botName: bot?.app_name ?? bot?.bot_name ?? null,
    openId: bot?.open_id ?? null,
  };
}

export interface QrRegistrationOptions {
  botName: string;
  botDescription?: string;
  domain?: 'feishu' | 'lark';
  createOnly?: boolean;
  existingAppId?: string;
  signal?: AbortSignal;
  onQRCodeReady: (info: { url: string; expireIn: number }) => void | Promise<void>;
  onStatusChange?: (info: { status: string; interval?: number }) => void;
  registerAppFn?: typeof lark.registerApp;
}

export interface QrRegistrationResult {
  appId: string;
  appSecret: string;
  domain: 'feishu' | 'lark';
  ownerOpenId?: string;
}

export async function registerFeishuAppViaQr(
  options: QrRegistrationOptions,
): Promise<QrRegistrationResult> {
  const fn = options.registerAppFn ?? lark.registerApp;
  const registrationDomain =
    options.domain === 'lark' ? 'accounts.larksuite.com' : 'accounts.feishu.cn';

  const timeoutController = new AbortController();
  const timeoutTimer = setTimeout(() => {
    timeoutController.abort(new Error('飞书扫码创建超时'));
  }, DEFAULT_QR_REGISTRATION_TIMEOUT_MS);
  timeoutTimer.unref?.();

  const combinedSignal = options.signal
    ? AbortSignal.any([options.signal, timeoutController.signal])
    : timeoutController.signal;

  let result: Awaited<ReturnType<typeof fn>>;
  try {
    result = await fn({
      domain: registrationDomain,
      source: 'agy-bot',
      createOnly: options.createOnly ?? true,
      appId: options.existingAppId,
      appPreset: options.botName ? { name: options.botName } : undefined,
      addons: FEISHU_ONBOARD_ADDONS,
      signal: combinedSignal,
      onQRCodeReady: (info) => {
        try {
          const maybePromise = options.onQRCodeReady({ url: info.url, expireIn: info.expireIn });
          if (maybePromise && typeof (maybePromise as Promise<void>).catch === 'function') {
            void (maybePromise as Promise<void>).catch(() => undefined);
          }
        } catch {
          // Avoid unhandled callback errors breaking QR registration polling
        }
      },
      onStatusChange: options.onStatusChange,
    });
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
  }

  if (!result?.client_id || !result?.client_secret) {
    throw new Error('飞书扫码创建未返回完整的 client_id / client_secret');
  }

  return {
    appId: result.client_id,
    appSecret: result.client_secret,
    domain: result.user_info?.tenant_brand === 'lark' ? 'lark' : (options.domain ?? 'feishu'),
    ownerOpenId: result.user_info?.open_id,
  };
}

