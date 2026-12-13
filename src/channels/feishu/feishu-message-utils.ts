import type { DeliveryTarget } from '../../semantic/types.js';

export interface FeishuMediaFileRef {
  fileKey: string;
  fileName: string;
  resourceType?: 'file' | 'image';
  mediaKind?: 'file' | 'audio' | 'video';
}

export interface ParsedFeishuMessage {
  text: string;
  mentionsBot: boolean;
  imageKeys: string[];
  files: FeishuMediaFileRef[];
  isMergeForward?: boolean;
  notice?: string;
}

export interface FeishuMessageGetItem {
  message_id?: string;
  msg_type?: string;
  body?: { content?: string };
  sender?: { id?: string; sender_type?: string };
}

export function buildFeishuChatKey(
  channelId: string,
  chatType: 'p2p' | 'group',
  chatId: string,
  threadId?: string,
): string {
  const base = `${channelId}:${chatType}:${chatId}`;
  return threadId ? `${base}:topic:${threadId}` : base;
}

export function buildFeishuTarget(input: {
  channelId: string;
  chatId: string;
  chatType: 'p2p' | 'group';
  messageId?: string;
  threadId?: string;
}): DeliveryTarget {
  return {
    channelId: input.channelId,
    channelType: 'feishu',
    chatId: input.chatId,
    chatType: input.chatType,
    replyToMessageId: input.messageId,
    threadId: input.threadId,
    replyInThread: Boolean(input.threadId),
    chatKey: buildFeishuChatKey(input.channelId, input.chatType, input.chatId, input.threadId),
  };
}

export function stripFeishuMentions(text: string): string {
  return text.replace(/@_user_\d+\s*/g, '').replace(/@_all\s*/g, '').trim();
}

function resolvePostLocaleBlock(rawContent: Record<string, unknown>): Record<string, unknown> {
  if (Array.isArray(rawContent.content)) {
    return rawContent;
  }
  for (const key of ['zh_cn', 'en_us', 'ja_jp']) {
    const candidate = rawContent[key];
    if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
      return candidate as Record<string, unknown>;
    }
  }
  for (const value of Object.values(rawContent)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const rec = value as Record<string, unknown>;
      if (Array.isArray(rec.content) || typeof rec.title === 'string') {
        return rec;
      }
    }
  }
  return rawContent;
}

function renderInlinePostElement(
  elem: Record<string, unknown>,
  pushImageKey: (key: string) => void,
  pushFile: (file: FeishuMediaFileRef) => void,
): { inline?: string; block?: string } {
  const tag = typeof elem.tag === 'string' ? elem.tag : '';
  if (tag === 'text' && typeof elem.text === 'string') {
    return { inline: elem.text };
  }
  if (tag === 'md' && typeof elem.text === 'string') {
    return { inline: elem.text };
  }
  if (tag === 'a' && typeof elem.href === 'string') {
    return { inline: `[${String(elem.text ?? elem.href)}](${elem.href})` };
  }
  if (tag === 'at') {
    const label = typeof elem.user_name === 'string'
      ? elem.user_name
      : typeof elem.user_id === 'string'
        ? elem.user_id
        : 'user';
    return { inline: `@${label} ` };
  }
  if (tag === 'emotion' && typeof elem.emoji_type === 'string') {
    return { inline: `[${elem.emoji_type}]` };
  }
  if (tag === 'img' && typeof elem.image_key === 'string' && elem.image_key) {
    pushImageKey(elem.image_key);
    return {};
  }
  if (tag === 'media') {
    if (typeof elem.file_key === 'string' && elem.file_key) {
      pushFile({
        fileKey: elem.file_key,
        fileName: `${elem.file_key}.mp4`,
        mediaKind: 'video',
      });
    }
    if (typeof elem.image_key === 'string' && elem.image_key) {
      pushImageKey(elem.image_key);
    }
    return {};
  }
  if (tag === 'code_block') {
    const lang = typeof elem.language === 'string' ? elem.language : '';
    const codeText = typeof elem.text === 'string' ? elem.text : '';
    return codeText ? { block: `\`\`\`${lang}\n${codeText}\n\`\`\`` } : {};
  }
  if (tag === 'hr') {
    return { block: '---' };
  }
  return {};
}

