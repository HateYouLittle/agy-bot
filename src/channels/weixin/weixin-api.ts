import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from 'node:crypto';

export const WEIXIN_QR_BASE_URL = 'https://ilinkai.weixin.qq.com/';
export const WEIXIN_PROTOCOL_VERSION = '2.4.6';
export const DEFAULT_BOT_TYPE = '3';
export const WEIXIN_CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c';
export const DEFAULT_WEIXIN_MAX_MESSAGE_CHARS = 1_800;
export const WEIXIN_TEXT_SEND_RETRY_DELAYS_MS = Object.freeze([400, 1_200] as const);

const WEIXIN_CDN_HOST = 'novac2c.cdn.weixin.qq.com';
const ILINK_APP_ID = 'bot';
const ILINK_CLIENT_VERSION = (2 << 16) | (4 << 8) | 6;
const ILINK_CLIENT_VERSION_STRING = String(ILINK_CLIENT_VERSION);
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_TEXT_SEND_TIMEOUT_MS = 25_000;
const DEFAULT_TYPING_TIMEOUT_MS = 4_000;
const DEFAULT_LONG_POLL_TIMEOUT_MS = 35_000;
const DEFAULT_MEDIA_DOWNLOAD_TIMEOUT_MS = 60_000;
const WEIXIN_CDN_UPLOAD_RETRIES = 3;
const WEIXIN_CDN_UPLOAD_IDLE_TIMEOUT_MS = 60_000;
const WEIXIN_CDN_UPLOAD_CHUNK_BYTES = 64 * 1024;
const WEIXIN_MESSAGE_ID_TIMESTAMP_SHIFT = 22n;
const WEIXIN_MESSAGE_ID_MIN_TIMESTAMP_MS = Date.UTC(2020, 0, 1);
const WEIXIN_MESSAGE_ID_MAX_FUTURE_MS = 24 * 60 * 60 * 1_000;
const LOGIN_STATUSES = new Set([
  'wait',
  'scaned',
  'confirmed',
  'expired',
  'scaned_but_redirect',
  'need_verifycode',
  'verify_code_blocked',
  'binded_redirect',
]);

export type WeixinLoginStatus =
  | 'wait'
  | 'scaned'
  | 'confirmed'
  | 'expired'
  | 'scaned_but_redirect'
  | 'need_verifycode'
  | 'verify_code_blocked'
  | 'binded_redirect';

export interface WeixinApiErrorOptions {
  cause?: unknown;
  status?: number;
  providerCode?: string;
}

export class WeixinApiError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly providerCode?: string;
  durationMs?: number;
  timeoutMs?: number;

  constructor(code: string, message: string, options: WeixinApiErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'WeixinApiError';
    this.code = code;
    this.status = options.status;
    this.providerCode = options.providerCode;
  }
}

export interface WeixinMediaRef {
  encrypt_query_param?: string;
  full_url?: string;
  aes_key?: string;
  [key: string]: unknown;
}

