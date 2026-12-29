import { createHash } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import type * as lark from '@larksuiteoapi/node-sdk';
import { ensureDir } from '../../config/store.js';
import {
  detectImageFormatFromBuffer,
  isAcpSupportedImageMime,
  looksLikeErrorPayload,
  resolveImageFormat,
} from '../../semantic/image-mime.js';
import type { DeliveryTarget, InboundAttachment, OutboundArtifact } from '../../semantic/types.js';
import type { FeishuMediaFileRef } from './feishu-message-utils.js';
import { withTimeout } from './feishu-stream-card.js';

const FILE_UPLOAD_TIMEOUT_MS = 120_000;
const FILE_SEND_TIMEOUT_MS = 60_000;
const FILE_DOWNLOAD_TIMEOUT_MS = 60_000;
export const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_FEISHU_MEDIA_BYTES = 50 * 1024 * 1024;
export const MAX_FEISHU_UPLOAD_BYTES = 30 * 1024 * 1024;

const FEISHU_FILE_ERROR_MAP = new Map<number, string>([
  [99991672, '缺少 im:resource 文件读写权限，请在飞书开放平台开通 im:resource 权限。'],
  [234006, '文件体积超过飞书限制。'],
  [234010, '飞书不支持发送空文件。'],
  [234043, '暂不支持获取合并转发子消息或卡片消息中的资源文件。'],
  [230017, '飞书拒绝了该文件归属权。'],
  [230020, '飞书文件发送触发限流，请稍后再试。'],
  [230049, '飞书异步发送状态未确认。'],
  [230055, '飞书拒绝了该消息文件类型。'],
]);

function extractFeishuCode(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const obj = err as Record<string, unknown>;
  const respDataCode = (obj.response as { data?: { code?: unknown } } | undefined)?.data?.code;
  const raw = obj.code ?? respDataCode;
  if (raw === undefined || raw === null || raw === '') return undefined;
  const code = Number(raw);
  return Number.isFinite(code) && code !== 0 ? code : undefined;
}

function mapMediaError(stage: string, err: unknown, code?: number): Error {
  const c = code ?? extractFeishuCode(err);
  const mapped = c ? FEISHU_FILE_ERROR_MAP.get(c) : undefined;
  const msg = mapped ?? `飞书${stage}失败${c ? ` (code=${c})` : ''}: ${err instanceof Error ? err.message : String(err)}`;
  return new Error(msg);
}

function sanitizeSegment(value: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 80);
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return '_';
  }
  return cleaned;
}

function resolveWithinDir(baseDir: string, ...segments: string[]): string {
  const resolvedBase = resolve(baseDir);
  const target = resolve(resolvedBase, ...segments);
  if (target !== resolvedBase && !target.startsWith(`${resolvedBase}${sep}`)) {
    throw new Error(`Refusing to write media outside inbox directory: ${segments.join('/')}`);
  }
  return target;
}