export function extractPostContent(rawContent: Record<string, unknown>): {
  text: string;
  imageKeys: string[];
  files: FeishuMediaFileRef[];
} {
  const imageKeys: string[] = [];
  const seenImages = new Set<string>();
  const files: FeishuMediaFileRef[] = [];
  const seenFiles = new Set<string>();
  const lines: string[] = [];

  const pushImageKey = (key: string) => {
    if (!key || seenImages.has(key)) return;
    seenImages.add(key);
    imageKeys.push(key);
  };
  const pushFile = (file: FeishuMediaFileRef) => {
    if (!file.fileKey || seenFiles.has(file.fileKey)) return;
    seenFiles.add(file.fileKey);
    files.push(file);
  };

  const localeBlock = resolvePostLocaleBlock(rawContent);

  if (typeof localeBlock.title === 'string' && localeBlock.title.trim()) {
    lines.push(localeBlock.title.trim());
  }

  const paragraphs = Array.isArray(localeBlock.content) ? localeBlock.content : [];
  for (const para of paragraphs) {
    if (!Array.isArray(para)) continue;
    let line = '';
    for (const elem of para as Array<Record<string, unknown>>) {
      if (!elem || typeof elem !== 'object') continue;
      const rendered = renderInlinePostElement(elem, pushImageKey, pushFile);
      if (rendered.inline) {
        line += rendered.inline;
      }
      if (rendered.block) {
        if (line.trim()) {
          lines.push(line.trim());
          line = '';
        }
        lines.push(rendered.block);
      }
    }
    if (line.trim()) lines.push(line.trim());
  }

  return { text: stripFeishuMentions(lines.join('\n')), imageKeys, files };
}

export function extractPostTextAndImages(rawContent: Record<string, unknown>): {
  text: string;
  imageKeys: string[];
} {
  const { text, imageKeys } = extractPostContent(rawContent);
  return { text, imageKeys };
}

function renderCardInlineArray(nodes: unknown[], lines: string[]): void {
  let line = '';
  for (const item of nodes) {
    if (!item || typeof item !== 'object') continue;
    const elem = item as Record<string, unknown>;
    const tag = typeof elem.tag === 'string' ? elem.tag : '';
    if (tag === 'text' && typeof elem.text === 'string') {
      line += elem.text;
    } else if (tag === 'md' && typeof elem.text === 'string') {
      line += elem.text;
    } else if (tag === 'a' && typeof elem.href === 'string') {
      line += `[${String(elem.text ?? elem.href)}](${elem.href})`;
    } else if (tag === 'at') {
      const label = typeof elem.user_name === 'string'
        ? elem.user_name
        : typeof elem.user_id === 'string'
          ? elem.user_id
          : 'user';
      line += `@${label} `;
    } else if (tag === 'emotion' && typeof elem.emoji_type === 'string') {
      line += `[${elem.emoji_type}]`;
    } else if (tag === 'img') {
      line += '[图片]';
    } else if (tag === 'code_block' && typeof elem.text === 'string') {
      if (line.trim()) {
        lines.push(line.trim());
        line = '';
      }
      const lang = typeof elem.language === 'string' ? elem.language : '';
      lines.push(`\`\`\`${lang}\n${elem.text}\n\`\`\``);
    } else if (typeof elem.text === 'string') {
      line += elem.text;
    } else if (typeof elem.content === 'string') {
      line += elem.content;
    }
  }
  if (line.trim()) lines.push(line.trim());
}

function walkCardElements(elements: unknown, lines: string[]): void {
  if (!Array.isArray(elements)) return;
  for (const elem of elements) {
    if (Array.isArray(elem)) {
      renderCardInlineArray(elem, lines);
      continue;
    }
    if (!elem || typeof elem !== 'object') continue;
    const rec = elem as Record<string, unknown>;
    const tag = typeof rec.tag === 'string' ? rec.tag : '';

    if (tag === 'markdown' || tag === 'lark_md' || tag === 'plain_text') {
      const text = typeof rec.content === 'string'
        ? rec.content
        : typeof rec.text === 'string'
          ? rec.text
          : '';
      if (text.trim()) lines.push(text.trim());
      continue;
    }

    if (tag === 'div') {
      const textObj = rec.text as Record<string, unknown> | undefined;
      const mainText = typeof textObj?.content === 'string'
        ? textObj.content
        : typeof textObj?.text === 'string'
          ? textObj.text
          : '';
      if (mainText.trim()) lines.push(mainText.trim());
      if (Array.isArray(rec.fields)) {
        for (const field of rec.fields) {
          if (!field || typeof field !== 'object') continue;
          const fieldText = (field as Record<string, unknown>).text as Record<string, unknown> | undefined;
          const content = typeof fieldText?.content === 'string'
            ? fieldText.content
            : typeof fieldText?.text === 'string'
              ? fieldText.text
              : '';
          if (content.trim()) lines.push(content.trim());
        }
      }
      continue;
    }

    if (tag === 'note') {
      walkCardElements(rec.elements, lines);
      continue;
    }

    if (tag === 'column_set' && Array.isArray(rec.columns)) {
      for (const col of rec.columns) {
        if (col && typeof col === 'object') {
          walkCardElements((col as Record<string, unknown>).elements, lines);
        }
      }
      continue;
    }

    if (tag === 'collapsible_panel') {
      const header = rec.header as Record<string, unknown> | undefined;
      const titleObj = header?.title as Record<string, unknown> | undefined;
      if (typeof titleObj?.content === 'string' && titleObj.content.trim()) {
        lines.push(titleObj.content.trim());
      }
      walkCardElements(rec.elements, lines);
      continue;
    }

    if (tag === 'img') {
      lines.push('[图片]');
      continue;
    }

    if (typeof rec.content === 'string' && rec.content.trim()) {
      lines.push(rec.content.trim());
    } else if (typeof rec.text === 'string' && rec.text.trim()) {
      lines.push(rec.text.trim());
    }
    if (Array.isArray(rec.elements)) {
      walkCardElements(rec.elements, lines);
    }
  }
}

