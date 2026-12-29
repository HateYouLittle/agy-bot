import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BotRegistry } from '../../bots/bot-registry.js';
import { renderQrForTerminalAndFile } from '../../cli/qr-utils.js';
import {
  type CancelReason,
  promptText,
  UserCancelledError,
  watchCancelKeys,
} from '../../cli/prompt-utils.js';
import { resolveSecretValue } from '../../config/schema.js';
import {
  createWeixinApi,
  normalizeWeixinApiBaseUrl,
  WeixinApiError,
  WEIXIN_QR_BASE_URL,
  type WeixinApi,
} from './weixin-api.js';
import { delayWithAbort } from './weixin-poller.js';

export const WEIXIN_QR_TTL_MS = 5 * 60_000;
export const DEFAULT_WEIXIN_WAIT_BACKOFF_MS = 500;

export interface WeixinExistingBinding {
  botId: string;
  channelId: string;
  token: string;
}

export interface WeixinLoginResult {
  botToken: string;
  accountId: string;
  ownerUserId: string;
  baseUrl: string;
}

export interface LoginWeixinViaQrOptions {
  localTokens?: string[];
  existingBindings?: WeixinExistingBinding[];
  customHome?: string;
  baseUrl?: string;
  api?: Pick<WeixinApi, 'beginLogin' | 'pollLogin'>;
  signal?: AbortSignal;
  watchCancelKeys?: boolean;
  qrPngPath?: string;
  renderQr?: (
    url: string,
    pngPath?: string,
  ) => Promise<{ terminalText: string; pngPath?: string }>;
  promptText?: (label: string, defaultValue?: string) => Promise<string>;
  promptVerifyCode?: () => Promise<string>;
  log?: (message: string) => void;
  now?: () => number;
  waitBackoffMs?: number;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function apiBaseFromServer(value: unknown, fallback: string): string {
  const raw = nonEmptyString(value);
  if (!raw) return normalizeWeixinApiBaseUrl(fallback);
  return normalizeWeixinApiBaseUrl(raw.includes('://') ? raw : `https://${raw}`);
}

function abortReasonToCancelled(signal: AbortSignal, cancelReason: CancelReason | null): Error {
  if (signal.reason instanceof UserCancelledError) return signal.reason;
  return new UserCancelledError(cancelReason ?? 'SIGINT');
}

function isAbortLike(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  if (error instanceof UserCancelledError) return true;
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    return true;
  }
  return false;
}

/** Collect existing Weixin channel tokens to avoid duplicate bindings and pass local_token_list. */
export function collectWeixinLocalBindings(customHome?: string): {
  localTokens: string[];
  existingBindings: WeixinExistingBinding[];
} {
  const registry = new BotRegistry(customHome);
  const existingBindings: WeixinExistingBinding[] = [];
  const tokens = new Set<string>();
  for (const bot of registry.listBots()) {
    for (const channel of bot.channels) {
      if (channel.type !== 'weixin') continue;
      try {
        const token = nonEmptyString(resolveSecretValue(channel.botToken));
        if (!token) continue;
        existingBindings.push({
          botId: bot.id,
          channelId: channel.id,
          token,
        });
        tokens.add(token);
      } catch {
        // Ignore unresolved secrets for local_token_list collection.
      }
    }
  }
  return {
    localTokens: [...tokens].slice(-10),
    existingBindings,
  };
}