export interface WeixinItem {
  type?: number;
  text_item?: { text?: string; [key: string]: unknown };
  voice_item?: { text?: string; [key: string]: unknown };
  image_item?: Record<string, unknown> & { media?: WeixinMediaRef; aeskey?: string };
  file_item?: Record<string, unknown> & {
    media?: WeixinMediaRef;
    aeskey?: string;
    file_name?: string;
    len?: string | number;
  };
  video_item?: Record<string, unknown>;
  ref_msg?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface WeixinMessage {
  message_id?: string | number;
  client_id?: string;
  message_type?: number;
  from_user_id?: string;
  context_token?: string;
  run_id?: string;
  seq?: string | number;
  create_time_ms?: number;
  item_list?: WeixinItem[];
  [key: string]: unknown;
}

export interface WeixinLoginBeginResponse {
  qrcode: string;
  qrcodeUrl: string;
}

export interface WeixinLoginPollResponse {
  status: WeixinLoginStatus;
  redirect_host?: string;
  bot_token?: string;
  ilink_bot_id?: string;
  ilink_user_id?: string;
  baseurl?: string;
  [key: string]: unknown;
}

export interface WeixinInboundImage {
  name: string;
  load: (options: { signal?: AbortSignal; maxBytes?: number } | undefined) => Promise<Buffer>;
}

export interface WeixinInboundFile {
  name: string;
  size?: number;
  load: (options?: { signal?: AbortSignal; maxBytes?: number }) => Promise<Buffer>;
}

export interface WeixinInboundVideo {
  name: string;
  size?: number;
  load: (options?: { signal?: AbortSignal; maxBytes?: number }) => Promise<Buffer>;
}

export interface WeixinInboundVoice {
  name: string;
  transcript?: string;
  size?: number;
  load: (options?: { signal?: AbortSignal; maxBytes?: number }) => Promise<Buffer>;
}

export interface WeixinApi {
  beginLogin(options?: {
    localTokens?: string[];
    botType?: string;
    signal?: AbortSignal;
  }): Promise<WeixinLoginBeginResponse>;
  pollLogin(options: {
    qrcode: string;
    baseUrl?: string;
    verifyCode?: string;
    signal?: AbortSignal;
  }): Promise<WeixinLoginPollResponse>;
  notifyStart(options: {
    baseUrl: string;
    token: string;
    signal?: AbortSignal;
  }): Promise<Record<string, unknown>>;
  notifyStop(options: {
    baseUrl: string;
    token: string;
    signal?: AbortSignal;
  }): Promise<Record<string, unknown>>;
  getUpdates(options: {
    baseUrl: string;
    token: string;
    getUpdatesBuf?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<Record<string, unknown>>;
  getConfig(options: {
    baseUrl: string;
    token: string;
    toUserId: string;
    contextToken?: string;
    signal?: AbortSignal;
  }): Promise<{ typingTicket: string | null }>;
  sendTyping(options: {
    baseUrl: string;
    token: string;
    toUserId: string;
    typingTicket: string;
    status: 1 | 2;
    signal?: AbortSignal;
  }): Promise<boolean>;
  sendText(options: {
    baseUrl: string;
    token: string;
    toUserId: string;
    text: string;
    contextToken?: string;
    runId?: string;
    signal?: AbortSignal;
  }): Promise<Record<string, unknown> & { providerMessageIds: string[] }>;
  sendImage(options: {
    baseUrl: string;
    token: string;
    toUserId: string;
    file: WeixinOutboundFile;
    contextToken?: string;
    runId?: string;
    signal?: AbortSignal;
  }): Promise<{ messageId: string }>;
  sendFile(options: {
    baseUrl: string;
    token: string;
    toUserId: string;
    file: WeixinOutboundFile;
    contextToken?: string;
    runId?: string;
    signal?: AbortSignal;
  }): Promise<{ messageId: string }>;
  sendVideo?(options: {
    baseUrl: string;
    token: string;
    toUserId: string;
    file: WeixinOutboundFile;
    contextToken?: string;
    runId?: string;
    signal?: AbortSignal;
  }): Promise<{ messageId: string }>;
  inboundImages(message: WeixinMessage): WeixinInboundImage[];
  inboundFiles(message: WeixinMessage): WeixinInboundFile[];
  inboundVideos?(message: WeixinMessage): WeixinInboundVideo[];
  inboundVoices?(message: WeixinMessage): WeixinInboundVoice[];
}

export interface WeixinOutboundFile {
  fileName: string;
  bytes: Buffer;
  artifactId?: string;
  deliveryKey?: string;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function safeProviderCode(value: unknown): string | undefined {
  const code = value === undefined || value === null ? null : String(value).trim();
  return code && /^-?[A-Za-z0-9_.:-]{1,160}$/.test(code) ? code : undefined;
}

export function rejectedProviderResponse(
  value: unknown,
  fields: string[] = ['ret', 'errcode'],
): string | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  for (const field of fields) {
    const entry = record[field];
    if (entry !== undefined && entry !== 0 && entry !== '0') {
      return safeProviderCode(entry) ?? 'rejected';
    }
  }
  return null;
}

function preserveArtifactMetadata<T extends Error>(
  target: T,
  source: unknown,
): T {
  const src = asRecord(source);
  if (Number.isInteger(src.status)) {
    (target as unknown as { status?: number }).status = src.status as number;
  }
  if (src.providerCode !== undefined) {
    (target as unknown as { providerCode?: string }).providerCode = String(src.providerCode);
  }
  return target;
}

function weixinArtifactError(
  cause: unknown,
  { fallback = 'artifact-provider-rejected' }: { fallback?: string } = {},
): WeixinApiError {
  const causeCode = (cause as { code?: unknown } | null)?.code;
  if (typeof causeCode === 'string' && causeCode.startsWith('artifact-')) {
    return cause as WeixinApiError;
  }
  const status = Number((cause as { status?: unknown } | null)?.status);
  const providerCode = safeProviderCode((cause as { providerCode?: unknown } | null)?.providerCode);
  const providerText = providerCode ?? '';
  let code = fallback;
  let message = 'Weixin could not prepare the file for delivery.';
  if (
    status === 401 ||
    status === 403 ||
    providerCode === '401' ||
    providerCode === '403' ||
    /(?:permission|forbidden|unauthor|access.?denied)/i.test(providerText)
  ) {
    code = 'artifact-permission-required';
    message = 'Weixin denied permission to send the file.';
  } else if (
    status === 413 ||
    providerCode === '413' ||
    /(?:too.?large|size.?limit)/i.test(providerText)
  ) {
    code = 'artifact-too-large';
    message = "The file exceeds Weixin's size limit.";
  } else if (
    status === 429 ||
    providerCode === '429' ||
    /(?:rate.?limit|too.?many)/i.test(providerText)
  ) {
    code = 'artifact-rate-limited';
    message = 'Weixin rate-limited file delivery.';
  } else if (causeCode === 'upload-timeout') {
    code = 'artifact-upload-timeout';
    message = 'Weixin file upload stalled; the file message was not sent.';
  } else if (fallback === 'artifact-provider-rejected') {
    message = 'Weixin rejected the file message.';
  }
  const error = new WeixinApiError(code, message, { cause });
  return preserveArtifactMetadata(error, cause);
}

function uncertainWeixinDelivery(cause: unknown): WeixinApiError {
  const error = new WeixinApiError('artifact-delivery-uncertain', 'Weixin file delivery result is uncertain', {
    cause,
  });
  return preserveArtifactMetadata(error, cause);
}

function classifyWeixinFinalDeliveryError(error: unknown, signal?: AbortSignal): WeixinApiError {
  if (signal?.aborted) throw abortError(signal);
  const err = error as { code?: string; status?: number } | null;
  const status = Number(err?.status);
  if (
    err?.code === 'network-error' ||
    err?.code === 'timeout' ||
    err?.code === 'invalid-response' ||
    (status >= 500 && status < 600)
  ) {
    return uncertainWeixinDelivery(error);
  }
  return weixinArtifactError(error);
}

function strictBase64(value: unknown): Buffer | null {
  const text = nonEmptyString(value);
  if (!text || text.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return null;
  return Buffer.from(text, 'base64');
}

/** Parse the two AES key encodings used by Weixin iLink image/file messages. */
export function parseWeixinImageAesKey(imageItem: unknown): Buffer {
  const item = asRecord(imageItem);
  const directHex = nonEmptyString(item.aeskey);
  if (directHex) {
    if (!/^[0-9a-fA-F]{32}$/.test(directHex)) {
      throw new WeixinApiError('invalid-image-key', '微信图片的加密密钥无效。');
    }
    return Buffer.from(directHex, 'hex');
  }

  const media = asRecord(item.media);
  const encoded = strictBase64(media.aes_key);
  if (encoded?.length === 16) return encoded;
  if (encoded?.length === 32 && /^[0-9a-fA-F]{32}$/.test(encoded.toString('ascii'))) {
    return Buffer.from(encoded.toString('ascii'), 'hex');
  }
  throw new WeixinApiError('invalid-image-key', '微信图片的加密密钥无效。');
}

/** PKCS#7 padded AES block size: an exact multiple of 16 still adds a full block. */
export function aesEcbPaddedSize(size: number): number {
  return Math.ceil((size + 1) / 16) * 16;
}

export function encryptWeixinAesEcb(plaintext: Buffer | Uint8Array, key: Buffer | Uint8Array): Buffer {
  const aesKey = Buffer.from(key);
  if (aesKey.length !== 16) {
    throw new WeixinApiError('invalid-aes-key', '微信媒体加密密钥无效。');
  }
  const cipher = createCipheriv('aes-128-ecb', aesKey, null);
  return Buffer.concat([cipher.update(Buffer.from(plaintext)), cipher.final()]);
}

export function decryptWeixinImage(ciphertext: Buffer | Uint8Array, key: Buffer | Uint8Array): Buffer {
  const encrypted = Buffer.from(ciphertext);
  const aesKey = Buffer.from(key);
  if (aesKey.length !== 16 || encrypted.length === 0 || encrypted.length % 16 !== 0) {
    throw new WeixinApiError('invalid-image-ciphertext', '微信图片的加密数据无效。');
  }
  try {
    const decipher = createDecipheriv('aes-128-ecb', aesKey, null);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]);
  } catch (error) {
    throw new WeixinApiError('image-decryption-failed', '微信图片解密失败。', { cause: error });
  }
}

export function weixinImageDownloadUrl(media: unknown): string {
  const record = asRecord(media);
  const query = nonEmptyString(record.encrypt_query_param);
  if (query) {
    return `${WEIXIN_CDN_BASE_URL}/download?encrypted_query_param=${encodeURIComponent(query)}`;
  }

  const fullUrl = nonEmptyString(record.full_url);
  if (!fullUrl) throw new WeixinApiError('missing-image-url', '微信图片没有可用的下载地址。');
  let url: URL;
  try {
    url = new URL(fullUrl);
  } catch {
    throw new WeixinApiError('invalid-image-url', '微信图片的下载地址无效。');
  }
  if (
    url.protocol !== 'https:' ||
    url.hostname !== WEIXIN_CDN_HOST ||
    (url.port && url.port !== '443') ||
    !url.pathname.startsWith('/c2c/') ||
    url.username ||
    url.password
  ) {
    throw new WeixinApiError('untrusted-image-url', '微信图片的下载地址不受信任。');
  }
  url.hash = '';
  return url.toString();
}

async function fetchWeixinCiphertext(
  fetchImpl: typeof fetch,
  url: string,
  { signal, maxBytes }: { signal?: AbortSignal; maxBytes?: number },
): Promise<Buffer> {
  signal?.throwIfAborted();
  const timeoutSignal = AbortSignal.timeout(DEFAULT_MEDIA_DOWNLOAD_TIMEOUT_MS);
  const effectiveSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  let response: Response;
  try {
    response = await fetchImpl(new URL(url), {
      method: 'GET',
      signal: effectiveSignal,
      redirect: 'manual',
    });
  } catch (error) {
    if (signal?.aborted) throw abortError(signal);
    if (timeoutSignal.aborted) {
      throw new WeixinApiError('timeout', '微信文件下载超时。', { cause: error });
    }
    throw error;
  }

  if (response?.status >= 300 && response?.status < 400) {
    await response.body?.cancel?.().catch?.(() => undefined);
    throw new WeixinApiError(
      'redirect-rejected',
      `微信文件下载返回了不受信任的重定向（HTTP ${response.status}）。`,
      { status: response.status },
    );
  }
  if (!response?.ok) {
    await response?.body?.cancel?.().catch?.(() => undefined);
    throw new WeixinApiError(
      'file-download-failed',
      `微信文件下载失败（HTTP ${response?.status ?? 'unknown'}）。`,
      { status: response?.status },
    );
  }
  const declaredLength = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declaredLength) && maxBytes !== undefined && declaredLength > maxBytes) {
    await response.body?.cancel?.().catch?.(() => undefined);
    throw new WeixinApiError('file-too-large', '微信文件超过大小限制。');
  }

