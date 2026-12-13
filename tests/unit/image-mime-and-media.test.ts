import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type * as lark from '@larksuiteoapi/node-sdk';
import { downloadFeishuMedia } from '../../src/channels/feishu/feishu-media.js';
import {
  detectImageFormatFromBase64,
  detectImageFormatFromBuffer,
  detectImageFormatFromFile,
  isAcpSupportedImageMime,
  isFeishuUploadableImageMime,
  looksLikeErrorPayload,
  normalizeImageMime,
  resolveBase64ImageMimeType,
  resolveImageFormat,
  stripBase64DataUrlPrefix,
} from '../../src/semantic/image-mime.js';
import { buildInboundPromptBlocks } from '../../src/semantic/turn-coordinator.js';
import type { InboundMessage } from '../../src/semantic/types.js';

const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const GIF87A_BYTES = Buffer.from('GIF87a\x01\x00\x01\x00', 'ascii');
const GIF89A_BYTES = Buffer.from('GIF89a\x01\x00\x01\x00', 'ascii');
const WEBP_BYTES = Buffer.concat([
  Buffer.from('RIFF', 'ascii'),
  Buffer.from([0x24, 0, 0, 0]),
  Buffer.from('WEBP', 'ascii'),
]);
// 14-byte BITMAPFILEHEADER: "BM", size=70, reserved=0, pixel offset=54
const BMP_BYTES = Buffer.from([
  0x42, 0x4d, 0x46, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x36, 0x00, 0x00, 0x00,
]);
const TIFF_LE_BYTES = Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]);
const TIFF_BE_BYTES = Buffer.from([0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08]);
const ICO_BYTES = Buffer.from([0x00, 0x00, 0x01, 0x00, 0x01, 0x00]);
const HEIC_BYTES = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypheic', 'ascii'),
  Buffer.from([0x00, 0x00, 0x00, 0x00]),
  Buffer.from('mif1heic', 'ascii'),
]);
const HEIF_BYTES = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypmif1', 'ascii'),
  Buffer.from([0x00, 0x00, 0x00, 0x00]),
  Buffer.from('mif1heif', 'ascii'),
]);
const AVIF_BYTES = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypavif', 'ascii'),
  Buffer.from([0x00, 0x00, 0x00, 0x00]),
  Buffer.from('avifmif1', 'ascii'),
]);
const SVG_BYTES = Buffer.from('  \uFEFF<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>', 'utf8');

function makeMsg(
  attachments: InboundMessage['attachments'],
  overrides: Partial<InboundMessage> = {},
): InboundMessage {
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
    ...overrides,
  };
}