export async function loginWeixinViaQr(
  options: LoginWeixinViaQrOptions = {},
): Promise<WeixinLoginResult> {
  const log = options.log ?? ((msg: string) => console.log(msg));
  const now = options.now ?? (() => Date.now());
  const api = options.api ?? createWeixinApi();
  const renderQr = options.renderQr ?? renderQrForTerminalAndFile;
  const ask = options.promptText ?? ((label: string, defaultVal?: string) => promptText(label, defaultVal));

  const localAc = new AbortController();
  let cancelReason: CancelReason | null = null;
  const signals: AbortSignal[] = [localAc.signal];
  if (options.signal) signals.push(options.signal);
  const signal = signals.length > 1 ? AbortSignal.any(signals) : localAc.signal;

  let stopWatching = () => {};
  const attachCancelWatcher = () => {
    if (options.watchCancelKeys === false) return;
    stopWatching = watchCancelKeys({
      onCancel: (reason) => {
        cancelReason = reason;
        localAc.abort(new UserCancelledError(reason));
      },
    });
  };
  attachCancelWatcher();

  let privateQrDir: string | null = null;
  let qrPngPath = options.qrPngPath;
  if (!qrPngPath) {
    privateQrDir = join(tmpdir(), `agy-bot-weixin-qr-${randomBytes(8).toString('hex')}`);
    mkdirSync(privateQrDir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(privateQrDir, 0o700);
    } catch {
      // best effort on exotic filesystems
    }
    qrPngPath = join(privateQrDir, `qr-${randomBytes(8).toString('hex')}.png`);
  }
  const waitBackoffMs = Math.max(0, options.waitBackoffMs ?? DEFAULT_WEIXIN_WAIT_BACKOFF_MS);
  let createdPng = false;
  let renderedPngPath: string | undefined;

  try {
    if (signal.aborted) throw abortReasonToCancelled(signal, cancelReason);

    let begin;
    try {
      begin = await api.beginLogin({
        localTokens: [...new Set((options.localTokens ?? []).map(nonEmptyString).filter((v): v is string => Boolean(v)))].slice(-10),
        botType: '3',
        signal,
      });
    } catch (error) {
      if (isAbortLike(error, signal)) throw abortReasonToCancelled(signal, cancelReason);
      throw error;
    }

    const { qrcode, qrcodeUrl } = begin;
    const expiresAt = now() + WEIXIN_QR_TTL_MS;
    const rendered = await renderQr(qrcodeUrl, qrPngPath);
    renderedPngPath = rendered.pngPath ?? qrPngPath;
    createdPng = Boolean(renderedPngPath);
    if (renderedPngPath && existsSync(renderedPngPath)) {
      try {
        chmodSync(renderedPngPath, 0o600);
      } catch {
        // best effort on exotic filesystems
      }
    }
    log('\n请使用微信 App 扫描下方二维码登录（二维码 5 分钟内有效，按 Esc 或 Ctrl+C 取消）：\n');
    log(rendered.terminalText);
    log(`📌 临时二维码图片：${renderedPngPath}`);
    log('');

    let currentBaseUrl = normalizeWeixinApiBaseUrl(options.baseUrl ?? WEIXIN_QR_BASE_URL);
    let verifyCode: string | undefined;
    let scanedLogged = false;

    while (now() < expiresAt) {
      if (signal.aborted) throw abortReasonToCancelled(signal, cancelReason);
      const pollStartedAt = now();
      let response;
      try {
        response = await api.pollLogin({
          qrcode,
          baseUrl: currentBaseUrl,
          verifyCode,
          signal,
        });
      } catch (error) {
        if (isAbortLike(error, signal)) throw abortReasonToCancelled(signal, cancelReason);
        throw error;
      }
      if (signal.aborted) throw abortReasonToCancelled(signal, cancelReason);

      switch (response.status) {
        case 'wait': {
          const elapsed = now() - pollStartedAt;
          const remainingDelay = waitBackoffMs - elapsed;
          if (remainingDelay > 0) {
            try {
              await delayWithAbort(remainingDelay, signal);
            } catch (error) {
              if (isAbortLike(error, signal)) throw abortReasonToCancelled(signal, cancelReason);
              throw error;
            }
          }
          break;
        }
        case 'scaned':
          verifyCode = undefined;
          if (!scanedLogged) {
            scanedLogged = true;
            log('📱 已扫码，请在微信手机端点击确认登录…');
          }
          break;
        case 'scaned_but_redirect': {
          const redirectHost = nonEmptyString(response.redirect_host);
          if (!redirectHost) {
            throw new WeixinApiError('invalid-redirect-host', '微信服务返回了无效的跳转地址。');
          }
          currentBaseUrl = apiBaseFromServer(redirectHost, currentBaseUrl);
          log('🌐 检测到账号专属连接地址，已自动切换并继续等待确认…');
          break;
        }
        case 'need_verifycode': {
          let code = '';
          let invalidAttempts = 0;
          // Temporarily release the raw-mode cancel watcher so line input works normally;
          // promptText/promptSecret themselves also handle Esc/Ctrl+C.
          stopWatching();
          try {
            while (!code) {
              const answer =
                (await (options.promptVerifyCode
                  ? options.promptVerifyCode()
                  : ask('请输入微信端显示的 4-8 位数字配对码', ''))) ?? '';
              const trimmed = answer.trim();
              if (!/^\d{4,8}$/.test(trimmed)) {
                invalidAttempts += 1;
                log('⚠️ 配对码需为 4-8 位数字，请重新输入。');
                if (invalidAttempts >= 3) {
                  throw new WeixinApiError('invalid-verify-code', '配对码需为 4-8 位数字。');
                }
                continue;
              }
              code = trimmed;
            }
          } finally {
            attachCancelWatcher();
          }
          verifyCode = code;
          log('⏳ 已提交配对码，正在等待微信端验证…');
          break;
        }
        case 'verify_code_blocked':
          throw new WeixinApiError('verify-code-blocked', '配对码多次错误，请重新生成二维码后再试。');
        case 'expired':
          throw new WeixinApiError('qr-expired', '二维码已过期，请重新执行命令申请新的二维码。');
        case 'binded_redirect': {
          const responseToken = nonEmptyString(response.bot_token);
          let bindings = options.existingBindings;
          if (bindings === undefined && options.customHome !== undefined) {
            try {
              bindings = collectWeixinLocalBindings(options.customHome).existingBindings;
            } catch {
              bindings = [];
            }
          }
          bindings = bindings ?? [];
          const matched = responseToken
            ? bindings.find((binding) => binding.token === responseToken)
            : bindings[0];
          if (matched) {
            const message = `该微信账号已绑定到现有渠道 "${matched.channelId}"（Bot "${matched.botId}"）。`;
            log(`ℹ️ ${message}`);
            throw new WeixinApiError('already-bound', message);
          }
          const message = '该微信账号已在本机其他配置中绑定，请先清理旧绑定后再试。';
          throw new WeixinApiError('already-bound', message);
        }
        case 'confirmed': {
          const botToken = nonEmptyString(response.bot_token);
          const accountId = nonEmptyString(response.ilink_bot_id);
          const ownerUserId = nonEmptyString(response.ilink_user_id);
          if (!botToken || !accountId || !ownerUserId) {
            throw new WeixinApiError(
              'incomplete-login',
              '微信授权成功，但返回的账号凭据不完整。',
            );
          }
          const baseUrl = apiBaseFromServer(response.baseurl, currentBaseUrl);
          return { botToken, accountId, ownerUserId, baseUrl };
        }
        default:
          throw new WeixinApiError('invalid-login-status', '微信服务返回了无法识别的扫码状态。');
      }
    }
    throw new WeixinApiError('qr-expired', '二维码已过期，请重新执行命令申请新的二维码。');
  } finally {
    stopWatching();
    const targetPng = renderedPngPath ?? qrPngPath;
    if (createdPng || (targetPng && existsSync(targetPng))) {
      try {
        if (targetPng && existsSync(targetPng)) unlinkSync(targetPng);
      } catch {
        // ignore cleanup failure
      }
    }
    if (privateQrDir) {
      try {
        rmSync(privateQrDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup failure
      }
    }
  }
}