  const reader = response.body?.getReader?.();
  if (reader) {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        effectiveSignal.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        totalBytes += value.byteLength;
        if (maxBytes !== undefined && totalBytes > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new WeixinApiError('file-too-large', '微信文件超过大小限制。');
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
    } catch (error) {
      await reader.cancel().catch(() => undefined);
      if (signal?.aborted) throw abortError(signal);
      if (timeoutSignal.aborted) {
        throw new WeixinApiError('timeout', '微信文件下载超时。', { cause: error });
      }
      throw error;
    }
    effectiveSignal.throwIfAborted();
    return Buffer.concat(chunks, totalBytes);
  }

  let buffer: Buffer;
  try {
    buffer = Buffer.from(await response.arrayBuffer());
  } catch (error) {
    if (signal?.aborted) throw abortError(signal);
    if (timeoutSignal.aborted) {
      throw new WeixinApiError('timeout', '微信文件下载超时。', { cause: error });
    }
    throw error;
  }
  if (maxBytes !== undefined && buffer.byteLength > maxBytes) {
    throw new WeixinApiError('file-too-large', '微信文件超过大小限制。');
  }
  effectiveSignal.throwIfAborted();
  return buffer;
}

/** Convert iLink image items into lazily downloaded, decrypted image references. */
export function extractWeixinImages(
  message: WeixinMessage | null | undefined,
  { fetchImpl = fetch }: { fetchImpl?: typeof fetch } = {},
): WeixinInboundImage[] {
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');
  const images: WeixinInboundImage[] = [];
  for (const item of message?.item_list ?? []) {
    const imageItem = item?.image_item;
    if (!imageItem || typeof imageItem !== 'object') continue;
    images.push({
      name: images.length === 0 ? 'image' : `image-${images.length + 1}`,
      load: async ({ signal, maxBytes } = {}) => {
        const key = parseWeixinImageAesKey(imageItem);
        const url = weixinImageDownloadUrl(imageItem.media);
        const ciphertext = await fetchWeixinCiphertext(fetchImpl, url, {
          signal,
          maxBytes: maxBytes !== undefined ? maxBytes + 16 : undefined,
        });
        return decryptWeixinImage(ciphertext, key);
      },
    });
  }
  return images;
}

/** Convert native iLink file items into lazily downloaded, decrypted file references. */
export function extractWeixinFiles(
  message: WeixinMessage | null | undefined,
  { fetchImpl = fetch }: { fetchImpl?: typeof fetch } = {},
): WeixinInboundFile[] {
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');
  const files: WeixinInboundFile[] = [];
  for (const item of message?.item_list ?? []) {
    const fileItem = item?.file_item;
    if (!fileItem || typeof fileItem !== 'object') continue;
    const declaredSize = Number(fileItem.len);
    files.push({
      name:
        nonEmptyString(fileItem.file_name) ??
        (files.length === 0 ? 'file' : `file-${files.length + 1}`),
      ...(Number.isFinite(declaredSize) && declaredSize >= 0 ? { size: declaredSize } : {}),
      load: async ({ signal, maxBytes } = {}) => {
        signal?.throwIfAborted();
        const key = parseWeixinImageAesKey(fileItem);
        const url = weixinImageDownloadUrl(fileItem.media);
        const ciphertext = await fetchWeixinCiphertext(fetchImpl, url, {
          signal,
          maxBytes: maxBytes !== undefined ? maxBytes + 16 : undefined,
        });
        return decryptWeixinImage(ciphertext, key);
      },
    });
  }
  return files;
}

