import { createDecipheriv } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BotRegistry } from '../../src/bots/bot-registry.js';
import { WeixinChannelAdapter } from '../../src/channels/weixin/weixin-adapter.js';
import {
  aesEcbPaddedSize,
  createWeixinApi,
  encryptWeixinAesEcb,
  type WeixinApi,
  type WeixinMessage,
} from '../../src/channels/weixin/weixin-api.js';
import {
  downloadWeixinInboundMedia,
  sendWeixinArtifact,
} from '../../src/channels/weixin/weixin-media.js';
import type { WeixinPoller } from '../../src/channels/weixin/weixin-poller.js';
import {
  deliverChunkedReply,
  WeixinPaginationStore,
  WeixinSendBudget,
} from '../../src/channels/weixin/weixin-render.js';
import { WeixinChannelStateStore } from '../../src/channels/weixin/weixin-state.js';
import { getBotPaths } from '../../src/config/paths.js';
import { WeixinChannelBindingSchema, type WeixinChannelBinding } from '../../src/config/schema.js';
import { EvolutionEngine } from '../../src/evolution/evolution-engine.js';
import { ProposalManager } from '../../src/evolution/proposal-manager.js';
import type { BotRuntimePool } from '../../src/runtime/bot-runtime-pool.js';
import { BusyTurnDispatcher } from '../../src/semantic/busy-dispatcher.js';
import type { ChannelAdapter } from '../../src/semantic/channel-adapter.js';
import { ChannelManager } from '../../src/semantic/channel-adapter.js';
import { CommandRouter, isBypassCommand } from '../../src/semantic/command-router.js';
import { SessionStore } from '../../src/semantic/session-store.js';
import type {
  CardActionEvent,
  DeliveryTarget,
  EvolutionProposalView,
  InboundMessage,
} from '../../src/semantic/types.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const TARGET: DeliveryTarget = {
  channelId: 'weixin-1',
  channelType: 'weixin',
  chatId: 'owner',
  chatType: 'p2p',
  chatKey: 'weixin-1:p2p:owner',
};

const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const WEBP_BYTES = Buffer.concat([
  Buffer.from('RIFF', 'ascii'),
  Buffer.from([0x10, 0x00, 0x00, 0x00]),
  Buffer.from('WEBP', 'ascii'),
  Buffer.from([0x00, 0x00]),
]);
const GIF_BYTES = Buffer.from('GIF89a', 'ascii');

function inboundMessage(
  senderId: string,
  text: string,
  extra: Partial<WeixinMessage> = {},
): WeixinMessage {
  return {
    message_id: `in-${Math.random().toString(36).slice(2)}`,
    from_user_id: senderId,
    message_type: 1,
    context_token: 'context-token',
    seq: 1,
    create_time_ms: Date.now(),
    item_list: [{ type: 1, text_item: { text } }],
    ...extra,
  };
}

interface MockApiState {
  api: WeixinApi;
  sendTextCalls: Array<{ toUserId: string; text: string; contextToken?: string }>;
  sendTypingCalls: Array<{ status: number; toUserId: string }>;
}

function createMockApi(): MockApiState {
  const state: MockApiState = {
    api: null as unknown as WeixinApi,
    sendTextCalls: [],
    sendTypingCalls: [],
  };
  let messageSeq = 0;
  state.api = {
    beginLogin: vi.fn(async () => ({
      qrcode: 'qr',
      qrcodeUrl: 'https://ilinkai.weixin.qq.com/qr',
    })),
    pollLogin: vi.fn(async () => ({ status: 'wait' as const })),
    notifyStart: vi.fn(async () => ({})),
    notifyStop: vi.fn(async () => ({})),
    getUpdates: vi.fn(async () => ({ ret: 0, msgs: [], get_updates_buf: '' })),
    getConfig: vi.fn(async () => ({ typingTicket: 'typing-ticket' })),
    sendTyping: vi.fn(async (req) => {
      state.sendTypingCalls.push({ status: req.status, toUserId: req.toUserId });
      return true;
    }),
    sendText: vi.fn(async (req) => {
      state.sendTextCalls.push({
        toUserId: req.toUserId,
        text: req.text,
        contextToken: req.contextToken,
      });
      messageSeq += 1;
      return { providerMessageIds: [`msg-${messageSeq}`] };
    }),
    sendImage: vi.fn(async () => ({ messageId: 'img-1' })),
    sendFile: vi.fn(async () => ({ messageId: 'file-1' })),
    inboundImages: vi.fn(() => []),
    inboundFiles: vi.fn(() => []),
  };
  return state;
}

async function createTestAdapter(options: {
  ux?: Partial<WeixinChannelBinding['ux']>;
  ownerUserId?: string;
} = {}) {
  const home = makeTempDir('agy-wx-phase2-');
  const binding = WeixinChannelBindingSchema.parse({
    id: 'weixin-1',
    type: 'weixin',
    enabled: true,
    accountId: 'bot@im.bot',
    ownerUserId: options.ownerUserId ?? 'owner',
    botToken: 'plain-token',
    baseUrl: 'https://ilinkai.weixin.qq.com/',
    access: {
      dmPolicy: 'allowlist',
      allowedUsers: ['owner'],
      groupPolicy: 'disabled',
      allowedGroups: [],
    },
    ux: {
      progress: options.ux?.progress ?? 'typing',
      maxChars: options.ux?.maxChars ?? 300,
      maxChunksPerTurn: options.ux?.maxChunksPerTurn ?? 3,
      sendBudget: options.ux?.sendBudget ?? 8,
    },
  });
  const state = new WeixinChannelStateStore(join(home, 'state.json'));
  const mock = createMockApi();
  const fakePoller = {
    start: async () => {},
    stop: async () => {},
    getStatus: () => ({ connected: true, state: 'connected', lastError: null }),
  } as unknown as WeixinPoller;
  const adapter = new WeixinChannelAdapter('bot-1', binding, {
    customHome: home,
    api: mock.api,
    stateStore: state,
    poller: fakePoller,
    onLog: () => {},
  });
  const handlers = {
    onMessage: vi.fn(async (_message: InboundMessage) => {}),
    onCardAction: vi.fn(async (_action: CardActionEvent) => ({})),
  };
  await adapter.start(handlers);
  return { adapter, binding, mock, handlers, state, home };
}

