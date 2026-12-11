import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type * as lark from '@larksuiteoapi/node-sdk';
import { downloadFeishuMedia } from '../../src/channels/feishu/feishu-media.js';
import {
  detectImageFormatFromBase64,
  detectImageFormatFromBuffer,
  normalizeImageMime,
  resolveBase64ImageMimeType,
  resolveImageFormat,
} from '../../src/semantic/image-mime.js';
import { buildInboundPromptBlocks } from '../../src/semantic/turn-coordinator.js';
import type { InboundMessage } from '../../src/semantic/types.js';

const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const GIF87A_BYTES = Buffer.from('GIF87a\x01\x00\x01\x00', 'ascii');
const GIF89A_BYTES = Buffer.from('GIF89a\x01\x00\x01\x00', 'ascii');
const WEBP_BYTES = Buffer.concat([Buffer.from('RIFF', 'ascii'), Buffer.from([0x24, 0, 0, 0]), Buffer.from('WEBP', 'ascii')]);
const BMP_BYTES = Buffer.from([0x42, 0x4d, 0x1e, 0x00, 0x00, 0x00]);

function makeMsg(attachments: InboundMessage['attachments']): InboundMessage {
  return {
    eventId: 'e_img_1',
    messageId: 'm_img_1',
    channelId: 'fs-1',
    channelType: 'feishu',
    chatId: 'oc_1',
    chatType: 'p2p',
    senderId: 'ou_1',
    text: 'look at this image',
    mentionsBot: false,
    attachments,
    receivedAt: Date.now(),
    target: {
      channelId: 'fs-1',
      channelType: 'feishu',
      chatId: 'oc_1',
      chatType: 'p2p',
      chatKey: 'fs-1:p2p:oc_1',
    },
  };
}

describe('Image MIME magic-byte sniffing & Feishu media download', () => {
  it('detects JPEG, PNG, GIF87a/GIF89a, WebP, and BMP from buffer and base64 headers', () => {
    expect(detectImageFormatFromBuffer(JPEG_BYTES)).toEqual({ mimeType: 'image/jpeg', ext: '.jpg' });
    expect(detectImageFormatFromBuffer(PNG_BYTES)).toEqual({ mimeType: 'image/png', ext: '.png' });
    expect(detectImageFormatFromBuffer(GIF87A_BYTES)).toEqual({ mimeType: 'image/gif', ext: '.gif' });
    expect(detectImageFormatFromBuffer(GIF89A_BYTES)).toEqual({ mimeType: 'image/gif', ext: '.gif' });
    expect(detectImageFormatFromBuffer(WEBP_BYTES)).toEqual({ mimeType: 'image/webp', ext: '.webp' });
    expect(detectImageFormatFromBuffer(BMP_BYTES)).toEqual({ mimeType: 'image/bmp', ext: '.bmp' });
    expect(detectImageFormatFromBuffer(Buffer.from('plain text'))).toBeUndefined();

    expect(detectImageFormatFromBase64(JPEG_BYTES.toString('base64'))).toEqual({
      mimeType: 'image/jpeg',
      ext: '.jpg',
    });
    expect(detectImageFormatFromBase64(WEBP_BYTES.toString('base64'))).toEqual({
      mimeType: 'image/webp',
      ext: '.webp',
    });
  });

  it('prefers magic bytes over wrong HTTP headers and falls back cleanly when unknown', () => {
    // Magic bytes win even if Content-Type claims image/png
    expect(resolveImageFormat(JPEG_BYTES, 'image/png')).toEqual({ mimeType: 'image/jpeg', ext: '.jpg' });

    // Unknown header + unknown bytes -> default PNG
    const unknown = Buffer.from([0x01, 0x02, 0x03, 0x04]);
    expect(resolveImageFormat(unknown, 'image/jpeg; charset=binary')).toEqual({
      mimeType: 'image/jpeg',
      ext: '.jpg',
    });
    expect(resolveImageFormat(unknown)).toEqual({ mimeType: 'image/png', ext: '.png' });
    expect(normalizeImageMime('IMAGE/JPG; charset=utf-8')).toEqual({ mimeType: 'image/jpeg', ext: '.jpg' });
  });

  it('saves Feishu inbound images with true extensions and MIME types', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'agy-bot-feishu-img-'));
    try {
      const payloads: Record<string, { buf: Buffer; headers?: Record<string, string> }> = {
        img_jpeg: { buf: JPEG_BYTES, headers: { 'content-type': 'image/png' } },
        img_webp: { buf: WEBP_BYTES },
        img_png: { buf: PNG_BYTES },
      };
      const fakeClient = {
        im: {
          v1: {
            messageResource: {
              get: async ({ path }: { path: { file_key: string } }) => {
                const entry = payloads[path.file_key];
                return {
                  headers: entry.headers,
                  getReadableStream: () => Readable.from([entry.buf]),
                };
              },
            },
          },
        },
      } as unknown as lark.Client;

      const atts = await downloadFeishuMedia(fakeClient, {
        inboxRootDir: tmpRoot,
        chatKey: 'feishu_p2p_1',
        messageId: 'om_1',
        imageKeys: ['img_jpeg', 'img_webp', 'img_png'],
        files: [],
      });

      expect(atts).toHaveLength(3);
      expect(atts[0]).toMatchObject({ kind: 'image', fileName: 'img_jpeg.jpg', mimeType: 'image/jpeg' });
      expect(atts[1]).toMatchObject({ kind: 'image', fileName: 'img_webp.webp', mimeType: 'image/webp' });
      expect(atts[2]).toMatchObject({ kind: 'image', fileName: 'img_png.png', mimeType: 'image/png' });
      for (const att of atts) {
        expect(existsSync(att.localPath)).toBe(true);
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('corrects mislabeled or missing image mimeTypes when building ACP prompt blocks', () => {
    const blocks = buildInboundPromptBlocks(
      makeMsg([
        {
          kind: 'image',
          fileName: 'legacy_wrong.png',
          mimeType: 'image/png',
          localPath: '/tmp/legacy_wrong.png',
          base64Data: JPEG_BYTES.toString('base64'),
        },
        {
          kind: 'image',
          fileName: 'no_mime.bin',
          localPath: '/tmp/no_mime.bin',
          base64Data: WEBP_BYTES.toString('base64'),
        },
      ]),
    );

    expect(blocks[0]).toEqual({ type: 'text', text: 'look at this image' });
    expect(blocks[1]).toMatchObject({ type: 'image', mimeType: 'image/jpeg' });
    expect(blocks[2]).toMatchObject({ type: 'image', mimeType: 'image/webp' });
    expect(resolveBase64ImageMimeType(GIF89A_BYTES.toString('base64'), 'image/png')).toBe('image/gif');
  });
});