/** Convert native iLink video items into lazily downloaded, decrypted video references. */
export function extractWeixinVideos(
  message: WeixinMessage | null | undefined,
  { fetchImpl = fetch }: { fetchImpl?: typeof fetch } = {},
): WeixinInboundVideo[] {
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');
  const videos: WeixinInboundVideo[] = [];
  for (const item of message?.item_list ?? []) {
    const videoItem = item?.video_item;
    if (!videoItem || typeof videoItem !== 'object') continue;
    const media = asRecord(videoItem.media);
    if (!nonEmptyString(media.encrypt_query_param) && !nonEmptyString(media.full_url)) continue;
    const declaredSize = Number(videoItem.video_size ?? videoItem.len);
    videos.push({
      name:
        nonEmptyString(videoItem.file_name) ??
        (videos.length === 0 ? 'video' : `video-${videos.length + 1}`),
      ...(Number.isFinite(declaredSize) && declaredSize >= 0 ? { size: declaredSize } : {}),
      load: async ({ signal, maxBytes } = {}) => {
        signal?.throwIfAborted();
        const key = parseWeixinImageAesKey(videoItem);
        const url = weixinImageDownloadUrl(videoItem.media);
        const ciphertext = await fetchWeixinCiphertext(fetchImpl, url, {
          signal,
          maxBytes: maxBytes !== undefined ? maxBytes + 16 : undefined,
        });
        return decryptWeixinImage(ciphertext, key);
      },
    });
  }
  return videos;
}

/** Convert native iLink voice items into lazily downloaded, decrypted audio references. */
export function extractWeixinVoices(
  message: WeixinMessage | null | undefined,
  { fetchImpl = fetch }: { fetchImpl?: typeof fetch } = {},
): WeixinInboundVoice[] {
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');
  const voices: WeixinInboundVoice[] = [];
  for (const item of message?.item_list ?? []) {
    const voiceItem = item?.voice_item;
    if (!voiceItem || typeof voiceItem !== 'object') continue;
    const media = asRecord(voiceItem.media);
    if (!nonEmptyString(media.encrypt_query_param) && !nonEmptyString(media.full_url)) continue;
    const transcript = nonEmptyString(voiceItem.text) ?? undefined;
    const declaredSize = Number(voiceItem.size ?? voiceItem.len);
    voices.push({
      name: voices.length === 0 ? 'voice' : `voice-${voices.length + 1}`,
      ...(transcript ? { transcript } : {}),
      ...(Number.isFinite(declaredSize) && declaredSize >= 0 ? { size: declaredSize } : {}),
      load: async ({ signal, maxBytes } = {}) => {
        signal?.throwIfAborted();
        const key = parseWeixinImageAesKey(voiceItem);
        const url = weixinImageDownloadUrl(voiceItem.media);
        const ciphertext = await fetchWeixinCiphertext(fetchImpl, url, {
          signal,
          maxBytes: maxBytes !== undefined ? maxBytes + 16 : undefined,
        });
        return decryptWeixinImage(ciphertext, key);
      },
    });
  }
  return voices;
}

function isWeixinHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.$/, '');
  return (
    normalized === 'weixin.qq.com' ||
    normalized.endsWith('.weixin.qq.com') ||
    normalized === 'wechat.com' ||
    normalized.endsWith('.wechat.com')
  );
}

export function normalizeWeixinApiBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new WeixinApiError('invalid-base-url', '微信服务返回了无效的连接地址。');
  }
  if (
    url.protocol !== 'https:' ||
    !isWeixinHost(url.hostname) ||
    (url.port !== '' && url.port !== '443')
  ) {
    throw new WeixinApiError('untrusted-base-url', '微信服务返回了不受信任的连接地址。');
  }
  url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url.toString();
}

export function normalizeWeixinQrUrl(value: string): string {
  const text = nonEmptyString(value);
  if (!text) throw new WeixinApiError('invalid-qr', '微信服务没有返回扫码地址。');
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new WeixinApiError('invalid-qr', '微信服务返回了无效的扫码地址。');
  }
  if (
    url.protocol !== 'https:' ||
    !isWeixinHost(url.hostname) ||
    (url.port && url.port !== '443') ||
    url.username ||
    url.password
  ) {
    throw new WeixinApiError('untrusted-qr', '微信服务返回了不受信任的扫码地址。');
  }
  return url.toString();
}

function commonHeaders(): Record<string, string> {
  return {
    'iLink-App-Id': ILINK_APP_ID,
    'iLink-App-ClientVersion': ILINK_CLIENT_VERSION_STRING,
  };
}

function authenticatedHeaders(token?: string): Record<string, string> {
  const headers: Record<string, string> = {
    ...commonHeaders(),
    'content-type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    'X-WECHAT-UIN': Buffer.from(String(randomBytes(4).readUInt32BE(0)), 'utf8').toString('base64'),
  };
  if (nonEmptyString(token)) headers.Authorization = `Bearer ${String(token).trim()}`;
  return headers;
}

function baseInfo(): Record<string, string> {
  return {
    channel_version: WEIXIN_PROTOCOL_VERSION,
    bot_agent: 'agy-bot/0.1.0',
  };
}

export function trustedWeixinCdnUploadUrl(value: string | URL): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new WeixinApiError('invalid-upload-url', '微信服务返回了无效的文件上传地址。');
  }
  if (
    url.protocol !== 'https:' ||
    url.hostname !== WEIXIN_CDN_HOST ||
    (url.port && url.port !== '443') ||
    url.pathname !== '/c2c/upload' ||
    url.username ||
    url.password
  ) {
    throw new WeixinApiError('untrusted-upload-url', '微信服务返回了不受信任的文件上传地址。');
  }
  url.hash = '';
  return url;
}

function weixinCdnUploadUrl(response: unknown, fileKey: string): URL {
  const record = asRecord(response);
  const fullUrl = nonEmptyString(record.upload_full_url);
  if (fullUrl) return trustedWeixinCdnUploadUrl(fullUrl);
  const uploadParam = nonEmptyString(record.upload_param);
  if (!uploadParam) {
    throw new WeixinApiError('missing-upload-url', '微信服务没有返回文件上传地址。');
  }
  const url = new URL(`${WEIXIN_CDN_BASE_URL}/upload`);
  url.searchParams.set('encrypted_query_param', uploadParam);
  url.searchParams.set('filekey', fileKey);
  return trustedWeixinCdnUploadUrl(url);
}

async function* encryptWeixinUpload(
  bytes: Buffer,
  key: Buffer,
  { signal, onProgress }: { signal: AbortSignal; onProgress: () => void },
): AsyncGenerator<Buffer> {
  const cipher = createCipheriv('aes-128-ecb', key, null);
  for (let offset = 0; offset < bytes.byteLength; offset += WEIXIN_CDN_UPLOAD_CHUNK_BYTES) {
    signal.throwIfAborted();
    const chunk = cipher.update(bytes.subarray(offset, offset + WEIXIN_CDN_UPLOAD_CHUNK_BYTES));
    onProgress();
    if (chunk.byteLength) yield chunk;
  }
  signal.throwIfAborted();
  onProgress();
  yield cipher.final();
}