describe('Image MIME magic-byte sniffing & Feishu media download', () => {
  it('detects common and modern image formats and rejects ambiguous BMP headers', () => {
    expect(detectImageFormatFromBuffer(JPEG_BYTES)).toEqual({ mimeType: 'image/jpeg', ext: '.jpg' });
    expect(detectImageFormatFromBuffer(PNG_BYTES)).toEqual({ mimeType: 'image/png', ext: '.png' });
    expect(detectImageFormatFromBuffer(GIF87A_BYTES)).toEqual({ mimeType: 'image/gif', ext: '.gif' });
    expect(detectImageFormatFromBuffer(GIF89A_BYTES)).toEqual({ mimeType: 'image/gif', ext: '.gif' });
    expect(detectImageFormatFromBuffer(WEBP_BYTES)).toEqual({ mimeType: 'image/webp', ext: '.webp' });
    expect(detectImageFormatFromBuffer(BMP_BYTES)).toEqual({ mimeType: 'image/bmp', ext: '.bmp' });
    expect(detectImageFormatFromBuffer(TIFF_LE_BYTES)).toEqual({ mimeType: 'image/tiff', ext: '.tiff' });
    expect(detectImageFormatFromBuffer(TIFF_BE_BYTES)).toEqual({ mimeType: 'image/tiff', ext: '.tiff' });
    expect(detectImageFormatFromBuffer(ICO_BYTES)).toEqual({ mimeType: 'image/x-icon', ext: '.ico' });
    expect(detectImageFormatFromBuffer(HEIC_BYTES)).toEqual({ mimeType: 'image/heic', ext: '.heic' });
    expect(detectImageFormatFromBuffer(HEIF_BYTES)).toEqual({ mimeType: 'image/heif', ext: '.heif' });
    expect(detectImageFormatFromBuffer(AVIF_BYTES)).toEqual({ mimeType: 'image/avif', ext: '.avif' });
    expect(detectImageFormatFromBuffer(SVG_BYTES)).toEqual({ mimeType: 'image/svg+xml', ext: '.svg' });

    // Reject plain text and short/fake BM* buffers
    expect(detectImageFormatFromBuffer(Buffer.from('plain text'))).toBeUndefined();
    expect(detectImageFormatFromBuffer(Buffer.from('BM hello world text'))).toBeUndefined();
    expect(detectImageFormatFromBuffer(Buffer.from([0x42, 0x4d, 0x1e, 0x00, 0x00, 0x00]))).toBeUndefined();

    // Base64 sniffing handles data URL prefixes and whitespace
    const jpegWithPrefix = `data:image/png;base64,${JPEG_BYTES.toString('base64').slice(0, 4)}\n${JPEG_BYTES.toString('base64').slice(4)}`;
    expect(stripBase64DataUrlPrefix(jpegWithPrefix)).toBe(JPEG_BYTES.toString('base64'));
    expect(detectImageFormatFromBase64(jpegWithPrefix)).toEqual({ mimeType: 'image/jpeg', ext: '.jpg' });
    expect(detectImageFormatFromBase64(WEBP_BYTES.toString('base64'))).toEqual({
      mimeType: 'image/webp',
      ext: '.webp',
    });
  });

  it('rejects error payloads and avoids blind PNG fallback for unknown or unsupported formats', () => {
    // Magic bytes win even if Content-Type claims image/png
    expect(resolveImageFormat(JPEG_BYTES, 'image/png')).toEqual({ mimeType: 'image/jpeg', ext: '.jpg' });

    // Unknown bytes with known header -> header format
    const unknown = Buffer.from([0x01, 0x02, 0x03, 0x04]);
    expect(resolveImageFormat(unknown, 'image/jpeg; charset=binary')).toEqual({
      mimeType: 'image/jpeg',
      ext: '.jpg',
    });

    // Unknown bytes without header -> undefined (never fake PNG)
    expect(resolveImageFormat(unknown)).toBeUndefined();
    expect(resolveImageFormat(Buffer.alloc(0), 'image/png')).toBeUndefined();

    // Feishu JSON error payload even with misleading image/png header -> rejected
    const feishuErr = Buffer.from(JSON.stringify({ code: 234043, msg: 'resource not supported' }));
    expect(looksLikeErrorPayload(feishuErr, 'image/png')).toBe(true);
    expect(resolveImageFormat(feishuErr, 'image/png')).toBeUndefined();
    expect(looksLikeErrorPayload(Buffer.from('<html>error</html>'), 'text/html; charset=utf-8')).toBe(true);

    expect(normalizeImageMime('IMAGE/JPG; charset=utf-8')).toEqual({ mimeType: 'image/jpeg', ext: '.jpg' });
    expect(isAcpSupportedImageMime('image/jpeg')).toBe(true);
    expect(isAcpSupportedImageMime('image/bmp')).toBe(false);
    expect(isAcpSupportedImageMime('image/heic')).toBe(false);
    expect(isFeishuUploadableImageMime('image/bmp')).toBe(true);
    expect(isFeishuUploadableImageMime('image/heic')).toBe(false);

    // resolveBase64ImageMimeType only returns ACP-safe formats from magic bytes
    expect(resolveBase64ImageMimeType(GIF89A_BYTES.toString('base64'), 'image/png')).toBe('image/gif');
    expect(resolveBase64ImageMimeType(BMP_BYTES.toString('base64'), 'image/bmp')).toBeUndefined();
    expect(resolveBase64ImageMimeType(HEIC_BYTES.toString('base64'), 'image/heic')).toBeUndefined();
    expect(resolveBase64ImageMimeType(Buffer.from('not-an-image').toString('base64'), '')).toBeUndefined();
    expect(
      resolveBase64ImageMimeType(Buffer.from('not-an-image').toString('base64'), 'application/octet-stream'),
    ).toBeUndefined();
  });

  it('sniffs true format from file headers regardless of extension', () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'agy-bot-file-sniff-'));
    try {
      const noExtJpg = join(tmpRoot, 'chart_output');
      const fakePng = join(tmpRoot, 'broken.png');
      writeFileSync(noExtJpg, JPEG_BYTES);
      writeFileSync(fakePng, 'plain text not png');

      expect(detectImageFormatFromFile(noExtJpg)).toEqual({ mimeType: 'image/jpeg', ext: '.jpg' });
      expect(detectImageFormatFromFile(fakePng)).toBeUndefined();
      expect(detectImageFormatFromFile(join(tmpRoot, 'missing.jpg'))).toBeUndefined();
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('saves Feishu inbound images, degrades oversized/unsupported images, promotes image files, and reports errors', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'agy-bot-feishu-img-'));
    try {
      const imagePayloads: Record<string, { buf: Buffer; headers?: Record<string, string>; throwErr?: boolean }> = {
        img_jpeg: { buf: JPEG_BYTES, headers: { 'content-type': 'image/png' } },
        img_webp: { buf: WEBP_BYTES },
        img_bmp: { buf: BMP_BYTES },
        img_heic: { buf: HEIC_BYTES },
        img_big_png: { buf: Buffer.concat([PNG_BYTES, Buffer.alloc(32, 0xaa)]) },
        img_err_json: {
          buf: Buffer.from(JSON.stringify({ code: 234043, msg: 'not supported' })),
          headers: { 'content-type': 'application/json' },
        },
        img_throw: { buf: Buffer.alloc(0), throwErr: true },
      };
      const filePayloads: Record<string, { buf: Buffer; headers?: Record<string, string> }> = {
        file_raw_jpg: { buf: JPEG_BYTES },
        file_json: {
          buf: Buffer.from('{"code":1,"name":"config"}', 'utf8'),
          headers: { 'content-type': 'application/json' },
        },
        aud_1: { buf: Buffer.from('OggS-audio-payload', 'ascii') },
        vid_1: { buf: Buffer.from('mp4-video-payload', 'ascii') },
      };

      const fakeClient = {
        im: {
          v1: {
            messageResource: {
              get: async ({ path, params }: { path: { file_key: string }; params: { type: string } }) => {
                if (params.type === 'image') {
                  const entry = imagePayloads[path.file_key];
                  if (entry.throwErr) {
                    throw Object.assign(new Error('permission denied'), { code: 99991672 });
                  }
                  return {
                    headers: entry.headers,
                    getReadableStream: () => Readable.from([entry.buf]),
                  };
                }
                const entry = filePayloads[path.file_key];
                return {
                  headers: entry.headers,
                  getReadableStream: () => Readable.from([entry.buf]),
                };
              },
            },
          },
        },
      } as unknown as lark.Client;

      const logs: string[] = [];
      const warnings: string[] = [];

      const atts = await downloadFeishuMedia(fakeClient, {
        inboxRootDir: tmpRoot,
        chatKey: 'feishu_p2p_1',
        messageId: 'om_1',
        imageKeys: [
          'img_jpeg',
          'img_webp',
          'img_bmp',
          'img_heic',
          'img_big_png',
          'img_err_json',
          'img_throw',
        ],
        files: [
          { fileKey: 'file_raw_jpg', fileName: 'photo_raw.jpg', mediaKind: 'file' },
          { fileKey: 'file_json', fileName: 'settings.json', mediaKind: 'file' },
          { fileKey: 'aud_1', fileName: 'aud_1.opus', mediaKind: 'audio' },
          { fileKey: 'vid_1', fileName: 'demo.mp4', mediaKind: 'video' },
        ],
        source: 'message',
        maxInlineImageBytes: 20,
        onLog: (m) => logs.push(m),
        onWarning: (w) => warnings.push(w),
      });

      // img_err_json and img_throw should be skipped with warnings
      expect(warnings).toHaveLength(2);
      expect(warnings[0]).toContain('img_err_json');
      expect(warnings[1]).toContain('im:resource');
      expect(logs).toHaveLength(2);

      const byName = new Map(atts.map((a) => [a.fileName, a]));
      expect(byName.get('img_jpeg.jpg')).toMatchObject({
        kind: 'image',
        mimeType: 'image/jpeg',
        source: 'message',
      });
      expect(byName.get('img_jpeg.jpg')?.base64Data).toBe(JPEG_BYTES.toString('base64'));

      expect(byName.get('img_webp.webp')).toMatchObject({
        kind: 'image',
        mimeType: 'image/webp',
      });
      expect(byName.get('img_webp.webp')?.base64Data).toBe(WEBP_BYTES.toString('base64'));

      // BMP & HEIC saved locally without inline base64Data
      expect(byName.get('img_bmp.bmp')).toMatchObject({ kind: 'image', mimeType: 'image/bmp' });
      expect(byName.get('img_bmp.bmp')?.base64Data).toBeUndefined();
      expect(byName.get('img_bmp.bmp')?.note).toContain('不直接支持');

      expect(byName.get('img_heic.heic')).toMatchObject({ kind: 'image', mimeType: 'image/heic' });
      expect(byName.get('img_heic.heic')?.base64Data).toBeUndefined();

      // Oversized PNG saved locally without inline base64Data
      expect(byName.get('img_big_png.png')).toMatchObject({ kind: 'image', mimeType: 'image/png' });
      expect(byName.get('img_big_png.png')?.base64Data).toBeUndefined();
      expect(byName.get('img_big_png.png')?.note).toContain('超过内联上限');

      // Image sent as `file` promoted to inline image
      expect(byName.get('photo_raw.jpg')).toMatchObject({
        kind: 'image',
        mimeType: 'image/jpeg',
        base64Data: JPEG_BYTES.toString('base64'),
      });

      // Legitimate JSON file is NOT rejected as error payload
      expect(byName.get('settings.json')).toMatchObject({ kind: 'file', mediaKind: 'file' });
      expect(byName.get('aud_1.opus')).toMatchObject({ kind: 'file', mediaKind: 'audio' });
      expect(byName.get('demo.mp4')).toMatchObject({ kind: 'file', mediaKind: 'video' });

      for (const att of atts) {
        expect(existsSync(att.localPath)).toBe(true);
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('corrects mislabeled MIME types, includes local paths, degrades unsupported images, and formats quotes/warnings', () => {
    const blocks = buildInboundPromptBlocks(
      makeMsg(
        [
          {
            kind: 'image',
            fileName: 'legacy_wrong.png',
            mimeType: 'image/png',
            localPath: '/tmp/legacy_wrong.png',
            base64Data: `data:image/png;base64,${JPEG_BYTES.toString('base64')}`,
          },
          {
            kind: 'image',
            fileName: 'no_mime.bin',
            localPath: '/tmp/no_mime.bin',
            base64Data: WEBP_BYTES.toString('base64'),
            source: 'quote',
          },
          {
            kind: 'image',
            fileName: 'scan.bmp',
            mimeType: 'image/bmp',
            localPath: '/tmp/scan.bmp',
            base64Data: BMP_BYTES.toString('base64'),
            note: '格式 image/bmp 不直接支持多模态视觉块，已保存为本地文件',
          },
          {
            kind: 'file',
            fileName: 'voice.opus',
            localPath: '/tmp/voice.opus',
            mediaKind: 'audio',
          },
        ],
        {
          quote: {
            messageId: 'om_parent',
            text: 'line 1\nline 2',
          },
          warnings: ['图片 img_bad 下载失败：权限不足'],
        },
      ),
    );

    // Only JPEG and WEBP should be emitted as ACP image blocks; BMP must degrade to text path note
    expect(blocks).toHaveLength(3);
    expect(blocks[0].type).toBe('text');
    const promptText = (blocks[0] as { type: 'text'; text: string }).text;
    expect(promptText).toContain('[引用消息]\n> line 1\n> line 2');
    expect(promptText).toContain('/tmp/legacy_wrong.png');
    expect(promptText).toContain('引用消息附件图片 `no_mime.bin` (image/webp) 已保存至 `/tmp/no_mime.bin`');
    expect(promptText).toContain('附件图片 `scan.bmp` (image/bmp) 已保存至 `/tmp/scan.bmp`');
    expect(promptText).toContain('语音附件 `voice.opus` 已保存至 `/tmp/voice.opus`');
    expect(promptText).toContain('[媒体处理提示]\n- 图片 img_bad 下载失败：权限不足');

    expect(blocks[1]).toEqual({
      type: 'image',
      data: JPEG_BYTES.toString('base64'),
      mimeType: 'image/jpeg',
    });
    expect(blocks[2]).toEqual({
      type: 'image',
      data: WEBP_BYTES.toString('base64'),
      mimeType: 'image/webp',
    });
  });
});
