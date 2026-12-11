import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type * as lark from '@larksuiteoapi/node-sdk';
import { ensureDir } from '../../config/store.js';
import { resolveImageFormat } from '../../semantic/image-mime.js';
import type { DeliveryTarget, InboundAttachment, OutboundArtifact } from '../../semantic/types.js';
import { withTimeout } from './feishu-stream-card.js';

const FILE_UPLOAD_TIMEOUT_MS = 120_000;
const FILE_SEND_TIMEOUT_MS = 60_000;

const FEISHU_FILE_ERROR_MAP = new Map<number, string>([
  [99991672, '缺少 im:resource 文件读写权限，请在飞书开放平台开通 im:resource 权限。'],
  [234006, '文件体积超过飞书限制。'],
  [234010, '飞书不支持发送空文件。'],
  [230017, '飞书拒绝了该文件归属权。'],
  [230020, '飞书文件发送触发限流，请稍后再试。'],
  [230049, '飞书异步发送状态未确认。'],
  [230055, '飞书拒绝了该消息文件类型。'],
]);

function extractFeishuCode(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const obj = err as Record<string, unknown>;
  const code = Number(obj.code ?? (obj.response as Record<string, unknown> | undefined)?.data);
  return Number.isFinite(code) && code !== 0 ? code : undefined;
}

function mapMediaError(stage: string, err: unknown, code?: number): Error {
  const c = code ?? extractFeishuCode(err);
  const mapped = c ? FEISHU_FILE_ERROR_MAP.get(c) : undefined;
  const msg = mapped ?? `飞书${stage}失败${c ? ` (code=${c})` : ''}: ${err instanceof Error ? err.message : String(err)}`;
  return new Error(msg);
}

function sanitizeSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 80);
}

function extractContentTypeHeader(resp: unknown): string | undefined {
  if (!resp || typeof resp !== 'object') return undefined;
  const headers = (resp as { headers?: Record<string, unknown> }).headers;
  if (!headers || typeof headers !== 'object') return undefined;
  const raw = headers['content-type'] ?? headers['Content-Type'];
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw) && typeof raw[0] === 'string') return raw[0];
  return undefined;
}

export async function downloadFeishuMedia(
  client: lark.Client,
  options: {
    inboxRootDir: string;
    chatKey: string;
    messageId: string;
    imageKeys: string[];
    files: Array<{ fileKey: string; fileName: string }>;
  },
): Promise<InboundAttachment[]> {
  const attachments: InboundAttachment[] = [];
  if (options.imageKeys.length === 0 && options.files.length === 0) {
    return attachments;
  }

  const chatInbox = join(options.inboxRootDir, sanitizeSegment(options.chatKey));
  ensureDir(chatInbox);

  for (const imageKey of options.imageKeys) {
    try {
      const resp = await client.im.v1.messageResource.get({
        path: { message_id: options.messageId, file_key: imageKey },
        params: { type: 'image' },
      });
      const buf = await readResourceStreamToBuffer(resp);
      const detected = resolveImageFormat(buf, extractContentTypeHeader(resp));
      const fileName = `${sanitizeSegment(imageKey)}${detected.ext}`;
      const localPath = join(chatInbox, fileName);
      writeFileSync(localPath, buf);
      attachments.push({
        kind: 'image',
        fileName,
        mimeType: detected.mimeType,
        localPath,
        base64Data: buf.toString('base64'),
      });
    } catch {
      // Non-fatal: continue with remaining attachments
    }
  }

  for (const file of options.files) {
    try {
      const resp = await client.im.v1.messageResource.get({
        path: { message_id: options.messageId, file_key: file.fileKey },
        params: { type: 'file' },
      });
      const buf = await readResourceStreamToBuffer(resp);
      const safeName = `${sanitizeSegment(file.fileKey)}_${sanitizeSegment(file.fileName)}`;
      const localPath = join(chatInbox, safeName);
      writeFileSync(localPath, buf);
      attachments.push({
        kind: 'file',
        fileName: file.fileName,
        localPath,
      });
    } catch {
      // Non-fatal
    }
  }

  return attachments;
}

async function readResourceStreamToBuffer(resp: unknown): Promise<Buffer> {
  if (Buffer.isBuffer(resp)) return resp;
  if (resp && typeof (resp as { getReadableStream?: () => NodeJS.ReadableStream }).getReadableStream === 'function') {
    const stream = (resp as { getReadableStream: () => NodeJS.ReadableStream }).getReadableStream();
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(
        Buffer.isBuffer(chunk)
          ? chunk
          : typeof chunk === 'string'
            ? Buffer.from(chunk, 'utf8')
            : Buffer.from(chunk),
      );
    }
    return Buffer.concat(chunks);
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
    await client.im.v1.message.create({
      params: { receive_id_type: 'chat_id' },
      data: {
        receive_id: target.chatId,
        msg_type: 'text',
        content: JSON.stringify({ text: artifact.caption.trim() }),
      },
    });
  }
}
