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

  async call<T>(
    method: string,
    payload?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T> {
    const resp = await this.fetchImpl(this.endpoint(method), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: payload ? JSON.stringify(payload) : '{}',
      signal,
    });

    const data = (await resp.json()) as TelegramApiResponse<T>;
    if (!data.ok || data.result === undefined) {
      throw new TelegramApiError(
        method,
        data.error_code ?? resp.status,
        data.description ?? resp.statusText,
        data.parameters?.retry_after,
      );
    }
    return data.result;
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
    return await this.call<TelegramUpdate[]>('getUpdates', params, signal);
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
        return await this.call<TelegramMessage>('sendMessage', plainParams);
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
        return await this.call<TelegramMessage | boolean>('editMessageText', plainParams);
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

  async downloadFile(filePath: string, signal?: AbortSignal): Promise<Buffer> {
    const cleanPath = filePath.replace(/^\/+/, '');
    const url = `${this.baseUrl}/file/bot${this.options.botToken}/${cleanPath}`;
    const resp = await this.fetchImpl(url, { method: 'GET', signal });
    if (!resp.ok) {
      throw new TelegramApiError('downloadFile', resp.status, resp.statusText);
    }
    const arr = await resp.arrayBuffer();
    return Buffer.from(arr);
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

    const resp = await this.fetchImpl(this.endpoint(method), {
      method: 'POST',
      body: form,
    });
    const data = (await resp.json()) as TelegramApiResponse<TelegramMessage>;
    if (!data.ok || !data.result) {
      throw new TelegramApiError(
        method,
        data.error_code ?? resp.status,
        data.description ?? resp.statusText,
        data.parameters?.retry_after,
      );
    }
    return data.result;
  }
}
