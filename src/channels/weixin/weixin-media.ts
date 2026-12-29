import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { detectImageFormatFromBuffer } from '../../semantic/image-mime.js';
import type { DeliveryTarget, InboundAttachment, OutboundArtifact } from '../../semantic/types.js';
import type { WeixinApi, WeixinMessage } from './weixin-api.js';
import type { WeixinSendBudget } from './weixin-render.js';
import type { WeixinChannelStateStore } from './weixin-state.js';

export const MAX_INBOUND_MEDIA_BYTES = 25 * 1024 * 1024;
export const MAX_OUTBOUND_ARTIFACT_BYTES = 30 * 1024 * 1024;

const KNOWN_IMAGE_EXTENSION = /\.(?:jpe?g|png|webp|gif|bmp|tiff?|ico|heic|heif|avif|svg)$/i;
const KNOWN_VIDEO_EXTENSION = /\.(?:mp4|mov|m4v|webm|mkv|avi)$/i;
const OUTBOUND_NATIVE_VIDEO_EXTENSION = /\.(?:mp4|mov|m4v|webm)$/i;
const KNOWN_AUDIO_EXTENSION = /\.(?:silk|amr|mp3|wav|ogg|opus|m4a|aac|flac)$/i;

function sanitizeSegment(value: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9._-]/g, '_');
  if (!cleaned) return 'file';
  if (cleaned === '.' || cleaned === '..') return '_';
  return cleaned;
}

