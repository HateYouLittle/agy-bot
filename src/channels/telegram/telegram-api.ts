export interface TelegramUser {
  id: number;
  is_bot: boolean;
  first_name: string;
  last_name?: string;
  username?: string;
}

export interface TelegramChat {
  id: number;
  type: 'private' | 'group' | 'supergroup' | 'channel';
  title?: string;
  username?: string;
  first_name?: string;
  last_name?: string;
}

export interface TelegramMessageEntity {
  type: string;
  offset: number;
  length: number;
}

export interface TelegramPhotoSize {
  file_id: string;
  file_unique_id: string;
  width: number;
  height: number;
  file_size?: number;
}

export interface TelegramDocument {
  file_id: string;
  file_unique_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

export interface TelegramAudioOrVoice {
  file_id: string;
  file_unique_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
  duration?: number;
}

export interface TelegramMessage {
  message_id: number;
  message_thread_id?: number;
  from?: TelegramUser;
  chat: TelegramChat;
  date: number;
  text?: string;
  caption?: string;
  entities?: TelegramMessageEntity[];
  caption_entities?: TelegramMessageEntity[];
  reply_to_message?: TelegramMessage;
  photo?: TelegramPhotoSize[];
  document?: TelegramDocument;
  audio?: TelegramAudioOrVoice;
  voice?: TelegramAudioOrVoice;
  video?: TelegramAudioOrVoice;
}

export interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  data?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

export interface TelegramInlineKeyboardButton {
  text: string;
  callback_data: string;
}

export interface TelegramInlineKeyboardMarkup {
  inline_keyboard: TelegramInlineKeyboardButton[][];
}

export interface TelegramFileInfo {
  file_id: string;
  file_unique_id: string;
  file_size?: number;
  file_path?: string;
}

interface TelegramApiResponse<T> {
  ok: boolean;
  result?: T;
  error_code?: number;
  description?: string;
  parameters?: {
    retry_after?: number;
  };
}

export class TelegramApiError extends Error {
  constructor(
    public readonly method: string,
    public readonly errorCode: number | undefined,
    public readonly description: string,
    public readonly retryAfterSeconds?: number,
  ) {
    super(`Telegram API ${method} failed (${errorCode ?? 'unknown'}): ${description}`);
    this.name = 'TelegramApiError';
  }
}

export type FetchLike = typeof fetch;

export interface TelegramApiClientOptions {
  botToken: string;
  apiBaseUrl?: string;
  fetchImpl?: FetchLike;
}

const DEFAULT_API_TIMEOUT_MS = 30_000;
const DEFAULT_MEDIA_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;

function buildTimeoutSignal(timeoutMs: number, externalSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return externalSignal ? AbortSignal.any([externalSignal, timeoutSignal]) : timeoutSignal;
}

function parseRetryAfterHeader(resp: Response): number | undefined {
  const raw = resp.headers?.get?.('retry-after');
  if (!raw) return undefined;
  const secs = Number(raw.trim());
  if (Number.isFinite(secs) && secs > 0) return secs;
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) {
    const diffSec = Math.ceil((dateMs - Date.now()) / 1000);
    if (diffSec > 0) return diffSec;
  }
  return undefined;
}