/** Extract readable text from Feishu interactive cards (Schema 2.0, 1.0, or simplified message.get payload). */
export function extractInteractiveCardContent(rawContent: Record<string, unknown>): string {
  const lines: string[] = [];

  if (typeof rawContent.title === 'string' && rawContent.title.trim()) {
    lines.push(rawContent.title.trim());
  }

  const header = rawContent.header as Record<string, unknown> | undefined;
  if (header && typeof header === 'object') {
    const titleObj = header.title as Record<string, unknown> | undefined;
    const subtitleObj = header.subtitle as Record<string, unknown> | undefined;
    if (typeof titleObj?.content === 'string' && titleObj.content.trim()) {
      lines.push(titleObj.content.trim());
    }
    if (typeof subtitleObj?.content === 'string' && subtitleObj.content.trim()) {
      lines.push(subtitleObj.content.trim());
    }
  }

  const body = rawContent.body as Record<string, unknown> | undefined;
  if (body && Array.isArray(body.elements)) {
    walkCardElements(body.elements, lines);
  }
  if (Array.isArray(rawContent.elements)) {
    walkCardElements(rawContent.elements, lines);
  }

  return stripFeishuMentions(lines.join('\n'));
}

/** Format sub-messages returned by Feishu message.get for a merge_forward message. */
export function formatMergeForwardItems(
  items: FeishuMessageGetItem[],
  containerMessageId?: string,
): string {
  const lines: string[] = [];
  for (const item of items) {
    if (item.msg_type === 'merge_forward') continue;
    if (containerMessageId && item.message_id === containerMessageId) continue;
    const sub = parseFeishuInboundContent(
      item.msg_type ?? 'text',
      item.body?.content ?? '{}',
      undefined,
      undefined,
      { isQuote: true },
    );
    const senderPrefix = item.sender?.id ? `[${item.sender.id}] ` : '';
    if (sub.text) {
      lines.push(`- ${senderPrefix}${sub.text}`);
    }
  }
  return lines.length > 0 ? `[合并转发消息]\n${lines.join('\n')}` : '[合并转发消息]';
}

function formatDurationLabel(durationMs: unknown): string {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs <= 0) {
    return '';
  }
  if (durationMs >= 1000) {
    const secs = (durationMs / 1000).toFixed(1).replace(/\.0$/, '');
    return ` (${secs}s)`;
  }
  return ` (${Math.round(durationMs)}ms)`;
}