async function uploadWeixinCdn(
  fetchImpl: typeof fetch,
  url: URL,
  bytes: Buffer,
  key: Buffer,
  { signal }: { signal?: AbortSignal } = {},
): Promise<string> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= WEIXIN_CDN_UPLOAD_RETRIES; attempt += 1) {
    signal?.throwIfAborted();
    const idleController = new AbortController();
    const uploadSignal = signal
      ? AbortSignal.any([signal, idleController.signal])
      : idleController.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let active = true;
    const onProgress = () => {
      if (!active) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(
        () =>
          idleController.abort(
            new WeixinApiError('upload-timeout', '微信文件上传长时间没有进展，已超时。'),
          ),
        WEIXIN_CDN_UPLOAD_IDLE_TIMEOUT_MS,
      );
    };
    const body = encryptWeixinUpload(bytes, key, { signal: uploadSignal, onProgress });
    let response: Response | undefined;
    onProgress();
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(aesEcbPaddedSize(bytes.byteLength)),
        },
        body: body as unknown as BodyInit,
        duplex: 'half',
        signal: uploadSignal,
        redirect: 'error',
      } as RequestInit & { duplex: 'half' });
      uploadSignal.throwIfAborted();
      if (response.status >= 400 && response.status < 500) {
        throw new WeixinApiError(
          'upload-rejected',
          `微信文件上传被拒绝（HTTP ${response.status}）。`,
          { status: response.status },
        );
      }
      if (response.status !== 200) {
        throw new WeixinApiError(
          'upload-failed',
          `微信文件上传失败（HTTP ${response.status}）。`,
          { status: response.status },
        );
      }
      const downloadParam = nonEmptyString(response.headers.get('x-encrypted-param'));
      if (!downloadParam) {
        throw new WeixinApiError('invalid-upload-response', '微信文件上传响应缺少下载参数。');
      }
      return downloadParam;
    } catch (error) {
      if (signal?.aborted) throw abortError(signal);
      let effectiveError = error;
      if (idleController.signal.aborted) effectiveError = idleController.signal.reason;
      if (
        effectiveError instanceof WeixinApiError &&
        (effectiveError.code === 'upload-rejected' ||
          (effectiveError.status !== undefined && effectiveError.status < 500))
      ) {
        throw effectiveError;
      }
      lastError = effectiveError;
    } finally {
      active = false;
      if (timer) clearTimeout(timer);
      await body.return(undefined).catch(() => undefined);
      await response?.body?.cancel?.().catch(() => undefined);
    }
  }
  if (lastError instanceof WeixinApiError) throw lastError;
  throw new WeixinApiError('upload-failed', '微信文件上传失败。', { cause: lastError });
}

function abortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  return new DOMException('The operation was aborted', 'AbortError');
}

async function delayWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw abortError(signal);
  await new Promise<void>((resolve, reject) => {
    if (ms <= 0) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(abortError(signal));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

interface RequestJsonOptions {
  method: 'GET' | 'POST';
  baseUrl: string;
  endpoint: string;
  body?: unknown;
  token?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  authenticated?: boolean;
}

async function requestJson(
  fetchImpl: typeof fetch,
  {
    method,
    baseUrl,
    endpoint,
    body,
    token,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal,
    authenticated = true,
  }: RequestJsonOptions,
): Promise<unknown> {
  const trustedBase = normalizeWeixinApiBaseUrl(baseUrl);
  const url = new URL(endpoint, trustedBase);
  if (!isWeixinHost(url.hostname)) {
    throw new WeixinApiError('untrusted-endpoint', '拒绝访问不受信任的微信服务地址。');
  }

  const controller = new AbortController();
  const startedAt = Date.now();
  let timedOut = false;
  const onAbort = () => controller.abort(signal?.reason);
  if (signal?.aborted) throw abortError(signal);
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs)
      : null;

  try {
    const response = await fetchImpl(url, {
      method,
      headers: authenticated ? authenticatedHeaders(token) : commonHeaders(),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: controller.signal,
      redirect: 'manual',
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel?.().catch(() => undefined);
      throw new WeixinApiError(
        'redirect-rejected',
        `微信服务返回了不受信任的重定向响应（HTTP ${response.status}）。`,
        { status: response.status },
      );
    }
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => undefined);
      throw new WeixinApiError(
        'http-error',
        `微信服务请求失败（HTTP ${response.status}）。`,
        { status: response.status },
      );
    }
    try {
      return (await response.json()) as unknown;
    } catch (error) {
      throw new WeixinApiError('invalid-response', '微信服务返回了无法解析的响应。', {
        cause: error,
      });
    }
  } catch (error) {
    if (signal?.aborted) throw abortError(signal);
    let failure: WeixinApiError;
    if (timedOut) {
      failure = new WeixinApiError('timeout', '微信服务请求超时。', { cause: error });
    } else if (error instanceof WeixinApiError) {
      failure = error;
    } else {
      failure = new WeixinApiError('network-error', '暂时无法访问微信服务。', { cause: error });
    }
    failure.durationMs = Date.now() - startedAt;
    failure.timeoutMs = timeoutMs;
    throw failure;
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

// iLink does not deduplicate outbound messages by client_id. Only a network-level
// failure (no HTTP response observed) is retried; timeout/http-error/send-rejected
// may already have reached the user and must never be retried. Every attempt of the
// same chunk reuses the same client_id.
async function requestTextSend(
  fetchImpl: typeof fetch,
  createRequest: () => RequestJsonOptions,
  { signal }: { signal?: AbortSignal },
): Promise<unknown> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await requestJson(fetchImpl, createRequest());
    } catch (error) {
      const retryDelayMs = WEIXIN_TEXT_SEND_RETRY_DELAYS_MS[attempt];
      if (
        retryDelayMs === undefined ||
        (error as WeixinApiError | null)?.code !== 'network-error' ||
        signal?.aborted
      ) {
        throw error;
      }
      await delayWithSignal(retryDelayMs, signal);
      signal?.throwIfAborted?.();
    }
  }
}

function validateLoginResponse(value: unknown): WeixinLoginPollResponse {
  const record = asRecord(value);
  if (!LOGIN_STATUSES.has(String(record.status))) {
    throw new WeixinApiError('invalid-login-status', '微信服务返回了无法识别的扫码状态。');
  }
  return record as WeixinLoginPollResponse;
}

function staleTokenError(): WeixinApiError {
  return new WeixinApiError(
    'stale-token',
    '微信登录凭据已失效（-14），请重新执行终端扫码绑定',
    { providerCode: '-14' },
  );
}