export function stripTelegramHtml(html: string): string {
  return html
    .replace(/<[^>]+>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

export class TelegramApiClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;

  constructor(private readonly options: TelegramApiClientOptions) {
    this.baseUrl = (options.apiBaseUrl ?? 'https://api.telegram.org').replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private endpoint(method: string): string {
    return `${this.baseUrl}/bot${this.options.botToken}/${method}`;
  }

  private redactToken(text: string): string {
    const token = this.options.botToken;
    if (!token) return text;
    return text.split(token).join('[REDACTED]');
  }

  private wrapError(method: string, err: unknown): Error {
    if (err instanceof TelegramApiError) return err;
    if (err instanceof Error) {
      const sanitized = this.redactToken(err.message);
      if (sanitized !== err.message) {
        const wrapped = new Error(sanitized);
        wrapped.name = err.name;
        return wrapped;
      }
      return err;
    }
    return new Error(`Telegram ${method} failed: ${this.redactToken(String(err))}`);
  }

  private async parseResponse<T>(method: string, resp: Response): Promise<T> {
    const rawText = await resp.text();
    let data: TelegramApiResponse<T> | null = null;
    if (rawText) {
      try {
        const parsed = JSON.parse(rawText) as unknown;
        if (parsed && typeof parsed === 'object') {
          data = parsed as TelegramApiResponse<T>;
        }
      } catch {
        data = null;
      }
    }

    if (!data) {
      const snippet = this.redactToken(rawText.replace(/\s+/g, ' ').trim().slice(0, 200));
      throw new TelegramApiError(
        method,
        resp.status || undefined,
        snippet || resp.statusText || `HTTP ${resp.status}`,
        parseRetryAfterHeader(resp),
      );
    }

    if (!data.ok || data.result === undefined) {
      throw new TelegramApiError(
        method,
        data.error_code ?? (resp.status || undefined),
        this.redactToken(data.description ?? (resp.statusText || `HTTP ${resp.status}`)),
        data.parameters?.retry_after ?? parseRetryAfterHeader(resp),
      );
    }

    return data.result;
  }

  async call<T>(
    method: string,
    payload?: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs = DEFAULT_API_TIMEOUT_MS,
  ): Promise<T> {
    const effectiveSignal = buildTimeoutSignal(timeoutMs, signal);
    try {
      const resp = await this.fetchImpl(this.endpoint(method), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: payload ? JSON.stringify(payload) : '{}',
        signal: effectiveSignal,
      });
      return await this.parseResponse<T>(method, resp);
    } catch (err) {
      throw this.wrapError(method, err);
    }
  }

  async getMe(signal?: AbortSignal): Promise<TelegramUser> {
    return await this.call<TelegramUser>('getMe', undefined, signal);
  }

  async getUpdates(
    params: {
      offset?: number;
      timeout?: number;
      limit?: number;
      allowed_updates?: string[];
    },
    signal?: AbortSignal,
  ): Promise<TelegramUpdate[]> {
    const pollSec =
      typeof params.timeout === 'number' && Number.isFinite(params.timeout) && params.timeout >= 0
        ? params.timeout
        : 0;
    const timeoutMs = (pollSec + 15) * 1000;
    return await this.call<TelegramUpdate[]>('getUpdates', params, signal, timeoutMs);
  }

  async sendMessage(params: {
    chat_id: string | number;
    text: string;
    parse_mode?: 'HTML';
    message_thread_id?: number;
    reply_to_message_id?: number;
    reply_markup?: TelegramInlineKeyboardMarkup;
    disable_web_page_preview?: boolean;
  }): Promise<TelegramMessage> {
    try {
      return await this.call<TelegramMessage>('sendMessage', params);
    } catch (err) {
      // Fallback to plain text if Telegram rejects HTML entities
      if (
        params.parse_mode &&
        err instanceof TelegramApiError &&
        err.errorCode === 400 &&
        /parse|entities|tag/i.test(err.description)
      ) {
        const { parse_mode: _ignored, ...plainParams } = params;
        return await this.call<TelegramMessage>('sendMessage', {
          ...plainParams,
          text: stripTelegramHtml(plainParams.text),
        });
      }
      throw err;
    }
  }

  async editMessageText(params: {
    chat_id: string | number;
    message_id: number;
    text: string;
    parse_mode?: 'HTML';
    reply_markup?: TelegramInlineKeyboardMarkup;
    disable_web_page_preview?: boolean;
  }): Promise<TelegramMessage | boolean> {
    try {
      return await this.call<TelegramMessage | boolean>('editMessageText', params);
    } catch (err) {
      if (
        err instanceof TelegramApiError &&
        err.errorCode === 400 &&
        /message is not modified/i.test(err.description)
      ) {
        return true;
      }
      if (
        params.parse_mode &&
        err instanceof TelegramApiError &&
        err.errorCode === 400 &&
        /parse|entities|tag/i.test(err.description)
      ) {
        const { parse_mode: _ignored, ...plainParams } = params;
        return await this.call<TelegramMessage | boolean>('editMessageText', {
          ...plainParams,
          text: stripTelegramHtml(plainParams.text),
        });
      }
      throw err;
    }
  }

  async answerCallbackQuery(params: {
    callback_query_id: string;
    text?: string;
    show_alert?: boolean;
  }): Promise<boolean> {
    return await this.call<boolean>('answerCallbackQuery', params);
  }

  async sendChatAction(params: {
    chat_id: string | number;
    action: 'typing' | 'upload_photo' | 'upload_document';
    message_thread_id?: number;
  }): Promise<boolean> {
    return await this.call<boolean>('sendChatAction', params);
  }

  async setMyCommands(commands: Array<{ command: string; description: string }>): Promise<boolean> {
    return await this.call<boolean>('setMyCommands', { commands });
  }

  async getFile(fileId: string, signal?: AbortSignal): Promise<TelegramFileInfo> {
    return await this.call<TelegramFileInfo>('getFile', { file_id: fileId }, signal);
  }

  async downloadFile(
    filePath: string,
    signal?: AbortSignal,
    maxBytes = DEFAULT_MAX_DOWNLOAD_BYTES,
  ): Promise<Buffer> {
    const cleanPath = filePath.replace(/^\/+/, '');
    if (
      !cleanPath ||
      cleanPath.includes('..') ||
      cleanPath.includes('?') ||
      cleanPath.includes('#') ||
      cleanPath.includes('\\') ||
      /[\x00-\x1f\x7f]/.test(cleanPath)
    ) {
      throw new TelegramApiError('downloadFile', 400, 'Invalid Telegram file_path');
    }

    const url = `${this.baseUrl}/file/bot${this.options.botToken}/${cleanPath}`;
    const effectiveSignal = buildTimeoutSignal(DEFAULT_MEDIA_TIMEOUT_MS, signal);

    let resp: Response;
    try {
      resp = await this.fetchImpl(url, { method: 'GET', signal: effectiveSignal });
    } catch (err) {
      throw this.wrapError('downloadFile', err);
    }

    if (!resp.ok) {
      await resp.body?.cancel?.().catch(() => undefined);
      throw new TelegramApiError(
        'downloadFile',
        resp.status,
        resp.statusText || `HTTP ${resp.status}`,
        parseRetryAfterHeader(resp),
      );
    }

    const contentLengthHeader = resp.headers?.get?.('content-length');
    if (contentLengthHeader) {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > maxBytes) {
        await resp.body?.cancel?.().catch(() => undefined);
        throw new TelegramApiError(
          'downloadFile',
          413,
          `File size ${declared} bytes exceeds maximum allowed ${maxBytes} bytes`,
        );
      }
    }

    if (!resp.body || typeof resp.body.getReader !== 'function') {
      try {
        const arr = await resp.arrayBuffer();
        if (arr.byteLength > maxBytes) {
          throw new TelegramApiError(
            'downloadFile',
            413,
            `File size ${arr.byteLength} bytes exceeds maximum allowed ${maxBytes} bytes`,
          );
        }
        return Buffer.from(arr);
      } catch (err) {
        throw this.wrapError('downloadFile', err);
      }
    }

    const reader = resp.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new TelegramApiError(
            'downloadFile',
            413,
            `File size exceeds maximum allowed ${maxBytes} bytes`,
          );
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
      return Buffer.concat(chunks, total);
    } catch (err) {
      await reader.cancel().catch(() => undefined);
      throw this.wrapError('downloadFile', err);
    }
  }

  async sendMultipartFile(
    method: 'sendPhoto' | 'sendDocument',
    fieldName: 'photo' | 'document',
    params: {
      chat_id: string | number;
      fileName: string;
      buffer: Buffer;
      mimeType?: string;
      caption?: string;
      message_thread_id?: number;
      reply_to_message_id?: number;
    },
    signal?: AbortSignal,
  ): Promise<TelegramMessage> {
    const form = new FormData();
    form.set('chat_id', String(params.chat_id));
    if (params.caption) {
      form.set('caption', params.caption.slice(0, 1024));
    }
    if (params.message_thread_id !== undefined) {
      form.set('message_thread_id', String(params.message_thread_id));
    }
    if (params.reply_to_message_id !== undefined) {
      form.set('reply_to_message_id', String(params.reply_to_message_id));
    }
    const blob = new Blob([new Uint8Array(params.buffer)], {
      type: params.mimeType ?? 'application/octet-stream',
    });
    form.set(fieldName, blob, params.fileName);

    const effectiveSignal = buildTimeoutSignal(DEFAULT_MEDIA_TIMEOUT_MS, signal);
    try {
      const resp = await this.fetchImpl(this.endpoint(method), {
        method: 'POST',
        body: form,
        signal: effectiveSignal,
      });
      return await this.parseResponse<TelegramMessage>(method, resp);
    } catch (err) {
      throw this.wrapError(method, err);
    }
  }
}
