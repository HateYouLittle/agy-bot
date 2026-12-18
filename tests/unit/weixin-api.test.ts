import { describe, expect, it, vi } from 'vitest';
import {
  aesEcbPaddedSize,
  createWeixinApi,
  decryptWeixinImage,
  encryptWeixinAesEcb,
  extractWeixinReplyReference,
  extractWeixinText,
  normalizeWeixinApiBaseUrl,
  normalizeWeixinQrUrl,
  parseWeixinImageAesKey,
  rejectedProviderResponse,
  trustedWeixinCdnUploadUrl,
  weixinImageDownloadUrl,
  weixinMessageId,
  weixinMessageTimestampMs,
  WeixinApiError,
} from '../../src/channels/weixin/weixin-api.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function readBody(init?: RequestInit): Promise<Record<string, unknown>> {
  return JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
}

describe('Weixin iLink API protocol', () => {
  it('sends common + auth headers, random X-WECHAT-UIN and base_info', async () => {
    const calls: Array<{ url: URL; init: RequestInit }> = [];
    const fetchMock = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof URL ? input : new URL(String(input));
      calls.push({ url, init: init ?? {} });
      return jsonResponse({ ret: 0 });
    }) as typeof fetch;

    const api = createWeixinApi({ fetchImpl: fetchMock });
    await api.sendText({
      baseUrl: 'https://ilinkai.weixin.qq.com/',
      token: 'secret-token',
      toUserId: 'wx-user-1',
      text: 'hello',
      contextToken: 'ctx-token-1',
    });
    await api.sendText({
      baseUrl: 'https://ilinkai.weixin.qq.com/',
      token: 'secret-token',
      toUserId: 'wx-user-1',
      text: 'hello again',
    });

    expect(calls).toHaveLength(2);
    const first = calls[0];
    expect(first.url.toString()).toBe('https://ilinkai.weixin.qq.com/ilink/bot/sendmessage');
    const headers = first.init.headers as Record<string, string>;
    expect(headers['iLink-App-Id']).toBe('bot');
    expect(headers['iLink-App-ClientVersion']).toBe('132102');
    expect(headers.AuthorizationType).toBe('ilink_bot_token');
    expect(headers.Authorization).toBe('Bearer secret-token');
    expect(headers['content-type']).toBe('application/json');
    const uin1 = Buffer.from(headers['X-WECHAT-UIN'], 'base64').toString('utf8');
    expect(uin1).toMatch(/^\d+$/);
    const headers2 = calls[1].init.headers as Record<string, string>;
    const uin2 = Buffer.from(headers2['X-WECHAT-UIN'], 'base64').toString('utf8');
    expect(uin2).toMatch(/^\d+$/);

    const body = await readBody(first.init);
    expect(body.base_info).toEqual({
      channel_version: '2.4.6',
      bot_agent: 'agy-bot/0.1.0',
    });
    const msg = body.msg as Record<string, unknown>;
    expect(msg.to_user_id).toBe('wx-user-1');
    expect(msg.context_token).toBe('ctx-token-1');
    expect(msg.message_type).toBe(2);
    expect(msg.message_state).toBe(2);
    expect(msg.item_list).toEqual([{ type: 1, text_item: { text: 'hello' } }]);
  });

  it('enforces API base URL, QR URL, CDN upload and download allowlists', () => {
    expect(normalizeWeixinApiBaseUrl('https://ilinkai.weixin.qq.com/')).toBe(
      'https://ilinkai.weixin.qq.com/',
    );
    expect(normalizeWeixinApiBaseUrl('https://api.weixin.qq.com:443/custom')).toBe(
      'https://api.weixin.qq.com/custom/',
    );
    expect(() => normalizeWeixinApiBaseUrl('http://ilinkai.weixin.qq.com/')).toThrow(WeixinApiError);
    expect(() => normalizeWeixinApiBaseUrl('https://evil.example.com/')).toThrow(WeixinApiError);
    expect(() => normalizeWeixinApiBaseUrl('https://api.weixin.qq.com:8443/')).toThrow(
      WeixinApiError,
    );

    expect(normalizeWeixinQrUrl('https://ilinkai.weixin.qq.com/qr?x=1')).toContain(
      'https://ilinkai.weixin.qq.com/qr?x=1',
    );
    expect(() => normalizeWeixinQrUrl('https://evil.example.com/qr')).toThrow(WeixinApiError);

    expect(
      trustedWeixinCdnUploadUrl(
        'https://novac2c.cdn.weixin.qq.com/c2c/upload?encrypted_query_param=x',
      ).hostname,
    ).toBe('novac2c.cdn.weixin.qq.com');
    expect(() =>
      trustedWeixinCdnUploadUrl('https://evil.example.com/c2c/upload'),
    ).toThrow(WeixinApiError);
    expect(() =>
      trustedWeixinCdnUploadUrl('https://novac2c.cdn.weixin.qq.com/other'),
    ).toThrow(WeixinApiError);
    expect(() =>
      trustedWeixinCdnUploadUrl('https://user:pass@novac2c.cdn.weixin.qq.com/c2c/upload'),
    ).toThrow(WeixinApiError);

    expect(
      weixinImageDownloadUrl({ encrypt_query_param: 'abc def' }),
    ).toBe('https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=abc%20def');
    expect(() =>
      weixinImageDownloadUrl({ full_url: 'https://evil.example.com/c2c/download' }),
    ).toThrow(WeixinApiError);
    expect(() =>
      weixinImageDownloadUrl({
        full_url: 'https://novac2c.cdn.weixin.qq.com/c2c/download?x=1',
      }),
    ).not.toThrow();
  });

  it('retries sendText only on network-error and reuses the same client_id', async () => {
    let calls = 0;
    const clientIds: string[] = [];
    const fetchMock = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls += 1;
      const body = await readBody(init);
      clientIds.push(String((body.msg as Record<string, unknown>).client_id));
      if (calls < 3) throw new TypeError('fetch failed');
      return jsonResponse({ ret: 0 });
    }) as typeof fetch;

    const api = createWeixinApi({ fetchImpl: fetchMock });
    const result = await api.sendText({
      baseUrl: 'https://ilinkai.weixin.qq.com/',
      token: 'token',
      toUserId: 'u1',
      text: 'retry me',
    });
    expect(calls).toBe(3);
    expect(new Set(clientIds).size).toBe(1);
    expect(result.providerMessageIds).toEqual([clientIds[0]]);
  });

  it('does not retry on http-error or send-rejected', async () => {
    let httpCalls = 0;
    const httpApi = createWeixinApi({
      fetchImpl: (async () => {
        httpCalls += 1;
        return new Response(null, { status: 500 });
      }) as typeof fetch,
    });
    await expect(
      httpApi.sendText({
        baseUrl: 'https://ilinkai.weixin.qq.com/',
        token: 'token',
        toUserId: 'u1',
        text: 'http fail',
      }),
    ).rejects.toMatchObject({ code: 'http-error', status: 500 });
    expect(httpCalls).toBe(1);

    let rejectedCalls = 0;
    const rejectedApi = createWeixinApi({
      fetchImpl: (async () => {
        rejectedCalls += 1;
        return jsonResponse({ ret: -1 });
      }) as typeof fetch,
    });
    await expect(
      rejectedApi.sendText({
        baseUrl: 'https://ilinkai.weixin.qq.com/',
        token: 'token',
        toUserId: 'u1',
        text: 'rejected',
      }),
    ).rejects.toMatchObject({ code: 'send-rejected', providerCode: '-1' });
    expect(rejectedCalls).toBe(1);
  });

  it('does not retry sendText when the request times out', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const fetchMock = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        calls += 1;
        return await new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) return;
          const fail = () => reject(new DOMException('Aborted', 'AbortError'));
          if (signal.aborted) fail();
          else signal.addEventListener('abort', fail, { once: true });
        });
      }) as typeof fetch;

      const api = createWeixinApi({ fetchImpl: fetchMock });
      const pending = api
        .sendText({
          baseUrl: 'https://ilinkai.weixin.qq.com/',
          token: 'token',
          toUserId: 'u1',
          text: 'timeout',
        })
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(15_000);
      const error = await pending;
      expect(error).toMatchObject({ code: 'timeout' });
      expect(calls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('maps business ret/errcode=-14 to stale-token, never HTTP 403', async () => {
    const staleStart = createWeixinApi({
      fetchImpl: (async () => jsonResponse({ ret: -14 })) as typeof fetch,
    });
    await expect(
      staleStart.notifyStart({
        baseUrl: 'https://ilinkai.weixin.qq.com/',
        token: 'token',
      }),
    ).rejects.toMatchObject({ code: 'stale-token', providerCode: '-14' });

    const staleUpdates = createWeixinApi({
      fetchImpl: (async () => jsonResponse({ errcode: -14 })) as typeof fetch,
    });
    await expect(
      staleUpdates.getUpdates({
        baseUrl: 'https://ilinkai.weixin.qq.com/',
        token: 'token',
      }),
    ).rejects.toMatchObject({ code: 'stale-token', providerCode: '-14' });

    const forbidden = createWeixinApi({
      fetchImpl: (async () => new Response(null, { status: 403 })) as typeof fetch,
    });
    const error = await forbidden
      .notifyStart({ baseUrl: 'https://ilinkai.weixin.qq.com/', token: 'token' })
      .catch((err: unknown) => err);
    expect(error).toMatchObject({ code: 'http-error', status: 403 });
    expect((error as WeixinApiError).code).not.toBe('stale-token');
  });

  it('implements AES-128-ECB roundtrip, key formats and PKCS#7 padded size', () => {
    const key = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
    const keyHex = key.toString('hex');
    expect(parseWeixinImageAesKey({ aeskey: keyHex }).equals(key)).toBe(true);
    expect(parseWeixinImageAesKey({ media: { aes_key: key.toString('base64') } }).equals(key)).toBe(
      true,
    );
    expect(
      parseWeixinImageAesKey({
        media: { aes_key: Buffer.from(keyHex).toString('base64') },
      }).equals(key),
    ).toBe(true);

    for (const size of [0, 1, 15, 16, 17, 31, 32, 33]) {
      expect(aesEcbPaddedSize(size)).toBe(Math.ceil((size + 1) / 16) * 16);
    }
    expect(aesEcbPaddedSize(16)).toBe(32);
    expect(aesEcbPaddedSize(0)).toBe(16);

    for (const plain of [
      Buffer.alloc(0),
      Buffer.from('hello'),
      Buffer.alloc(16, 7),
      Buffer.alloc(17, 9),
    ]) {
      const ciphertext = encryptWeixinAesEcb(plain, key);
      expect(ciphertext.length).toBe(aesEcbPaddedSize(plain.length));
      expect(decryptWeixinImage(ciphertext, key).equals(plain)).toBe(true);
    }
    expect(() => decryptWeixinImage(Buffer.alloc(3), key)).toThrow(WeixinApiError);
  });

  it('extracts text, voice transcription, reply reference, ids and timestamps', () => {
    expect(
      extractWeixinText({
        item_list: [{ type: 1, text_item: { text: '  hello  ' } }],
      }),
    ).toBe('hello');
    expect(
      extractWeixinText({
        item_list: [{ type: 3, voice_item: { text: '语音转写内容' } }],
      }),
    ).toBe('语音转写内容');
    expect(extractWeixinText({ item_list: [] })).toBeNull();

    const ref = extractWeixinReplyReference({
      item_list: [
        {
          type: 1,
          text_item: { text: 'reply' },
          ref_msg: {
            message_item: {
              type: 1,
              msg_id: '456',
              create_time_ms: 123,
              text_item: { text: 'quoted text' },
            },
          },
        },
      ],
    });
    expect(ref).toMatchObject({ messageId: '456', content: 'quoted text' });

    const resolved = extractWeixinReplyReference(
      {
        item_list: [
          {
            type: 1,
            text_item: { text: 'reply' },
            ref_msg: { message_item: { msg_id: '999' } },
          },
        ],
      },
      { resolveContent: () => 'resolved from outbound cache' },
    );
    expect(resolved?.content).toBe('resolved from outbound cache');

    const ts = Date.UTC(2025, 0, 1, 0, 0, 0);
    const composedId = ((BigInt(ts) << 22n) | 42n).toString();
    expect(weixinMessageTimestampMs(composedId, { now: ts + 1_000 })).toBe(ts);
    expect(weixinMessageTimestampMs('123', { now: ts })).toBeNull();
    expect(weixinMessageTimestampMs('not-a-number')).toBeNull();

    expect(weixinMessageId({ message_id: 12345 })).toBe('12345');
    expect(weixinMessageId({ client_id: 'client-1' })).toBe('client-1');

    expect(rejectedProviderResponse({ ret: 0, errcode: 0 })).toBeNull();
    expect(rejectedProviderResponse({ ret: -2 })).toBe('-2');
    expect(rejectedProviderResponse({ errcode: '-14' })).toBe('-14');
  });

  it('treats getUpdates timeout as an empty long-poll heart-beat', async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = (async (_input: RequestInfo | URL, init?: RequestInit) =>
        await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        })) as typeof fetch;
      const api = createWeixinApi({ fetchImpl: fetchMock });
      const pending = api.getUpdates({
        baseUrl: 'https://ilinkai.weixin.qq.com/',
        token: 'token',
        getUpdatesBuf: 'cursor-old',
        timeoutMs: 35_000,
      });
      await vi.advanceTimersByTimeAsync(35_000);
      await expect(pending).resolves.toEqual({
        ret: 0,
        msgs: [],
        get_updates_buf: 'cursor-old',
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