async function withAbortableTimeout<T>(
  timeoutMs: number,
  stage: string,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`Feishu ${stage} timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  timer.unref?.();
  try {
    return await withTimeout(fn(controller.signal), timeoutMs, stage, controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

function extractContentTypeHeader(resp: unknown): string | undefined {
  if (!resp || typeof resp !== 'object') return undefined;
  const headers = (resp as { headers?: unknown }).headers;
  if (!headers || typeof headers !== 'object') return undefined;
  if (typeof (headers as { get?: unknown }).get === 'function') {
    const val = (headers as { get: (name: string) => string | null }).get('content-type');
    if (typeof val === 'string' && val.trim()) return val;
  }
  for (const [key, raw] of Object.entries(headers as Record<string, unknown>)) {
    if (key.toLowerCase() !== 'content-type') continue;
    if (typeof raw === 'string') return raw;
    if (Array.isArray(raw) && typeof raw[0] === 'string') return raw[0];
  }
  return undefined;
}

function describeErrorPayload(buf: Buffer, headerMime?: string): string {
  if (buf.length === 0) return '返回内容为空';
  if (buf.length <= 8192) {
    const trimmed = buf.toString('utf8').trimStart();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as { code?: unknown; msg?: unknown };
        if (typeof parsed.code === 'number' && Number.isFinite(parsed.code) && parsed.code !== 0) {
          const mapped = FEISHU_FILE_ERROR_MAP.get(parsed.code);
          if (mapped) return mapped;
          return `飞书错误 (code=${parsed.code})${typeof parsed.msg === 'string' ? `: ${parsed.msg}` : ''}`;
        }
      } catch {
        // ignore JSON parse failure
      }
    }
  }
  return headerMime ? `返回了非图片响应 (${headerMime})` : '返回了非预期响应体';
}

export async function downloadFeishuMedia(
  client: lark.Client,
  options: {
    inboxRootDir: string;
    chatKey: string;
    messageId: string;
    imageKeys: string[];
    files: FeishuMediaFileRef[];
    source?: 'message' | 'quote';
    maxInlineImageBytes?: number;
    onLog?: (msg: string) => void;
    onWarning?: (msg: string) => void;
  },
): Promise<InboundAttachment[]> {
  const attachments: InboundAttachment[] = [];
  if (options.imageKeys.length === 0 && options.files.length === 0) {
    return attachments;
  }

  const chatInbox = resolveWithinDir(options.inboxRootDir, sanitizeSegment(options.chatKey));
  ensureDir(chatInbox);
  const maxInlineImageBytes = options.maxInlineImageBytes ?? MAX_INLINE_IMAGE_BYTES;
  const sourceField = options.source ? { source: options.source } : {};

  const uniqueImageKeys = Array.from(new Set(options.imageKeys.filter(Boolean)));
  for (const imageKey of uniqueImageKeys) {
    try {
      const { buf, contentType } = await withAbortableTimeout(
        FILE_DOWNLOAD_TIMEOUT_MS,
        'image download',
        async (signal) => {
          const resp = await client.im.v1.messageResource.get({
            path: { message_id: options.messageId, file_key: imageKey },
            params: { type: 'image' },
          });
          return {
            buf: await readResourceStreamToBuffer(resp, MAX_FEISHU_MEDIA_BYTES, signal),
            contentType: extractContentTypeHeader(resp),
          };
        },
      );

      if (looksLikeErrorPayload(buf, contentType)) {
        const reason = describeErrorPayload(buf, contentType);
        options.onLog?.(`[feishu:media] image ${imageKey} rejected: ${reason}`);
        options.onWarning?.(`图片 ${imageKey} 下载失败：${reason}`);
        continue;
      }

      const detected = resolveImageFormat(buf, contentType);
      const magicDetected = detectImageFormatFromBuffer(buf);

      if (detected) {
        const fileName = `${sanitizeSegment(imageKey)}${detected.ext}`;
        const localPath = resolveWithinDir(chatInbox, fileName);
        writeFileSync(localPath, buf);

        if (magicDetected && isAcpSupportedImageMime(magicDetected.mimeType)) {
          if (buf.length <= maxInlineImageBytes) {
            attachments.push({
              kind: 'image',
              fileName,
              mimeType: magicDetected.mimeType,
              localPath,
              base64Data: buf.toString('base64'),
              ...sourceField,
            });
          } else {
            const sizeMb = (buf.length / (1024 * 1024)).toFixed(1);
            attachments.push({
              kind: 'image',
              fileName,
              mimeType: magicDetected.mimeType,
              localPath,
              note: `图片体积 ${sizeMb} MB 超过内联上限，已保存为本地文件`,
              ...sourceField,
            });
          }
        } else {
          attachments.push({
            kind: 'image',
            fileName,
            mimeType: detected.mimeType,
            localPath,
            note: `格式 ${detected.mimeType} 不直接支持多模态视觉块，已保存为本地文件`,
            ...sourceField,
          });
        }
      } else {
        const fileName = `${sanitizeSegment(imageKey)}.bin`;
        const localPath = resolveWithinDir(chatInbox, fileName);
        writeFileSync(localPath, buf);
        attachments.push({
          kind: 'file',
          fileName,
          localPath,
          note: '未能识别图片格式，已按普通文件保存',
          ...sourceField,
        });
      }
    } catch (err) {
      const msg = mapMediaError('图片下载', err).message;
      options.onLog?.(`[feishu:media] image ${imageKey} failed: ${msg}`);
      options.onWarning?.(`图片 ${imageKey} 下载失败：${msg}`);
    }
  }

  const seenFiles = new Set<string>();
  for (const file of options.files) {
    if (!file.fileKey || seenFiles.has(file.fileKey)) continue;
    seenFiles.add(file.fileKey);

    try {
      const buf = await withAbortableTimeout(
        FILE_DOWNLOAD_TIMEOUT_MS,
        'file download',
        async (signal) => {
          const resp = await client.im.v1.messageResource.get({
            path: { message_id: options.messageId, file_key: file.fileKey },
            params: { type: file.resourceType ?? 'file' },
          });
          return await readResourceStreamToBuffer(resp, MAX_FEISHU_MEDIA_BYTES, signal);
        },
      );

      if (buf.length === 0) {
        options.onLog?.(`[feishu:media] file ${file.fileKey} returned empty body`);
        options.onWarning?.(`附件 ${file.fileName} 下载失败：返回内容为空`);
        continue;
      }

      const safeName = `${sanitizeSegment(file.fileKey)}_${sanitizeSegment(file.fileName)}`;
      const localPath = resolveWithinDir(chatInbox, safeName);
      writeFileSync(localPath, buf);

      if (!file.mediaKind || file.mediaKind === 'file') {
        const magicImage = detectImageFormatFromBuffer(buf);
        if (magicImage) {
          if (isAcpSupportedImageMime(magicImage.mimeType) && buf.length <= maxInlineImageBytes) {
            attachments.push({
              kind: 'image',
              fileName: file.fileName,
              mimeType: magicImage.mimeType,
              localPath,
              base64Data: buf.toString('base64'),
              ...sourceField,
            });
          } else {
            const sizeMb = (buf.length / (1024 * 1024)).toFixed(1);
            const note =
              buf.length > maxInlineImageBytes
                ? `图片文件体积 ${sizeMb} MB 超过内联上限，已保存为本地文件`
                : `图片格式 ${magicImage.mimeType} 不直接支持多模态视觉块，已保存为本地文件`;
            attachments.push({
              kind: 'file',
              fileName: file.fileName,
              mimeType: magicImage.mimeType,
              localPath,
              mediaKind: 'file',
              note,
              ...sourceField,
            });
          }
          continue;
        }
      }

      attachments.push({
        kind: 'file',
        fileName: file.fileName,
        localPath,
        mediaKind: file.mediaKind ?? 'file',
        ...sourceField,
      });
    } catch (err) {
      const msg = mapMediaError('附件下载', err).message;
      options.onLog?.(`[feishu:media] file ${file.fileKey} failed: ${msg}`);
      options.onWarning?.(`附件 ${file.fileName} 下载失败：${msg}`);
    }
  }

  return attachments;
}

async function readResourceStreamToBuffer(
  resp: unknown,
  maxBytes = MAX_FEISHU_MEDIA_BYTES,
  signal?: AbortSignal,
): Promise<Buffer> {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('Feishu media download aborted');
  }
  if (Buffer.isBuffer(resp)) {
    if (resp.length > maxBytes) {
      throw new Error(`文件体积超过上限 (${Math.round(maxBytes / (1024 * 1024))} MB)`);
    }
    return resp;
  }
  if (resp && typeof (resp as { getReadableStream?: () => NodeJS.ReadableStream }).getReadableStream === 'function') {
    const stream = (resp as { getReadableStream: () => NodeJS.ReadableStream }).getReadableStream();
    const destroyStream = () => {
      const destroyable = stream as unknown as { destroy?: () => void };
      if (typeof destroyable.destroy === 'function') {
        destroyable.destroy();
      }
    };
    const onAbort = () => {
      destroyStream();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for await (const chunk of stream) {
        if (signal?.aborted) {
          destroyStream();
          throw signal.reason instanceof Error
            ? signal.reason
            : new Error('Feishu media download aborted');
        }
        const buf = Buffer.isBuffer(chunk)
          ? chunk
          : typeof chunk === 'string'
            ? Buffer.from(chunk, 'utf8')
            : Buffer.from(chunk);
        total += buf.length;
        if (total > maxBytes) {
          destroyStream();
          throw new Error(`文件体积超过上限 (${Math.round(maxBytes / (1024 * 1024))} MB)`);
        }
        chunks.push(buf);
      }
      return Buffer.concat(chunks);
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }
  if (resp && typeof (resp as { writeFile?: (p: string) => Promise<void> }).writeFile === 'function') {
    throw new Error('Unsupported stream response shape without getReadableStream');
  }
  throw new Error('Empty Feishu media response');
}

export async function sendFeishuArtifact(
  client: lark.Client,
  target: DeliveryTarget,
  artifact: OutboundArtifact,
): Promise<void> {
  const st = statSync(artifact.filePath);
  if (!st.isFile()) {
    throw new Error(`目标路径不是普通文件: ${artifact.fileName}`);
  }
  if (st.size === 0) {
    throw new Error(`文件为空，飞书拒绝发送空文件: ${artifact.fileName}`);
  }
  if (st.size > MAX_FEISHU_UPLOAD_BYTES) {
    const sizeMb = (st.size / (1024 * 1024)).toFixed(1);
    const limitMb = Math.round(MAX_FEISHU_UPLOAD_BYTES / (1024 * 1024));
    throw new Error(`文件体积 ${sizeMb} MB 超过飞书发送上限 (${limitMb} MB): ${artifact.fileName}`);
  }
  const bytes = readFileSync(artifact.filePath);
  if (bytes.length === 0) {
    throw new Error(`文件为空，飞书拒绝发送空文件: ${artifact.fileName}`);
  }

  let resourceKey: string | undefined;
  try {
    if (artifact.kind === 'image') {
      const up = await withTimeout(
        client.im.v1.image.create({
          data: { image_type: 'message', image: bytes },
        }),
        FILE_UPLOAD_TIMEOUT_MS,
        'image upload',
      );
      resourceKey = up?.image_key ?? (up as { data?: { image_key?: string } })?.data?.image_key;
    } else {
      const up = await withTimeout(
        client.im.v1.file.create({
          data: { file_type: 'stream', file_name: artifact.fileName, file: bytes },
        }),
        FILE_UPLOAD_TIMEOUT_MS,
        'file upload',
      );
      resourceKey = up?.file_key ?? (up as { data?: { file_key?: string } })?.data?.file_key;
    }
  } catch (err) {
    throw mapMediaError('文件上传', err);
  }

  if (!resourceKey) {
    throw new Error(`飞书上传未返回资源 key: ${artifact.fileName}`);
  }

  const msgType = artifact.kind === 'image' ? 'image' : 'file';
  const content = JSON.stringify(
    artifact.kind === 'image' ? { image_key: resourceKey } : { file_key: resourceKey },
  );
  const uuid = createHash('sha256')
    .update(`${target.chatKey}:${artifact.filePath}:${Date.now()}`)
    .digest('hex')
    .slice(0, 32);

  const sendOnce = () =>
    target.replyToMessageId
      ? client.im.v1.message.reply({
          path: { message_id: target.replyToMessageId },
          data: {
            msg_type: msgType,
            content,
            uuid,
            ...(target.replyInThread ? { reply_in_thread: true } : {}),
          },
        })
      : client.im.v1.message.create({
          params: { receive_id_type: 'chat_id' },
          data: {
            receive_id: target.chatId,
            msg_type: msgType,
            content,
            uuid,
          },
        });

  let resp: { code?: number; msg?: string } | undefined;
  try {
    resp = await withTimeout(sendOnce(), FILE_SEND_TIMEOUT_MS, 'artifact message send');
  } catch (err) {
    if (extractFeishuCode(err) === 230049) {
      resp = await withTimeout(sendOnce(), FILE_SEND_TIMEOUT_MS, 'artifact message retry');
    } else {
      throw mapMediaError('文件消息发送', err);
    }
  }

  if (resp?.code && resp.code !== 0) {
    if (resp.code === 230049) {
      resp = await withTimeout(sendOnce(), FILE_SEND_TIMEOUT_MS, 'artifact message retry');
    }
    if (resp?.code && resp.code !== 0) {
      throw mapMediaError('文件消息发送', new Error(resp.msg ?? ''), resp.code);
    }
  }

  if (artifact.caption?.trim()) {
    const captionText = artifact.caption.trim();
    const sendCaptionOnce = () =>
      target.replyToMessageId
        ? client.im.v1.message.reply({
            path: { message_id: target.replyToMessageId },
            data: {
              msg_type: 'text',
              content: JSON.stringify({ text: captionText }),
              ...(target.replyInThread ? { reply_in_thread: true } : {}),
            },
          })
        : client.im.v1.message.create({
            params: { receive_id_type: 'chat_id' },
            data: {
              receive_id: target.chatId,
              msg_type: 'text',
              content: JSON.stringify({ text: captionText }),
            },
          });
    try {
      const capResp = await withTimeout(
        sendCaptionOnce(),
        FILE_SEND_TIMEOUT_MS,
        'artifact caption send',
      );
      if (capResp?.code && capResp.code !== 0) {
        console.warn(
          `[agy-bot] Feishu artifact caption failed after file delivered (code=${capResp.code}): ${capResp.msg ?? 'unknown'}`,
        );
      }
    } catch (err) {
      console.warn(
        `[agy-bot] Feishu artifact caption error after file delivered: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