export function createWeixinApi({
  fetchImpl = fetch,
  uploadFetchImpl = fetchImpl,
}: { fetchImpl?: typeof fetch; uploadFetchImpl?: typeof fetch } = {}): WeixinApi {
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');
  if (typeof uploadFetchImpl !== 'function') {
    throw new TypeError('uploadFetchImpl must be a function');
  }

  async function sendArtifact(
    {
      baseUrl,
      token,
      toUserId,
      file,
      contextToken,
      runId,
      signal,
    }: {
      baseUrl: string;
      token: string;
      toUserId: string;
      file: WeixinOutboundFile;
      contextToken?: string;
      runId?: string;
      signal?: AbortSignal;
    },
    { mediaType, createItem }: {
      mediaType: 1 | 2 | 3;
      createItem: (input: {
        file: WeixinOutboundFile;
        media: Record<string, unknown>;
        ciphertextSize: number;
      }) => Record<string, unknown>;
    },
  ): Promise<{ messageId: string }> {
    const recipient = nonEmptyString(toUserId);
    if (
      !recipient ||
      !file ||
      typeof file !== 'object' ||
      typeof file.fileName !== 'string' ||
      !file.fileName ||
      !Buffer.isBuffer(file.bytes)
    ) {
      throw new TypeError('toUserId and a file are required');
    }
    signal?.throwIfAborted();
    const fileKey = randomBytes(16).toString('hex');
    const aesKey = randomBytes(16);
    const rawMd5 = createHash('md5').update(file.bytes).digest('hex');
    let upload: unknown;
    try {
      upload = await requestJson(fetchImpl, {
        method: 'POST',
        baseUrl,
        endpoint: 'ilink/bot/getuploadurl',
        token,
        signal,
        body: {
          filekey: fileKey,
          media_type: mediaType,
          to_user_id: recipient,
          rawsize: file.bytes.byteLength,
          rawfilemd5: rawMd5,
          filesize: aesEcbPaddedSize(file.bytes.byteLength),
          no_need_thumb: true,
          aeskey: aesKey.toString('hex'),
          base_info: baseInfo(),
        },
      });
    } catch (error) {
      if (signal?.aborted) throw abortError(signal);
      const status = Number((error as { status?: number } | null)?.status);
      const fallback =
        (error as { code?: string } | null)?.code === 'http-error' &&
        status >= 400 &&
        status < 500
          ? 'artifact-provider-rejected'
          : 'artifact-provider-failed';
      throw weixinArtifactError(error, { fallback });
    }
    const uploadRejection = rejectedProviderResponse(upload);
    if (uploadRejection) {
      if (uploadRejection === '-14') throw staleTokenError();
      throw weixinArtifactError(
        new WeixinApiError('upload-url-rejected', '微信服务拒绝了文件上传请求。', {
          providerCode: uploadRejection,
        }),
      );
    }
    const uploadUrl = weixinCdnUploadUrl(upload, fileKey);
    const ciphertextSize = aesEcbPaddedSize(file.bytes.byteLength);
    let downloadParam: string;
    try {
      downloadParam = await uploadWeixinCdn(uploadFetchImpl, uploadUrl, file.bytes, aesKey, {
        signal,
      });
    } catch (error) {
      if (signal?.aborted) throw abortError(signal);
      const status = Number((error as { status?: number } | null)?.status);
      const fallback =
        (error as { code?: string } | null)?.code === 'upload-rejected' ||
        (status >= 400 && status < 500)
          ? 'artifact-provider-rejected'
          : 'artifact-provider-failed';
      throw weixinArtifactError(error, { fallback });
    }
    signal?.throwIfAborted();
    const deliverySeed =
      nonEmptyString(file.deliveryKey) ?? nonEmptyString(file.artifactId) ?? randomUUID();
    const clientIdSeed = mediaType === 3 ? deliverySeed : `${deliverySeed}\u0000${mediaType}`;
    const clientId = `agy-weixin-${createHash('sha256')
      .update(clientIdSeed)
      .digest('hex')
      .slice(0, 32)}`;
    const media = {
      encrypt_query_param: downloadParam,
      aes_key: Buffer.from(aesKey.toString('hex')).toString('base64'),
      encrypt_type: 1,
    };
    let response: unknown;
    try {
      response = await requestJson(fetchImpl, {
        method: 'POST',
        baseUrl,
        endpoint: 'ilink/bot/sendmessage',
        token,
        signal,
        body: {
          msg: {
            from_user_id: '',
            to_user_id: recipient,
            client_id: clientId,
            message_type: 2,
            message_state: 2,
            item_list: [createItem({ file, media, ciphertextSize })],
            ...(nonEmptyString(contextToken) ? { context_token: String(contextToken).trim() } : {}),
            ...(nonEmptyString(runId) ? { run_id: String(runId).trim() } : {}),
          },
          base_info: baseInfo(),
        },
      });
    } catch (error) {
      throw classifyWeixinFinalDeliveryError(error, signal);
    }
    const sendRejection = rejectedProviderResponse(response);
    if (sendRejection) {
      if (sendRejection === '-14') throw staleTokenError();
      throw weixinArtifactError(
        new WeixinApiError('send-rejected', '微信服务拒绝了文件消息。', {
          providerCode: sendRejection,
        }),
      );
    }
    return { messageId: clientId };
  }

  const apiImplementation: WeixinApi = {
    inboundImages(message: WeixinMessage): WeixinInboundImage[] {
      return extractWeixinImages(message, { fetchImpl });
    },

    inboundFiles(message: WeixinMessage): WeixinInboundFile[] {
      return extractWeixinFiles(message, { fetchImpl });
    },

    inboundVideos(message: WeixinMessage): WeixinInboundVideo[] {
      return extractWeixinVideos(message, { fetchImpl });
    },

    inboundVoices(message: WeixinMessage): WeixinInboundVoice[] {
      return extractWeixinVoices(message, { fetchImpl });
    },

    async beginLogin({
      localTokens = [],
      botType = DEFAULT_BOT_TYPE,
      signal,
    } = {}): Promise<WeixinLoginBeginResponse> {
      const tokens = [...new Set(localTokens.map(nonEmptyString).filter((t): t is string => Boolean(t)))].slice(
        -10,
      );
      const response = await requestJson(fetchImpl, {
        method: 'POST',
        baseUrl: WEIXIN_QR_BASE_URL,
        endpoint: `ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(botType)}`,
        body: { local_token_list: tokens },
        timeoutMs: 10_000,
        signal,
      });
      const record = asRecord(response);
      const qrcode = nonEmptyString(record.qrcode);
      const providerCode = rejectedProviderResponse(response, ['errcode', 'ret']);
      if (providerCode) {
        throw new WeixinApiError('qr-request-rejected', '微信服务拒绝了二维码申请。', {
          providerCode,
        });
      }
      if (!qrcode) {
        throw new WeixinApiError('invalid-qr', '微信服务没有返回二维码令牌。');
      }
      return {
        qrcode,
        qrcodeUrl: normalizeWeixinQrUrl(String(record.qrcode_img_content ?? '')),
      };
    },

    async pollLogin({
      qrcode,
      baseUrl = WEIXIN_QR_BASE_URL,
      verifyCode,
      signal,
    }): Promise<WeixinLoginPollResponse> {
      const qr = nonEmptyString(qrcode);
      if (!qr) throw new TypeError('qrcode is required');
      let endpoint = `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qr)}`;
      if (nonEmptyString(verifyCode)) {
        endpoint += `&verify_code=${encodeURIComponent(String(verifyCode).trim())}`;
      }
      const response = await requestJson(fetchImpl, {
        method: 'GET',
        baseUrl,
        endpoint,
        timeoutMs: DEFAULT_LONG_POLL_TIMEOUT_MS,
        signal,
        authenticated: false,
      });
      return validateLoginResponse(response);
    },

    async getUpdates({
      baseUrl,
      token,
      getUpdatesBuf = '',
      timeoutMs,
      signal,
    }): Promise<Record<string, unknown>> {
      try {
        const response = await requestJson(fetchImpl, {
          method: 'POST',
          baseUrl,
          endpoint: 'ilink/bot/getupdates',
          body: { get_updates_buf: getUpdatesBuf, base_info: baseInfo() },
          token,
          timeoutMs: timeoutMs ?? DEFAULT_LONG_POLL_TIMEOUT_MS,
          signal,
        });
        const providerCode = rejectedProviderResponse(response, ['errcode', 'ret']);
        if (providerCode) {
          if (providerCode === '-14') throw staleTokenError();
          throw new WeixinApiError('updates-rejected', '微信消息同步请求被拒绝。', {
            providerCode,
          });
        }
        return asRecord(response);
      } catch (error) {
        if (error instanceof WeixinApiError && error.code === 'timeout') {
          return { ret: 0, msgs: [], get_updates_buf: getUpdatesBuf };
        }
        throw error;
      }
    },

    async getConfig({
      baseUrl,
      token,
      toUserId,
      contextToken,
      signal,
    }): Promise<{ typingTicket: string | null }> {
      const recipient = nonEmptyString(toUserId);
      if (!recipient) throw new TypeError('toUserId is required');
      const response = await requestJson(fetchImpl, {
        method: 'POST',
        baseUrl,
        endpoint: 'ilink/bot/getconfig',
        token,
        signal,
        timeoutMs: 10_000,
        body: {
          ilink_user_id: recipient,
          ...(nonEmptyString(contextToken) ? { context_token: String(contextToken).trim() } : {}),
          base_info: baseInfo(),
        },
      });
      const providerCode = rejectedProviderResponse(response, ['ret', 'errcode']);
      if (providerCode) {
        if (providerCode === '-14') throw staleTokenError();
        throw new WeixinApiError('config-rejected', '微信服务拒绝了机器人配置请求。', {
          providerCode,
        });
      }
      const record = asRecord(response);
      return { typingTicket: nonEmptyString(record.typing_ticket) };
    },

    async sendTyping({
      baseUrl,
      token,
      toUserId,
      typingTicket,
      status,
      signal,
    }): Promise<boolean> {
      const recipient = nonEmptyString(toUserId);
      const ticket = nonEmptyString(typingTicket);
      if (!recipient || !ticket) throw new TypeError('toUserId and typingTicket are required');
      if (status !== 1 && status !== 2) throw new TypeError('typing status must be 1 or 2');
      const response = await requestJson(fetchImpl, {
        method: 'POST',
        baseUrl,
        endpoint: 'ilink/bot/sendtyping',
        token,
        signal,
        timeoutMs: DEFAULT_TYPING_TIMEOUT_MS,
        body: {
          ilink_user_id: recipient,
          typing_ticket: ticket,
          status,
          base_info: baseInfo(),
        },
      });
      const providerCode = rejectedProviderResponse(response, ['ret', 'errcode']);
      if (providerCode) {
        if (providerCode === '-14') throw staleTokenError();
        throw new WeixinApiError('typing-rejected', '微信服务拒绝了输入状态请求。', {
          providerCode,
        });
      }
      return true;
    },

    async sendText({
      baseUrl,
      token,
      toUserId,
      text,
      contextToken,
      runId,
      signal,
    }): Promise<Record<string, unknown> & { providerMessageIds: string[] }> {
      const recipient = nonEmptyString(toUserId);
      const content = nonEmptyString(text);
      if (!recipient || !content) throw new TypeError('toUserId and text are required');
      const clientId = `agy-weixin-${randomUUID()}`;
      const response = await requestTextSend(
        fetchImpl,
        () => ({
          method: 'POST',
          baseUrl,
          endpoint: 'ilink/bot/sendmessage',
          token,
          timeoutMs: DEFAULT_TEXT_SEND_TIMEOUT_MS,
          signal,
          body: {
            msg: {
              from_user_id: '',
              to_user_id: recipient,
              client_id: clientId,
              message_type: 2,
              message_state: 2,
              item_list: [{ type: 1, text_item: { text: content } }],
              ...(nonEmptyString(contextToken)
                ? { context_token: String(contextToken).trim() }
                : {}),
              ...(nonEmptyString(runId) ? { run_id: String(runId).trim() } : {}),
            },
            base_info: baseInfo(),
          },
        }),
        { signal },
      );
      const sendRejection = rejectedProviderResponse(response);
      if (sendRejection) {
        if (sendRejection === '-14') throw staleTokenError();
        throw new WeixinApiError('send-rejected', '微信服务拒绝了回复消息。', {
          providerCode: sendRejection,
        });
      }
      const record = asRecord(response);
      return {
        ...record,
        providerMessageIds: [clientId],
      };
    },

    async sendFile(request): Promise<{ messageId: string }> {
      return await sendArtifact(request, {
        mediaType: 3,
        createItem: ({ file, media }) => ({
          type: 4,
          file_item: {
            media,
            file_name: file.fileName,
            len: String(file.bytes.byteLength),
          },
        }),
      });
    },

    async sendImage(request): Promise<{ messageId: string }> {
      return await sendArtifact(request, {
        mediaType: 1,
        createItem: ({ media, ciphertextSize }) => ({
          type: 2,
          image_item: {
            media,
            mid_size: ciphertextSize,
          },
        }),
      });
    },

    async sendVideo(request): Promise<{ messageId: string }> {
      return await sendArtifact(request, {
        mediaType: 2,
        createItem: ({ media, ciphertextSize }) => ({
          type: 5,
          video_item: {
            media,
            video_size: ciphertextSize,
          },
        }),
      });
    },

    async notifyStart({ baseUrl, token, signal }): Promise<Record<string, unknown>> {
      const response = await requestJson(fetchImpl, {
        method: 'POST',
        baseUrl,
        endpoint: 'ilink/bot/msg/notifystart',
        token,
        signal,
        timeoutMs: 10_000,
        body: { base_info: baseInfo() },
      });
      const providerCode = rejectedProviderResponse(response, ['errcode', 'ret']);
      if (providerCode) {
        if (providerCode === '-14') throw staleTokenError();
        throw new WeixinApiError('start-rejected', '微信账号连接启动失败。', { providerCode });
      }
      return asRecord(response);
    },

    async notifyStop({ baseUrl, token, signal }): Promise<Record<string, unknown>> {
      const response = await requestJson(fetchImpl, {
        method: 'POST',
        baseUrl,
        endpoint: 'ilink/bot/msg/notifystop',
        token,
        signal,
        timeoutMs: 10_000,
        body: { base_info: baseInfo() },
      });
      const providerCode = rejectedProviderResponse(response, ['errcode', 'ret']);
      if (providerCode) {
        throw new WeixinApiError('stop-rejected', '微信服务未确认停止通知。', { providerCode });
      }
      return asRecord(response);
    },
  };
  return Object.freeze(apiImplementation);
}