function uniqueDiskFileName(baseFileName: string): string {
  const safeBase = sanitizeSegment(baseFileName);
  return `${Date.now()}-${randomBytes(4).toString('hex')}-${safeBase}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function ensureTypedFileName(
  rawName: string,
  fallbackBase: string,
  ext: string,
  knownExtRe: RegExp,
): string {
  const sanitized = sanitizeSegment(rawName || fallbackBase);
  if (sanitized.toLowerCase().endsWith(ext.toLowerCase())) return sanitized;
  if (knownExtRe.test(sanitized)) {
    const normalized = sanitized.replace(knownExtRe, '');
    if (normalized) return `${normalized}${ext}`;
  }
  return `${sanitized}${ext}`;
}

function imageFileName(rawName: string, ext: string): string {
  return ensureTypedFileName(rawName, 'image', ext, KNOWN_IMAGE_EXTENSION);
}

function detectVideoFormat(bytes: Buffer): { ext: string; mimeType: string } {
  if (bytes.byteLength >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return { ext: '.webm', mimeType: 'video/webm' };
  }
  if (bytes.byteLength >= 12 && bytes.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = bytes.subarray(8, 12).toString('ascii');
    if (brand === 'qt  ') return { ext: '.mov', mimeType: 'video/quicktime' };
    return { ext: '.mp4', mimeType: 'video/mp4' };
  }
  return { ext: '.mp4', mimeType: 'video/mp4' };
}

function detectAudioFormat(bytes: Buffer): { ext: string; mimeType: string } {
  const head = bytes.subarray(0, 16).toString('ascii');
  if (head.includes('#!SILK_V3')) return { ext: '.silk', mimeType: 'audio/silk' };
  if (head.startsWith('#!AMR')) return { ext: '.amr', mimeType: 'audio/amr' };
  if (head.startsWith('RIFF') && bytes.subarray(8, 12).toString('ascii') === 'WAVE') {
    return { ext: '.wav', mimeType: 'audio/wav' };
  }
  if (head.startsWith('OggS')) return { ext: '.ogg', mimeType: 'audio/ogg' };
  if (head.startsWith('fLaC')) return { ext: '.flac', mimeType: 'audio/flac' };
  if (
    head.startsWith('ID3') ||
    (bytes.byteLength >= 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)
  ) {
    return { ext: '.mp3', mimeType: 'audio/mpeg' };
  }
  if (bytes.byteLength >= 12 && bytes.subarray(4, 8).toString('ascii') === 'ftyp') {
    return { ext: '.m4a', mimeType: 'audio/mp4' };
  }
  return { ext: '.silk', mimeType: 'audio/silk' };
}

/** Extract any quoted `ref_msg.message_item` as a synthetic WeixinMessage so media helpers can reuse it. */
function extractQuotedMediaMessage(message: WeixinMessage): WeixinMessage | null {
  for (const item of message?.item_list ?? []) {
    const ref = item?.ref_msg;
    if (!ref || typeof ref !== 'object') continue;
    const quotedItem = (ref as { message_item?: unknown }).message_item;
    if (quotedItem && typeof quotedItem === 'object') {
      return { item_list: [quotedItem as NonNullable<WeixinMessage['item_list']>[number]] };
    }
  }
  return null;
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
  api: Pick<WeixinApi, 'inboundImages' | 'inboundFiles'> &
    Partial<Pick<WeixinApi, 'inboundVideos' | 'inboundVoices'>>,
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

  const collectFromMessage = async (
    srcMessage: WeixinMessage,
    source: 'message' | 'quote',
  ): Promise<void> => {
    const prefix = source === 'quote' ? 'quote-' : '';
    const scopeLabel = source === 'quote' ? '引用' : '';

    for (const [index, image] of api.inboundImages(srcMessage).entries()) {
      try {
        const bytes = await image.load({ signal: options.signal, maxBytes });
        if (bytes.byteLength > maxBytes) {
          throw new Error(`图片超过 ${Math.round(maxBytes / (1024 * 1024))}MB 限制`);
        }
        const detected = detectImageFormatFromBuffer(bytes);
        const mimeType = detected?.mimeType ?? 'image/png';
        const ext = detected?.ext ?? '.png';
        const fileName = imageFileName(`${prefix}${image.name}`, ext);
        ensureChatDir();
        const localPath = join(chatDir, uniqueDiskFileName(fileName));
        writeFileSync(localPath, bytes);
        attachments.push({
          kind: 'image',
          fileName,
          mimeType,
          localPath,
          base64Data: bytes.toString('base64'),
          source,
        });
      } catch (error) {
        const warning = `${scopeLabel}图片 ${index + 1} 下载失败：${errorMessage(error)}`;
        warnings.push(warning);
        options.onLog?.(`[weixin:media] ${warning}`);
      }
    }

    for (const [index, file] of api.inboundFiles(srcMessage).entries()) {
      try {
        if (typeof file.size === 'number' && Number.isFinite(file.size) && file.size > maxBytes) {
          throw new Error(`文件超过 ${Math.round(maxBytes / (1024 * 1024))}MB 限制`);
        }
        const bytes = await file.load({ signal: options.signal, maxBytes });
        if (bytes.byteLength > maxBytes) {
          throw new Error(`文件超过 ${Math.round(maxBytes / (1024 * 1024))}MB 限制`);
        }
        const rawName = file.name || `file-${index + 1}`;
        const safeName = sanitizeSegment(`${prefix}${rawName}`);
        ensureChatDir();
        const localPath = join(chatDir, uniqueDiskFileName(safeName));
        writeFileSync(localPath, bytes);
        attachments.push({
          kind: 'file',
          fileName: rawName,
          localPath,
          source,
          mediaKind: 'file',
        });
      } catch (error) {
        const warning = `${scopeLabel}文件 ${index + 1} 下载失败：${errorMessage(error)}`;
        warnings.push(warning);
        options.onLog?.(`[weixin:media] ${warning}`);
      }
    }

    for (const [index, video] of (api.inboundVideos?.(srcMessage) ?? []).entries()) {
      try {
        if (typeof video.size === 'number' && Number.isFinite(video.size) && video.size > maxBytes) {
          throw new Error(`视频超过 ${Math.round(maxBytes / (1024 * 1024))}MB 限制`);
        }
        const bytes = await video.load({ signal: options.signal, maxBytes });
        if (bytes.byteLength > maxBytes) {
          throw new Error(`视频超过 ${Math.round(maxBytes / (1024 * 1024))}MB 限制`);
        }
        const detected = detectVideoFormat(bytes);
        const fileName = ensureTypedFileName(
          `${prefix}${video.name}`,
          'video',
          detected.ext,
          KNOWN_VIDEO_EXTENSION,
        );
        ensureChatDir();
        const localPath = join(chatDir, uniqueDiskFileName(fileName));
        writeFileSync(localPath, bytes);
        attachments.push({
          kind: 'file',
          fileName,
          mimeType: detected.mimeType,
          localPath,
          source,
          mediaKind: 'video',
        });
      } catch (error) {
        const warning = `${scopeLabel}视频 ${index + 1} 下载失败：${errorMessage(error)}`;
        warnings.push(warning);
        options.onLog?.(`[weixin:media] ${warning}`);
      }
    }

    // Download raw voice audio only when Weixin did not provide an inline transcript.
    for (const [index, voice] of (api.inboundVoices?.(srcMessage) ?? []).entries()) {
      if (voice.transcript) continue;
      try {
        if (typeof voice.size === 'number' && Number.isFinite(voice.size) && voice.size > maxBytes) {
          throw new Error(`语音超过 ${Math.round(maxBytes / (1024 * 1024))}MB 限制`);
        }
        const bytes = await voice.load({ signal: options.signal, maxBytes });
        if (bytes.byteLength > maxBytes) {
          throw new Error(`语音超过 ${Math.round(maxBytes / (1024 * 1024))}MB 限制`);
        }
        const detected = detectAudioFormat(bytes);
        const fileName = ensureTypedFileName(
          `${prefix}${voice.name}`,
          'voice',
          detected.ext,
          KNOWN_AUDIO_EXTENSION,
        );
        ensureChatDir();
        const localPath = join(chatDir, uniqueDiskFileName(fileName));
        writeFileSync(localPath, bytes);
        attachments.push({
          kind: 'file',
          fileName,
          mimeType: detected.mimeType,
          localPath,
          source,
          mediaKind: 'audio',
          note: '微信未附带语音转写文本，已保存原始音频文件',
        });
      } catch (error) {
        const warning = `${scopeLabel}语音 ${index + 1} 下载失败：${errorMessage(error)}`;
        warnings.push(warning);
        options.onLog?.(`[weixin:media] ${warning}`);
      }
    }
  };

  await collectFromMessage(message, 'message');
  const quotedMessage = extractQuotedMediaMessage(message);
  if (quotedMessage) {
    await collectFromMessage(quotedMessage, 'quote');
  }

  return { attachments, warnings };
}

export interface SendWeixinArtifactOptions {
  api: Pick<WeixinApi, 'sendImage' | 'sendFile' | 'sendText'> &
    Partial<Pick<WeixinApi, 'sendVideo'>>;
  baseUrl: string;
  token: string;
  target: DeliveryTarget;
  artifact: OutboundArtifact;
  state: Pick<WeixinChannelStateStore, 'getContextToken' | 'recordOutbound'>;
  budget: WeixinSendBudget;
  sendCaption?: (caption: string) => Promise<void> | void;
  onLog?: (message: string) => void;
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
  onLog,
}: SendWeixinArtifactOptions): Promise<void> {
  if (budget.remaining(target.chatId) <= 0) {
    throw new Error('微信发送额度已用尽，请回复任意消息后再试。');
  }

  try {
    const stats = statSync(artifact.filePath);
    if (!stats.isFile()) {
      throw new Error('附件路径不是常规文件，无法发送。');
    }
    if (stats.size > MAX_OUTBOUND_ARTIFACT_BYTES) {
      throw new Error(
        `文件超过微信发送大小上限（${Math.round(MAX_OUTBOUND_ARTIFACT_BYTES / (1024 * 1024))}MB）。`,
      );
    }
    const bytes = readFileSync(artifact.filePath);
    const file = { fileName: artifact.fileName, bytes };
    const contextToken = state.getContextToken(target.chatId);
    const isNativeVideo =
      artifact.kind !== 'image' &&
      typeof api.sendVideo === 'function' &&
      OUTBOUND_NATIVE_VIDEO_EXTENSION.test(artifact.fileName);

    let result: { messageId: string };
    let outboundLabel = artifact.kind === 'image' ? '[图片]' : '[文件]';

    if (artifact.kind === 'image') {
      result = await api.sendImage({
        baseUrl,
        token,
        toUserId: target.chatId,
        file,
        contextToken,
      });
    } else if (isNativeVideo) {
      try {
        result = await api.sendVideo!({
          baseUrl,
          token,
          toUserId: target.chatId,
          file,
          contextToken,
        });
        outboundLabel = '[视频]';
      } catch (videoError) {
        onLog?.(
          `[weixin:media] sendVideo failed for ${artifact.fileName}, falling back to sendFile: ${errorMessage(videoError)}`,
        );
        result = await api.sendFile({
          baseUrl,
          token,
          toUserId: target.chatId,
          file,
          contextToken,
        });
      }
    } else {
      result = await api.sendFile({
        baseUrl,
        token,
        toUserId: target.chatId,
        file,
        contextToken,
      });
    }

    budget.consume(target.chatId, 1);
    if (result?.messageId) {
      await state
        .recordOutbound(result.messageId, `${outboundLabel} ${artifact.fileName}`, Date.now())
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