async function deliverInbound(
  adapter: WeixinChannelAdapter,
  message: WeixinMessage,
): Promise<void> {
  await (
    adapter as unknown as { handleInboundMessage(msg: WeixinMessage): Promise<void> }
  ).handleInboundMessage(message);
}

function proposalView(id: string): EvolutionProposalView {
  return {
    id,
    botId: 'bot-1',
    targetType: 'skill_create',
    targetName: `skill-${id}`,
    rationale: 'r',
    diffText: 'd',
    fullContent: 'c',
  };
}

describe('Weixin media module', () => {
  it('detects JPEG/PNG/WEBP/GIF magic bytes, avoids duplicate extensions and saves files', async () => {
    const home = makeTempDir('agy-wx-media-');
    const inboxDir = join(home, 'inbox');
    const api = {
      inboundImages: () => [
        { name: 'photo.jpg', load: async () => JPEG_BYTES },
        { name: 'diagram.png', load: async () => PNG_BYTES },
        { name: 'animation.webp', load: async () => WEBP_BYTES },
        { name: 'sticker', load: async () => GIF_BYTES },
      ],
      inboundFiles: () => [
        {
          name: 'report.pdf',
          size: 4,
          load: async () => Buffer.from('PDF!'),
        },
      ],
    } as unknown as WeixinApi;

    const result = await downloadWeixinInboundMedia(
      api,
      { item_list: [] } as WeixinMessage,
      TARGET,
      inboxDir,
    );
    expect(result.warnings).toEqual([]);
    const images = result.attachments.filter((item) => item.kind === 'image');
    expect(images.map((item) => item.fileName)).toEqual([
      'photo.jpg',
      'diagram.png',
      'animation.webp',
      'sticker.gif',
    ]);
    expect(images.map((item) => item.mimeType)).toEqual([
      'image/jpeg',
      'image/png',
      'image/webp',
      'image/gif',
    ]);
    for (const attachment of images) {
      expect(attachment.source).toBe('message');
      expect(attachment.localPath.startsWith(join(inboxDir, 'weixin-1_p2p_owner'))).toBe(true);
      expect(attachment.base64Data).toBeTruthy();
    }
    expect(readFileSync(images[0].localPath)).toEqual(JPEG_BYTES);

    const file = result.attachments.find((item) => item.kind === 'file');
    expect(file).toMatchObject({
      kind: 'file',
      fileName: 'report.pdf',
      source: 'message',
      mediaKind: 'file',
    });
    expect(readFileSync(file!.localPath, 'utf8')).toBe('PDF!');
  });

  it('collects warnings for oversized/failed attachments without aborting the message', async () => {
    const home = makeTempDir('agy-wx-media-');
    const api = {
      inboundImages: () => [
        {
          name: 'broken.png',
          load: async () => {
            throw new Error('download exploded');
          },
        },
        {
          name: 'huge.png',
          load: async () => Buffer.alloc(64),
        },
      ],
      inboundFiles: () => [
        {
          name: 'too-big.bin',
          size: 999,
          load: async () => Buffer.alloc(0),
        },
        {
          name: 'broken.bin',
          load: async () => {
            throw new Error('file decrypt failed');
          },
        },
      ],
    } as unknown as WeixinApi;

    const result = await downloadWeixinInboundMedia(
      api,
      { item_list: [] } as WeixinMessage,
      TARGET,
      join(home, 'inbox'),
      { maxBytes: 16 },
    );
    expect(result.attachments).toEqual([]);
    expect(result.warnings).toHaveLength(4);
    expect(result.warnings.some((w) => w.includes('图片 1 下载失败'))).toBe(true);
    expect(result.warnings.some((w) => w.includes('图片 2 下载失败'))).toBe(true);
    expect(result.warnings.some((w) => w.includes('文件 1 下载失败'))).toBe(true);
    expect(result.warnings.some((w) => w.includes('文件 2 下载失败'))).toBe(true);
  });

  it('encrypts outbound image/file uploads with AES-128-ECB, deducts budget and sends captions', async () => {
    const home = makeTempDir('agy-wx-outbound-');
    const imagePath = join(home, 'photo.png');
    const filePath = join(home, 'notes.txt');
    writeFileSync(imagePath, PNG_BYTES);
    writeFileSync(filePath, Buffer.from('hello notes'));

    const uploadParams: Array<Record<string, unknown>> = [];
    const uploadBodies: Array<{ ciphertext: Buffer; aesKeyHex: string; contentLength: string }> = [];
    const sentBodies: Array<Record<string, any>> = [];
    let latestAesKeyHex = '';

    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const parsed = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.includes('ilink/bot/getuploadurl')) {
        latestAesKeyHex = String(parsed.aeskey);
        uploadParams.push(parsed);
        return new Response(JSON.stringify({ ret: 0, upload_param: 'upload-token' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('ilink/bot/sendmessage')) {
        sentBodies.push(parsed);
        return new Response(JSON.stringify({ ret: 0 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const uploadFetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const chunks: Buffer[] = [];
      for await (const chunk of init!.body as AsyncIterable<Uint8Array>) {
        chunks.push(Buffer.from(chunk));
      }
      const headers = init!.headers as Record<string, string>;
      uploadBodies.push({
        ciphertext: Buffer.concat(chunks),
        aesKeyHex: latestAesKeyHex,
        contentLength: String(headers['content-length']),
      });
      return new Response(null, {
        status: 200,
        headers: { 'x-encrypted-param': 'download-token' },
      });
    }) as typeof fetch;

    const api = createWeixinApi({ fetchImpl, uploadFetchImpl });
    const outbound: Array<{ messageId: string; text: string; timestampMs: number }> = [];
    const state = {
      getContextToken: () => 'context-token',
      recordOutbound: async (messageId: string, text: string, timestampMs: number) => {
        outbound.push({ messageId, text, timestampMs });
      },
    };
    const budget = new WeixinSendBudget(8);
    budget.reset(TARGET.chatId, 8);

    await sendWeixinArtifact({
      api,
      baseUrl: 'https://ilinkai.weixin.qq.com/',
      token: 'secret-token',
      target: TARGET,
      artifact: {
        filePath: imagePath,
        fileName: 'photo.png',
        kind: 'image',
        caption: '图片说明',
      },
      state,
      budget,
    });

    expect(uploadParams[0].media_type).toBe(1);
    expect(uploadParams[0].filesize).toBe(aesEcbPaddedSize(PNG_BYTES.length));
    expect(uploadBodies[0].contentLength).toBe(String(aesEcbPaddedSize(PNG_BYTES.length)));
    const decipher = createDecipheriv(
      'aes-128-ecb',
      Buffer.from(uploadBodies[0].aesKeyHex, 'hex'),
      null,
    );
    const decrypted = Buffer.concat([
      decipher.update(uploadBodies[0].ciphertext),
      decipher.final(),
    ]);
    expect(decrypted).toEqual(PNG_BYTES);
    expect(sentBodies[0].msg.item_list[0]).toMatchObject({
      type: 2,
      image_item: {
        media: {
          encrypt_type: 1,
          aes_key: Buffer.from(uploadBodies[0].aesKeyHex).toString('base64'),
        },
      },
    });
    // Image + direct caption text both consume budget.
    expect(budget.remaining(TARGET.chatId)).toBe(6);
    expect(sentBodies[1].msg.item_list[0]).toMatchObject({
      type: 1,
      text_item: { text: '图片说明' },
    });
    expect(outbound.length).toBeGreaterThanOrEqual(2);

    const captionCallback = vi.fn(async () => undefined);
    await sendWeixinArtifact({
      api,
      baseUrl: 'https://ilinkai.weixin.qq.com/',
      token: 'secret-token',
      target: TARGET,
      artifact: {
        filePath: filePath,
        fileName: 'notes.txt',
        kind: 'file',
        caption: '文件说明',
      },
      state,
      budget,
      sendCaption: captionCallback,
    });
    expect(uploadParams[1].media_type).toBe(3);
    expect(uploadBodies[1].aesKeyHex).not.toBe(uploadBodies[0].aesKeyHex);
    expect(sentBodies.at(-1)!.msg.item_list[0]).toMatchObject({
      type: 4,
      file_item: {
        file_name: 'notes.txt',
        len: String(Buffer.byteLength('hello notes')),
      },
    });
    expect(captionCallback).toHaveBeenCalledWith('文件说明');
    expect(budget.remaining(TARGET.chatId)).toBe(5);
  });
});

describe('Weixin inbound voice, quotes and video', () => {
  it('uses voice_item.text for voice transcription', async () => {
    const { adapter, handlers } = await createTestAdapter();
    await deliverInbound(
      adapter,
      inboundMessage('owner', '', {
        item_list: [{ type: 3, voice_item: { text: '这是语音转写结果' } }],
      }),
    );
    expect(handlers.onMessage).toHaveBeenCalledTimes(1);
    expect(handlers.onMessage.mock.calls[0][0].text).toBe('这是语音转写结果');
  });

  it('restores quoted replies from ref_msg and recentOutbound by id/timestamp', async () => {
    const { adapter, handlers } = await createTestAdapter();
    await adapter.sendText(TARGET, '机器人先前的回复');
    const sentAt = Date.now();

    await deliverInbound(
      adapter,
      inboundMessage('owner', '直接引用', {
        item_list: [
          {
            type: 1,
            text_item: { text: '直接引用' },
            ref_msg: {
              message_item: { type: 1, msg_id: 'u-1', text_item: { text: '被引用的原文' } },
            },
          },
        ],
      }),
    );
    await deliverInbound(
      adapter,
      inboundMessage('owner', '按ID引用', {
        item_list: [
          {
            type: 1,
            text_item: { text: '按ID引用' },
            ref_msg: { message_item: { type: 1, msg_id: 'msg-1' } },
          },
        ],
      }),
    );
    await deliverInbound(
      adapter,
      inboundMessage('owner', '按时间引用', {
        item_list: [
          {
            type: 1,
            text_item: { text: '按时间引用' },
            ref_msg: {
              message_item: { type: 1, msg_id: 'external-id', create_time_ms: sentAt },
            },
          },
        ],
      }),
    );

    expect(handlers.onMessage).toHaveBeenCalledTimes(3);
    const direct = handlers.onMessage.mock.calls[0][0] as InboundMessage;
    expect(direct.quote).toMatchObject({ messageId: 'u-1', text: '被引用的原文' });
    const byId = handlers.onMessage.mock.calls[1][0] as InboundMessage;
    expect(byId.quote).toMatchObject({ messageId: 'msg-1', text: '机器人先前的回复' });
    expect(byId.isReplyToBot).toBe(true);
    const byTime = handlers.onMessage.mock.calls[2][0] as InboundMessage;
    expect(byTime.quote?.text).toBe('机器人先前的回复');
    expect(byTime.isReplyToBot).toBe(true);
  });

  it('replies politely to video messages with no downloadable media and records a warning', async () => {
    const { adapter, handlers } = await createTestAdapter();
    await deliverInbound(
      adapter,
      inboundMessage('owner', '', {
        item_list: [{ type: 5, video_item: { duration: 3000 } }],
      }),
    );
    expect(handlers.onMessage).toHaveBeenCalledTimes(1);
    const inbound = handlers.onMessage.mock.calls[0][0] as InboundMessage;
    expect(inbound.text).toContain('收到视频消息');
    expect(inbound.warnings?.some((warning) => warning.includes('视频消息未包含可下载的媒体流'))).toBe(true);
  });

  it('downloads inbound video, untranscribed voice audio, and quoted ref_msg image attachments via AES-128-ECB', async () => {
    const dir = makeTempDir('agy-wx-rich-media-');
    const aesKey = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
    const mp4Bytes = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x18]),
      Buffer.from('ftypisom', 'ascii'),
      Buffer.from([0x00, 0x00, 0x02, 0x00]),
    ]);
    const silkBytes = Buffer.concat([Buffer.from('#!SILK_V3', 'ascii'), Buffer.from([1, 2, 3, 4])]);

    const encVideo = encryptWeixinAesEcb(mp4Bytes, aesKey);
    const encVoice = encryptWeixinAesEcb(silkBytes, aesKey);
    const encQuotedImg = encryptWeixinAesEcb(PNG_BYTES, aesKey);

    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('vid_param')) return new Response(new Uint8Array(encVideo), { status: 200 });
      if (url.includes('voice_param')) return new Response(new Uint8Array(encVoice), { status: 200 });
      if (url.includes('quote_img_param')) {
        return new Response(new Uint8Array(encQuotedImg), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const api = createWeixinApi({ fetchImpl });
    const msg: WeixinMessage = {
      message_id: 'rich-1',
      from_user_id: 'owner',
      message_type: 1,
      item_list: [
        {
          type: 1,
          text_item: { text: '看看引用的图和这个视频' },
          ref_msg: {
            title: '历史图片',
            message_item: {
              type: 2,
              image_item: {
                aeskey: aesKey.toString('hex'),
                media: { encrypt_query_param: 'quote_img_param' },
              },
            },
          },
        },
        {
          type: 5,
          video_item: {
            aeskey: aesKey.toString('hex'),
            media: { encrypt_query_param: 'vid_param' },
            video_size: encVideo.byteLength,
          },
        },
        {
          type: 3,
          voice_item: {
            // No transcript -> should download raw audio
            aeskey: aesKey.toString('hex'),
            media: { encrypt_query_param: 'voice_param' },
          },
        },
        {
          type: 3,
          voice_item: {
            // Already has transcript -> should skip raw audio download
            text: '已有转写文本',
            aeskey: aesKey.toString('hex'),
            media: { encrypt_query_param: 'should_not_fetch' },
          },
        },
      ],
    };

    const res = await downloadWeixinInboundMedia(api, msg, TARGET, dir);
    expect(res.warnings).toEqual([]);
    expect(res.attachments).toHaveLength(3);

    const videoAtt = res.attachments.find((a) => a.mediaKind === 'video');
    expect(videoAtt).toBeDefined();
    expect(videoAtt?.fileName).toBe('video.mp4');
    expect(videoAtt?.mimeType).toBe('video/mp4');
    expect(readFileSync(videoAtt!.localPath)).toEqual(mp4Bytes);

    const audioAtt = res.attachments.find((a) => a.mediaKind === 'audio');
    expect(audioAtt).toBeDefined();
    expect(audioAtt?.fileName).toBe('voice.silk');
    expect(audioAtt?.mimeType).toBe('audio/silk');
    expect(readFileSync(audioAtt!.localPath)).toEqual(silkBytes);

    const quotedImgAtt = res.attachments.find((a) => a.source === 'quote');
    expect(quotedImgAtt).toBeDefined();
    expect(quotedImgAtt?.kind).toBe('image');
    expect(quotedImgAtt?.fileName).toBe('quote-image.png');
    expect(quotedImgAtt?.base64Data).toBe(PNG_BYTES.toString('base64'));
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('sends .mp4 artifacts via native sendVideo (media_type=2, type=5) and falls back to sendFile on error', async () => {
    const dir = makeTempDir('agy-wx-out-video-');
    const mp4Path = join(dir, 'clip.mp4');
    writeFileSync(mp4Path, Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]));

    const state = new WeixinChannelStateStore(join(dir, 'state.json'));
    await state.recordContextToken('owner', 'ctx-vid', 1, Date.now());
    const budget = new WeixinSendBudget(8);
    budget.reset('owner', 8);

    // 1. Native sendVideo success path
    const sendVideo = vi.fn(async () => ({ messageId: 'vid-msg-1' }));
    const sendFile = vi.fn(async () => ({ messageId: 'file-msg-1' }));
    const mockApi = {
      sendImage: vi.fn(async () => ({ messageId: 'img-1' })),
      sendFile,
      sendVideo,
      sendText: vi.fn(async () => ({ providerMessageIds: ['txt-1'] })),
    };

    await sendWeixinArtifact({
      api: mockApi,
      baseUrl: 'https://ilinkai.weixin.qq.com/',
      token: 'tok',
      target: TARGET,
      artifact: { filePath: mp4Path, fileName: 'clip.mp4', kind: 'file' },
      state,
      budget,
    });
    expect(sendVideo).toHaveBeenCalledTimes(1);
    expect(sendFile).not.toHaveBeenCalled();

    // 2. Graceful fallback to sendFile if sendVideo fails
    const failingVideo = vi.fn(async () => {
      throw new Error('video rejected');
    });
    const logs: string[] = [];
    await sendWeixinArtifact({
      api: { ...mockApi, sendVideo: failingVideo },
      baseUrl: 'https://ilinkai.weixin.qq.com/',
      token: 'tok',
      target: TARGET,
      artifact: { filePath: mp4Path, fileName: 'clip.mp4', kind: 'file' },
      state,
      budget,
      onLog: (m) => logs.push(m),
    });
    expect(failingVideo).toHaveBeenCalledTimes(1);
    expect(sendFile).toHaveBeenCalledTimes(1);
    expect(logs.some((l) => l.includes('falling back to sendFile'))).toBe(true);
  });
});

describe('WeixinStreamHandle milestone progress and active stream cleanup', () => {
  it('sends at most one milestone only on tool_start when budget >= 4', async () => {
    const { adapter, mock } = await createTestAdapter({
      ux: { progress: 'milestone', sendBudget: 8 },
    });
    const stream = await adapter.openStream(TARGET);
    await stream.pushProgress({ kind: 'thought', title: '思考中' });
    expect(mock.sendTextCalls).toHaveLength(0);
    await stream.pushProgress({ kind: 'tool_start', title: '读取文件' });
    expect(mock.sendTextCalls).toHaveLength(1);
    expect(mock.sendTextCalls[0].text).toContain('已调用 1 个工具');
    expect(mock.sendTextCalls[0].text).toContain('读取文件');
    await stream.pushProgress({ kind: 'tool_start', title: '第二个工具' });
    expect(mock.sendTextCalls).toHaveLength(1);
    await stream.finish('完成');

    const { adapter: lowBudget, mock: lowMock } = await createTestAdapter({
      ux: { progress: 'milestone', sendBudget: 3 },
    });
    const lowStream = await lowBudget.openStream(TARGET);
    await lowStream.pushProgress({ kind: 'tool_start', title: '工具' });
    expect(lowMock.sendTextCalls).toHaveLength(0);
    await lowStream.abort();
  });

  it('cleans activeStreams after finish() and abort()', async () => {
    const { adapter } = await createTestAdapter();
    const activeStreams = (
      adapter as unknown as { activeStreams: Set<unknown> }
    ).activeStreams;
    const first = await adapter.openStream(TARGET);
    expect(activeStreams.size).toBe(1);
    await first.finish('ok');
    expect(activeStreams.size).toBe(0);

    const second = await adapter.openStream(TARGET);
    expect(activeStreams.size).toBe(1);
    await second.abort('cancelled');
    expect(activeStreams.size).toBe(0);
  });

  it('only reminds pending proposals once until new proposals arrive or are resolved', async () => {
    const { adapter, mock } = await createTestAdapter();
    await adapter.sendEvolutionProposalCard(TARGET, proposalView('prop-1'));
    const first = await adapter.openStream(TARGET);
    await first.finish('第一轮回复');
    expect(mock.sendTextCalls.at(-1)?.text).toContain('🧬 有 1 条待审自进化提案');

    const second = await adapter.openStream(TARGET);
    await second.finish('第二轮回复');
    expect(mock.sendTextCalls.at(-1)?.text).not.toContain('🧬');

    await adapter.sendEvolutionProposalCard(TARGET, proposalView('prop-2'));
    const third = await adapter.openStream(TARGET);
    await third.finish('第三轮回复');
    expect(mock.sendTextCalls.at(-1)?.text).toContain('🧬 有 1 条待审自进化提案');

    await adapter.updateEvolutionProposalCard(
      { channelId: 'weixin-1', messageId: '', chatId: 'owner' },
      proposalView('prop-2'),
      'applied',
    );
    const fourth = await adapter.openStream(TARGET);
    await fourth.finish('第四轮回复');
    expect(mock.sendTextCalls.at(-1)?.text).not.toContain('🧬');
  });

  it('preserves an earlier long-reply queue when a short reply hits limit<=0 or ret=-2', async () => {
    const pagination = new WeixinPaginationStore();
    pagination.set('chat', ['old-1', 'old-2']);
    const budget = new WeixinSendBudget(8);
    budget.reset('chat', 0);
    const result = await deliverChunkedReply({
      chatId: 'chat',
      text: '短文本',
      maxChars: 300,
      maxChunksPerTurn: 3,
      budget,
      pagination,
      sendChunk: async () => ({ providerMessageIds: ['x'] }),
    });
    expect(result.sentChunks).toBe(0);
    expect(pagination.get('chat')).toEqual(['old-1', 'old-2', '短文本']);

    const retryPagination = new WeixinPaginationStore();
    retryPagination.set('chat2', ['old-a', 'old-b']);
    const retryBudget = new WeixinSendBudget(8);
    retryBudget.reset('chat2', 8);
    const retryResult = await deliverChunkedReply({
      chatId: 'chat2',
      text: '新短文本',
      maxChars: 300,
      maxChunksPerTurn: 3,
      budget: retryBudget,
      pagination: retryPagination,
      sendChunk: async () => {
        throw Object.assign(new Error('rejected'), { providerCode: '-2' });
      },
    });
    expect(retryResult.quotaExhausted).toBe(true);
    expect(retryPagination.get('chat2')).toEqual(['old-a', 'old-b', '新短文本']);
  });
});

describe('CommandRouter /evo and /help', () => {
  async function createRouterFixture() {
    const home = makeTempDir('agy-wx-evo-');
    const evoRegistry = new BotRegistry(home);
    evoRegistry.createBot({ id: 'evo-bot', name: 'Evo Bot' });
    evoRegistry.addChannel('evo-bot', {
      id: 'wx-1',
      type: 'weixin',
      enabled: true,
      accountId: 'acc-1',
      ownerUserId: 'owner',
      baseUrl: 'https://ilinkai.weixin.qq.com/',
      botToken: 'tok-1',
      access: {
        dmPolicy: 'allowlist',
        allowedUsers: ['owner'],
        groupPolicy: 'disabled',
        allowedGroups: [],
      },
      ux: {
        progress: 'typing',
        maxChars: 1800,
        maxChunksPerTurn: 3,
        sendBudget: 8,
        renderMode: 'native',
        tableMode: 'auto',
        linkMode: 'footnote',
        preventFalseLinks: true,
        bubbleSplit: 'auto',
        targetBubbleChars: 550,
        promptHint: true,
      },
    });
    evoRegistry.addChannel('evo-bot', {
      id: 'fs-1',
      type: 'feishu',
      enabled: true,
      appId: 'cli_evo',
      appSecret: 'sec_evo',
      domain: 'feishu',
      access: {
        dmPolicy: 'allowlist',
        allowedUsers: ['owner'],
        groupPolicy: 'disabled',
        allowedGroups: [],
      },
      ux: {
        enableLiveCot: false,
        enableSlashPanelSync: false,
        showToolDetails: false,
      },
    });
    const sessionStore = new SessionStore(home);
    const store = sessionStore.getStore('evo-bot');
    const pm = new ProposalManager(home);
    const insert = (
      id: string,
      targetType: 'skill_create' | 'skill_patch' | 'rule_update',
      targetName: string,
      rationale: string,
      diffText: string,
      fullContent: string,
    ) =>
      store.insertProposal({
        id,
        targetType,
        targetName,
        targetPath: pm.resolveTargetPath('evo-bot', targetType, targetName).absPath,
        rationale,
        diffText,
        fullContent,
        status: 'pending',
      });
    insert(
      'prop_alpha0001',
      'skill_create',
      'demo-skill',
      '沉淀可复用技能',
      '--- /dev/null\n+++ b/skills/demo-skill/SKILL.md\n+ # Demo Skill',
      '---\nname: demo-skill\ndescription: demo\n---\n\n# Demo Skill\n',
    );
    insert(
      'prop_beta00002',
      'skill_patch',
      'other-skill',
      '优化已有技能',
      '--- a/skills/other-skill/SKILL.md\n+++ b/skills/other-skill/SKILL.md\n- old\n+ new',
      '---\nname: other-skill\n---\n\n# New\n',
    );
    insert(
      'prop_gamma0003',
      'rule_update',
      'demo-rule',
      '补充规则',
      '--- a/rules/demo-rule.md\n+++ b/rules/demo-rule.md\n+ rule',
      '# Rule\n',
    );

    const statusCards: Array<{ title: string; markdown: string }> = [];
    const texts: string[] = [];
    const cardUpdates: Array<{
      ref: unknown;
      view: EvolutionProposalView;
      status: string;
      detail?: string;
    }> = [];
    const makeAdapter = (type: string) =>
      ({
        botId: 'evo-bot',
        channelId: type === 'weixin' ? 'wx-1' : 'fs-1',
        type,
        getStatus: () => ({ connected: true, state: 'connected' }),
        sendText: vi.fn(async (_target: DeliveryTarget, text: string) => {
          texts.push(text);
          return null;
        }),
        sendStatusCard: vi.fn(
          async (_target: DeliveryTarget, title: string, markdown: string) => {
            statusCards.push({ title, markdown });
          },
        ),
        updateEvolutionProposalCard: vi.fn(
          async (
            ref: unknown,
            view: EvolutionProposalView,
            status: string,
            detail?: string,
          ) => {
            cardUpdates.push({ ref, view, status, detail });
          },
        ),
      }) as unknown as ChannelAdapter;

    const router = new CommandRouter({
      customHome: home,
      runtimePool: {} as BotRuntimePool,
      sessionStore,
      dispatcher: new BusyTurnDispatcher(),
    });
    const ensureSession = async () => ({ sessionId: 'sess-1', configOptions: [] });
    const makeMessage = (text: string, channelType = 'weixin'): InboundMessage => ({
      eventId: 'e1',
      messageId: 'm1',
      channelId: channelType === 'weixin' ? 'wx-1' : 'fs-1',
      channelType,
      chatId: 'owner',
      chatType: 'p2p',
      senderId: 'owner',
      text,
      mentionsBot: true,
      attachments: [],
      receivedAt: Date.now(),
      target: {
        channelId: channelType === 'weixin' ? 'wx-1' : 'fs-1',
        channelType,
        chatId: 'owner',
        chatType: 'p2p',
        chatKey: `${channelType === 'weixin' ? 'wx-1' : 'fs-1'}:p2p:owner`,
      },
    });

    return {
      home,
      sessionStore,
      store,
      statusCards,
      texts,
      cardUpdates,
      makeAdapter,
      router,
      ensureSession,
      makeMessage,
    };
  }

  it('supports /evo list, show, approve and reject with prefix resolution', async () => {
    expect(isBypassCommand('/evo')).toBe(true);
    expect(isBypassCommand('/evo list')).toBe(true);
    expect(isBypassCommand('/more')).toBe(true);

    const fixture = await createRouterFixture();
    const adapter = fixture.makeAdapter('weixin');
    try {
      const handledList = await fixture.router.handleTextCommand(
        adapter,
        fixture.makeMessage('/evo list'),
        fixture.ensureSession,
      );
      expect(handledList).toBe(true);
      const listCard = fixture.statusCards.at(-1)!;
      expect(listCard.title).toBe('待审自进化提案');
      expect(listCard.markdown).toContain('prop_alp');
      expect(listCard.markdown).toContain('skill_create');
      expect(listCard.markdown).toContain('demo-skill');
      expect(listCard.markdown).toContain('沉淀可复用技能');
      expect(listCard.markdown).toContain('/evo show');
      expect(listCard.markdown).toContain('/evo approve');
      expect(listCard.markdown).toContain('/evo reject');

      await fixture.router.handleTextCommand(
        adapter,
        fixture.makeMessage('/evo'),
        fixture.ensureSession,
      );
      expect(fixture.statusCards.at(-1)!.title).toBe('待审自进化提案');

      await fixture.router.handleTextCommand(
        adapter,
        fixture.makeMessage('/evo show prop_alp'),
        fixture.ensureSession,
      );
      const showCard = fixture.statusCards.at(-1)!;
      expect(showCard.title).toContain('demo-skill');
      expect(showCard.markdown).toContain('prop_alpha0001');
      expect(showCard.markdown).toContain('skill_create');
      expect(showCard.markdown).toContain('沉淀可复用技能');
      expect(showCard.markdown).toContain('+ # Demo Skill');

      await fixture.router.handleTextCommand(
        adapter,
        fixture.makeMessage('/evo approve prop_alp'),
        fixture.ensureSession,
      );
      const applied = fixture.store.getProposal('prop_alpha0001')!;
      expect(applied.status).toBe('applied');
      expect(applied.gitCommit).toBeTruthy();
      expect(existsSync(join(getBotPaths('evo-bot', fixture.home).skillsDir, 'demo-skill', 'SKILL.md'))).toBe(
        true,
      );
      expect(fixture.texts.at(-1)).toContain('已应用');
      expect(fixture.texts.at(-1)).toContain('demo-skill');
      expect(fixture.texts.at(-1)).toContain(applied.gitCommit!.slice(0, 7));
      expect(fixture.texts.at(-1)).toContain('/rollback');
      expect(fixture.cardUpdates.at(-1)).toMatchObject({
        status: 'applied',
        view: expect.objectContaining({ id: 'prop_alpha0001' }),
        ref: expect.objectContaining({ chatId: 'owner' }),
      });

      await fixture.router.handleTextCommand(
        adapter,
        fixture.makeMessage('/evo reject prop_beta00002'),
        fixture.ensureSession,
      );
      expect(fixture.store.getProposal('prop_beta00002')!.status).toBe('rejected');
      expect(fixture.cardUpdates.at(-1)).toMatchObject({
        status: 'rejected',
        view: expect.objectContaining({ id: 'prop_beta00002' }),
      });
      expect(fixture.texts.at(-1)).toContain('已拒绝');
      expect(fixture.texts.at(-1)).toContain('other-skill');
    } finally {
      fixture.sessionStore.closeAll();
    }
  });

  it('shows /evo and /more hints in Weixin /help and supports /more fallback elsewhere', async () => {
    const fixture = await createRouterFixture();
    const weixinAdapter = fixture.makeAdapter('weixin');
    const feishuAdapter = fixture.makeAdapter('feishu');
    try {
      await fixture.router.handleTextCommand(
        weixinAdapter,
        fixture.makeMessage('/help', 'weixin'),
        fixture.ensureSession,
      );
      const help = fixture.statusCards.at(-1)!;
      expect(help.markdown).toContain('/evo [list|show|approve|reject]');
      expect(help.markdown).toContain('/more');
      expect(help.markdown).toContain('/wx');

      await fixture.router.handleTextCommand(
        feishuAdapter,
        fixture.makeMessage('/more', 'feishu'),
        fixture.ensureSession,
      );
      expect(fixture.texts.at(-1)).toBe(
        '当前渠道暂不支持 /more 分页，或当前没有待续发的长回复内容。',
      );
    } finally {
      fixture.sessionStore.closeAll();
    }
  });
});

describe('EvolutionEngine Weixin proposal routing', () => {
  it('prefers a connected same-bot Feishu session over Weixin proposal card', async () => {
    const home = makeTempDir('agy-wx-evo-route-');
    new BotRegistry(home).createBot({ id: 'wx-bot', name: 'WX Bot' });
    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const store = sessionStore.getStore('wx-bot');
    sessionStore.saveSession('wx-bot', {
      chatKey: 'fs-1:p2p:oc_active',
      channelId: 'fs-1',
      agySessionId: 'sess-fs-1',
      title: 'Recent Feishu',
    });
    store.insertProposal({
      id: 'prop_fs00001',
      targetType: 'skill_create',
      targetName: 'demo',
      targetPath: join(home, 'unused'),
      rationale: 'r',
      diffText: 'd',
      fullContent: 'c',
      status: 'pending',
      notifyChatKey: 'wx-1:p2p:wx-user',
    });

    const feishuAdapter = {
      botId: 'wx-bot',
      channelId: 'fs-1',
      type: 'feishu',
      getStatus: () => ({ connected: true, state: 'connected', lastError: null }),
      sendEvolutionProposalCard: vi.fn(async (target: DeliveryTarget) => ({
        channelId: 'fs-1',
        messageId: 'fs-card-1',
        chatId: target.chatId,
      })),
    } as unknown as ChannelAdapter;
    const weixinAdapter = {
      botId: 'wx-bot',
      channelId: 'wx-1',
      type: 'weixin',
      getStatus: () => ({ connected: true, state: 'connected', lastError: null }),
      sendEvolutionProposalCard: vi.fn(async () => ({
        channelId: 'wx-1',
        messageId: '',
        chatId: 'wx-user',
      })),
    } as unknown as ChannelAdapter;
    channelManager.register(feishuAdapter);
    channelManager.register(weixinAdapter);

    const events: Array<{ type: string; data: unknown }> = [];
    const engine = new EvolutionEngine({
      customHome: home,
      sessionStore,
      channelManager,
      onEvent: (event) => events.push(event),
    });
    try {
      await engine.dispatchProposalCard('wx-bot', 'prop_fs00001', {
        channelId: 'wx-1',
        channelType: 'weixin',
        chatId: 'wx-user',
        chatType: 'p2p',
        chatKey: 'wx-1:p2p:wx-user',
      });
      expect(feishuAdapter.sendEvolutionProposalCard).toHaveBeenCalledTimes(1);
      expect(feishuAdapter.sendEvolutionProposalCard).toHaveBeenCalledWith(
        expect.objectContaining({
          channelId: 'fs-1',
          channelType: 'feishu',
          chatId: 'oc_active',
          chatKey: 'fs-1:p2p:oc_active',
        }),
        expect.objectContaining({ id: 'prop_fs00001' }),
      );
      expect(weixinAdapter.sendEvolutionProposalCard).not.toHaveBeenCalled();
      expect(store.getProposal('prop_fs00001')?.cardMessageId).toBe('fs-card-1');
      expect(events.some((event) => event.type === 'evolution_proposal_pushed')).toBe(true);
    } finally {
      engine.stop();
      sessionStore.closeAll();
    }
  });

  it('only marks pending reminder on pure Weixin bots without proactively sending text', async () => {
    const home = makeTempDir('agy-wx-evo-route-');
    new BotRegistry(home).createBot({ id: 'wx-only', name: 'WX Only' });
    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const store = sessionStore.getStore('wx-only');
    store.insertProposal({
      id: 'prop_wx00001',
      targetType: 'rule_update',
      targetName: 'demo-rule',
      targetPath: join(home, 'unused'),
      rationale: 'r',
      diffText: 'd',
      fullContent: 'c',
      status: 'pending',
      notifyChatKey: 'wx-1:p2p:wx-user',
    });

    const weixinAdapter = {
      botId: 'wx-only',
      channelId: 'wx-1',
      type: 'weixin',
      getStatus: () => ({ connected: true, state: 'connected', lastError: null }),
      sendText: vi.fn(async () => null),
      sendEvolutionProposalCard: vi.fn(async (target: DeliveryTarget) => ({
        channelId: 'wx-1',
        messageId: '',
        chatId: target.chatId,
      })),
    } as unknown as ChannelAdapter;
    channelManager.register(weixinAdapter);

    const events: Array<{ type: string; data: unknown }> = [];
    const engine = new EvolutionEngine({
      customHome: home,
      sessionStore,
      channelManager,
      onEvent: (event) => events.push(event),
    });
    try {
      await engine.dispatchProposalCard('wx-only', 'prop_wx00001', {
        channelId: 'wx-1',
        channelType: 'weixin',
        chatId: 'wx-user',
        chatType: 'p2p',
        chatKey: 'wx-1:p2p:wx-user',
      });
      expect(weixinAdapter.sendEvolutionProposalCard).toHaveBeenCalledTimes(1);
      expect(weixinAdapter.sendEvolutionProposalCard).toHaveBeenCalledWith(
        expect.objectContaining({ chatKey: 'wx-1:p2p:wx-user' }),
        expect.objectContaining({ id: 'prop_wx00001' }),
      );
      expect(weixinAdapter.sendText).not.toHaveBeenCalled();
      expect(
        events.some(
          (event) =>
            event.type === 'evolution_proposal_pushed' &&
            (event.data as { chatKey?: string }).chatKey === 'wx-1:p2p:wx-user',
        ),
      ).toBe(true);
      expect(store.getProposal('prop_wx00001')?.cardMessageId).toBeNull();
    } finally {
      engine.stop();
      sessionStore.closeAll();
    }
  });
});