export function extractWeixinText(message: WeixinMessage | null | undefined): string | null {
  for (const item of message?.item_list ?? []) {
    if (item?.type === 1 && typeof item.text_item?.text === 'string') {
      const text = item.text_item.text.trim();
      if (text) return text;
    }
    if (item?.type === 3 && typeof item.voice_item?.text === 'string') {
      const text = item.voice_item.text.trim();
      if (text) return text;
    }
  }
  return null;
}

function weixinReplyAttachment(item: Record<string, unknown> | null) {
  if (!item) return null;
  if (item.type === 2 || (item.image_item && typeof item.image_item === 'object')) {
    return { kind: 'image' as const };
  }
  if (item.type === 3 || (item.voice_item && typeof item.voice_item === 'object')) {
    return { kind: 'audio' as const };
  }
  if (item.type === 4 || (item.file_item && typeof item.file_item === 'object')) {
    const name = nonEmptyString(asRecord(item.file_item).file_name);
    return { kind: 'file' as const, ...(name ? { name } : {}) };
  }
  if (item.type === 5 || (item.video_item && typeof item.video_item === 'object')) {
    return { kind: 'video' as const };
  }
  return null;
}

function weixinQuotedText(item: Record<string, unknown> | null): string | null {
  if (!item) return null;
  const text = nonEmptyString(asRecord(item.text_item).text);
  if (text) return text;
  return nonEmptyString(asRecord(item.voice_item).text);
}

