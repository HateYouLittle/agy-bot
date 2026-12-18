import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { detectImageFormatFromBuffer } from '../../semantic/image-mime.js';
import type { DeliveryTarget, InboundAttachment, OutboundArtifact } from '../../semantic/types.js';
import type { WeixinApi, WeixinMessage } from './weixin-api.js';
import type { WeixinSendBudget } from './weixin-render.js';
import type { WeixinChannelStateStore } from './weixin-state.js';

export const MAX_INBOUND_MEDIA_BYTES = 25 * 1024 * 1024;

const KNOWN_IMAGE_EXTENSION = /\.(?:jpe?g|png|webp|gif|bmp|tiff?|ico|heic|heif|avif|svg)$/i;

function sanitizeSegment(value: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9._-]/g, '_');
  return cleaned || 'file';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function imageFileName(rawName: string, ext: string): string {
  const sanitized = sanitizeSegment(rawName || 'image');
  if (sanitized.toLowerCase().endsWith(ext.toLowerCase())) return sanitized;
  if (KNOWN_IMAGE_EXTENSION.test(sanitized)) {
    const normalized = sanitized.replace(KNOWN_IMAGE_EXTENSION, '');
    if (normalized) return `${normalized}${ext}`;
  }
  return `${sanitized}${ext}`;
}

export interface DownloadWeixinInboundMediaOptions {
  maxBytes?: number;
  signal?: AbortSignal;
  warnings?: string[];
  onLog?: (message: string) => void;
}

export interface DownloadWeixinInboundMediaResult {
  attachments: InboundAttachment[];
  warnings: string[];
}

export async function downloadWeixinInboundMedia(
  api: Pick<WeixinApi, 'inboundImages' | 'inboundFiles'>,
  message: WeixinMessage,
  target: DeliveryTarget,
  inboxDir: string,
  options: DownloadWeixinInboundMediaOptions = {},
): Promise<DownloadWeixinInboundMediaResult> {
  const attachments: InboundAttachment[] = [];
  const warnings = options.warnings ?? [];
  const maxBytes = options.maxBytes ?? MAX_INBOUND_MEDIA_BYTES;
  const chatDir = join(inboxDir, sanitizeSegment(target.chatKey));
  const ensureChatDir = () => {
    try {
      mkdirSync(chatDir, { recursive: true });
    } catch (error) {
      options.onLog?.(`[weixin:media] create inbox dir failed: ${errorMessage(error)}`);
    }
  };

  for (const [index, image] of api.inboundImages(message).entries()) {
    try {
      const bytes = await image.load({ signal: options.signal, maxBytes });
      if (bytes.byteLength > maxBytes) {
        throw new Error(`图片超过 ${Math.round(maxBytes / (1024 * 1024))}MB 限制`);
      }
      const detected = detectImageFormatFromBuffer(bytes);
      const mimeType = detected?.mimeType ?? 'image/png';
      const ext = detected?.ext ?? '.png';
      const fileName = imageFileName(image.name, ext);
      ensureChatDir();
      const localPath = join(chatDir, fileName);
      writeFileSync(localPath, bytes);
      attachments.push({
        kind: 'image',
        fileName,
        mimeType,
        localPath,
        base64Data: bytes.toString('base64'),
        source: 'message',
      });
    } catch (error) {
      const warning = `图片 ${index + 1} 下载失败：${errorMessage(error)}`;
      warnings.push(warning);
      options.onLog?.(`[weixin:media] ${warning}`);
    }
  }

  for (const [index, file] of api.inboundFiles(message).entries()) {
    try {
      if (typeof file.size === 'number' && Number.isFinite(file.size) && file.size > maxBytes) {
        throw new Error(`文件超过 ${Math.round(maxBytes / (1024 * 1024))}MB 限制`);
      }
      const bytes = await file.load({ signal: options.signal });
      if (bytes.byteLength > maxBytes) {
        throw new Error(`文件超过 ${Math.round(maxBytes / (1024 * 1024))}MB 限制`);
      }
      const rawName = file.name || `file-${index + 1}`;
      const safeName = sanitizeSegment(rawName);
      ensureChatDir();
      const localPath = join(chatDir, safeName);
      writeFileSync(localPath, bytes);
      attachments.push({
        kind: 'file',
        fileName: rawName,
        localPath,
        source: 'message',
        mediaKind: 'file',
      });
    } catch (error) {
      const warning = `文件 ${index + 1} 下载失败：${errorMessage(error)}`;
      warnings.push(warning);
      options.onLog?.(`[weixin:media] ${warning}`);
    }
  }

  return { attachments, warnings };
}

export interface SendWeixinArtifactOptions {
  api: Pick<WeixinApi, 'sendImage' | 'sendFile' | 'sendText'>;
  baseUrl: string;
  token: string;
  target: DeliveryTarget;
  artifact: OutboundArtifact;
  state: Pick<WeixinChannelStateStore, 'getContextToken' | 'recordOutbound'>;
  budget: WeixinSendBudget;
  sendCaption?: (caption: string) => Promise<void> | void;
}

export async function sendWeixinArtifact({
  api,
  baseUrl,
  token,
  target,
  artifact,
  state,
  budget,
  sendCaption,
}: SendWeixinArtifactOptions): Promise<void> {
  if (budget.remaining(target.chatId) <= 0) {
    throw new Error('微信发送额度已用尽，请回复任意消息后再试。');
  }

  try {
    const bytes = readFileSync(artifact.filePath);
    const file = { fileName: artifact.fileName, bytes };
    const contextToken = state.getContextToken(target.chatId);
    const result =
      artifact.kind === 'image'
        ? await api.sendImage({
            baseUrl,
            token,
            toUserId: target.chatId,
            file,
            contextToken,
          })
        : await api.sendFile({
            baseUrl,
            token,
            toUserId: target.chatId,
            file,
            contextToken,
          });
    budget.consume(target.chatId, 1);
    if (result?.messageId) {
      const label = artifact.kind === 'image' ? '[图片]' : '[文件]';
      await state
        .recordOutbound(result.messageId, `${label} ${artifact.fileName}`, Date.now())
        .catch(() => undefined);
    }

    const caption = artifact.caption?.trim();
    if (caption && budget.remaining(target.chatId) > 0) {
      if (sendCaption) {
        await sendCaption(caption);
      } else {
        const resp = await api.sendText({
          baseUrl,
          token,
          toUserId: target.chatId,
          text: caption,
          contextToken: state.getContextToken(target.chatId),
        });
        budget.consume(target.chatId, 1);
        const id = resp?.providerMessageIds?.[0];
        if (id) {
          await state.recordOutbound(id, caption, Date.now()).catch(() => undefined);
        }
      }
    }
  } catch (error) {
    if (token) {
      if (error instanceof Error && error.message.includes(token)) {
        error.message = error.message.split(token).join('[redacted]');
      } else if (typeof error === 'string' && error.includes(token)) {
        throw new Error(error.split(token).join('[redacted]'));
      }
    }
    throw error;
  }
}