export function parseFeishuInboundContent(
  messageType: string,
  contentJson: string,
  mentions?: Array<{ key?: string; id?: { open_id?: string }; name?: string }>,
  botOpenId?: string,
  options?: { isQuote?: boolean },
): ParsedFeishuMessage {
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(contentJson || '{}') as Record<string, unknown>;
  } catch {
    parsed = {};
  }

  const mentionsBot =
    Array.isArray(mentions) &&
    mentions.length > 0 &&
    (!botOpenId || mentions.some((m) => m.id?.open_id === botOpenId || m.key?.startsWith('@_user_')));
  const isQuote = Boolean(options?.isQuote);

  if (messageType === 'text') {
    const rawText = typeof parsed.text === 'string' ? parsed.text : '';
    return {
      text: stripFeishuMentions(rawText),
      mentionsBot,
      imageKeys: [],
      files: [],
    };
  }

  if (messageType === 'post') {
    const { text, imageKeys, files } = extractPostContent(parsed);
    let fallbackText = '';
    if (!text) {
      if (imageKeys.length > 0 && files.length > 0) {
        fallbackText = isQuote ? '[图片和媒体文件]' : '[发送了图片和媒体文件]';
      } else if (imageKeys.length > 0) {
        fallbackText = isQuote ? '[图片]' : '[发送了图片]';
      } else if (files.length > 0) {
        fallbackText = isQuote ? '[媒体文件]' : '[发送了媒体文件]';
      }
    }
    return {
      text: text || fallbackText,
      mentionsBot,
      imageKeys,
      files,
    };
  }

  if (messageType === 'image') {
    const imageKey = typeof parsed.image_key === 'string' ? parsed.image_key : '';
    return {
      text: isQuote ? '[图片]' : '请查看并分析这张图片。',
      mentionsBot,
      imageKeys: imageKey ? [imageKey] : [],
      files: [],
    };
  }

  if (messageType === 'file') {
    const fileKey = typeof parsed.file_key === 'string' ? parsed.file_key : '';
    const fileName = typeof parsed.file_name === 'string' ? parsed.file_name : 'attachment';
    return {
      text: isQuote ? `[文件: ${fileName}]` : `请处理附件文件：${fileName}`,
      mentionsBot,
      imageKeys: [],
      files: fileKey ? [{ fileKey, fileName, mediaKind: 'file' }] : [],
    };
  }

  if (messageType === 'media') {
    const fileKey = typeof parsed.file_key === 'string' ? parsed.file_key : '';
    const imageKey = typeof parsed.image_key === 'string' ? parsed.image_key : '';
    const fileName =
      typeof parsed.file_name === 'string' && parsed.file_name.trim()
        ? parsed.file_name.trim()
        : fileKey
          ? `${fileKey}.mp4`
          : 'video.mp4';
    const dur = formatDurationLabel(parsed.duration);
    return {
      text: isQuote ? `[视频: ${fileName}${dur}]` : `请处理视频文件：${fileName}${dur}`,
      mentionsBot,
      imageKeys: imageKey ? [imageKey] : [],
      files: fileKey ? [{ fileKey, fileName, resourceType: 'file', mediaKind: 'video' }] : [],
    };
  }

  if (messageType === 'audio') {
    const fileKey = typeof parsed.file_key === 'string' ? parsed.file_key : '';
    const dur = formatDurationLabel(parsed.duration);
    const fileName = fileKey ? `${fileKey}.opus` : 'audio.opus';
    return {
      text: isQuote ? `[语音消息${dur}]` : `请处理语音消息${dur}`,
      mentionsBot,
      imageKeys: [],
      files: fileKey ? [{ fileKey, fileName, resourceType: 'file', mediaKind: 'audio' }] : [],
    };
  }

  if (messageType === 'interactive') {
    const cardText = extractInteractiveCardContent(parsed);
    return {
      text: cardText || '[interactive]',
      mentionsBot,
      imageKeys: [],
      files: [],
    };
  }

  if (messageType === 'sticker') {
    return {
      text: '[表情包]',
      mentionsBot,
      imageKeys: [],
      files: [],
      notice: '飞书接口暂不支持下载表情包图片资源',
    };
  }

  if (messageType === 'merge_forward') {
    return {
      text: '[合并转发消息]',
      mentionsBot,
      imageKeys: [],
      files: [],
      isMergeForward: true,
    };
  }

  if (messageType === 'share_chat') {
    const chatId = typeof parsed.chat_id === 'string' ? parsed.chat_id : '';
    return {
      text: chatId ? `[分享群名片: ${chatId}]` : '[分享群名片]',
      mentionsBot,
      imageKeys: [],
      files: [],
    };
  }

  if (messageType === 'share_user') {
    const userId = typeof parsed.user_id === 'string' ? parsed.user_id : '';
    return {
      text: userId ? `[分享用户名片: ${userId}]` : '[分享用户名片]',
      mentionsBot,
      imageKeys: [],
      files: [],
    };
  }

  if (messageType === 'location') {
    const name = typeof parsed.name === 'string' ? parsed.name.trim() : '';
    const address = typeof parsed.address === 'string' ? parsed.address.trim() : '';
    const lat = parsed.latitude !== undefined ? String(parsed.latitude) : '';
    const lng = parsed.longitude !== undefined ? String(parsed.longitude) : '';
    const coords = lat && lng ? `${lat},${lng}` : '';
    const detail = [name, address, coords].filter(Boolean).join(' · ');
    return {
      text: detail ? `[位置: ${detail}]` : '[位置]',
      mentionsBot,
      imageKeys: [],
      files: [],
    };
  }

  return {
    text: typeof parsed.text === 'string' ? stripFeishuMentions(parsed.text) : `[${messageType}]`,
    mentionsBot,
    imageKeys: [],
    files: [],
  };
}