export interface WeixinReplyReferenceDetails {
  messageId: string | null;
  createTimeMs?: number | string | null;
  updateTimeMs?: number | string | null;
}

export interface WeixinReplyReference {
  messageId?: string;
  content?: string;
  attachments?: Array<Record<string, unknown>>;
  load?: (options?: { signal?: AbortSignal }) => Promise<unknown>;
  unavailableReason?: 'unsupported' | 'not-delivered';
}

/** Extract the one-level reply snapshot embedded in an inbound iLink message item. */
export function extractWeixinReplyReference(
  message: WeixinMessage | null | undefined,
  options: {
    resolveContent?: (details: WeixinReplyReferenceDetails) => string | null | undefined;
    loadContent?: (
      details: WeixinReplyReferenceDetails,
      options?: { signal?: AbortSignal },
    ) => Promise<unknown>;
  } = {},
): WeixinReplyReference | null {
  const container = (message?.item_list ?? []).find(
    (item) => item?.ref_msg && typeof item.ref_msg === 'object',
  );
  if (!container?.ref_msg) return null;
  const ref = container.ref_msg;
  const quotedItem =
    ref.message_item && typeof ref.message_item === 'object'
      ? (ref.message_item as Record<string, unknown>)
      : null;
  const quotedText = weixinQuotedText(quotedItem);
  let content = quotedText ?? nonEmptyString(ref.title);
  const attachment = weixinReplyAttachment(quotedItem);
  const messageId =
    quotedItem?.msg_id === undefined || quotedItem?.msg_id === null
      ? null
      : nonEmptyString(String(quotedItem.msg_id));
  const toScalar = (v: unknown): string | number | null =>
    typeof v === 'string' || typeof v === 'number' ? v : null;
  const referenceDetails: WeixinReplyReferenceDetails = {
    messageId,
    createTimeMs: toScalar(quotedItem?.create_time_ms ?? ref.create_time_ms),
    updateTimeMs: toScalar(quotedItem?.update_time_ms ?? ref.update_time_ms),
  };
  if (!content && !attachment && typeof options.resolveContent === 'function') {
    content = nonEmptyString(options.resolveContent(referenceDetails));
  }
  const load =
    !content && !attachment && typeof options.loadContent === 'function'
      ? (loadOptions?: { signal?: AbortSignal }) =>
          options.loadContent!(referenceDetails, loadOptions)
      : null;
  const knownType = quotedItem && [1, 2, 3, 4, 5, 8].includes(Number(quotedItem.type));
  return {
    ...(messageId ? { messageId } : {}),
    ...(content ? { content } : {}),
    ...(attachment ? { attachments: [attachment] } : {}),
    ...(load ? { load } : {}),
    ...(!content && !attachment && !load
      ? { unavailableReason: quotedItem && !knownType ? ('unsupported' as const) : ('not-delivered' as const) }
      : {}),
  };
}

/** Decode the millisecond timestamp carried by current 64-bit iLink message IDs. */
export function weixinMessageTimestampMs(
  messageId: string | number | null | undefined,
  { now = Date.now() }: { now?: number } = {},
): number | null {
  const value = messageId === undefined || messageId === null ? '' : String(messageId).trim();
  if (!/^\d{16,20}$/u.test(value)) return null;
  try {
    const timestampMs = Number(BigInt(value) >> WEIXIN_MESSAGE_ID_TIMESTAMP_SHIFT);
    if (
      !Number.isSafeInteger(timestampMs) ||
      timestampMs < WEIXIN_MESSAGE_ID_MIN_TIMESTAMP_MS ||
      timestampMs > now + WEIXIN_MESSAGE_ID_MAX_FUTURE_MS
    ) {
      return null;
    }
    return timestampMs;
  } catch {
    return null;
  }
}

export function weixinMessageId(message: WeixinMessage | null | undefined): string | null {
  if (message?.message_id !== undefined && message.message_id !== null) {
    return String(message.message_id);
  }
  return nonEmptyString(message?.client_id);
}
