import type { DeliveryTarget } from '../../semantic/types.js';

export interface ParsedFeishuMessage {
  text: string;
  mentionsBot: boolean;
  imageKeys: string[];
  files: Array<{ fileKey: string; fileName: string }>;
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

export function extractPostTextAndImages(rawContent: Record<string, unknown>): {
  text: string;
  imageKeys: string[];
} {
  const imageKeys: string[] = [];
  const lines: string[] = [];

  // Feishu post content may be { title, content: [[...]] } or { zh_cn: { title, content: [[...]] } }
  const localeBlock =
    (rawContent.zh_cn as Record<string, unknown> | undefined) ??
    (rawContent.en_us as Record<string, unknown> | undefined) ??
    rawContent;

  if (typeof localeBlock.title === 'string' && localeBlock.title.trim()) {
    lines.push(localeBlock.title.trim());
  }

  const paragraphs = Array.isArray(localeBlock.content) ? localeBlock.content : [];
  for (const para of paragraphs) {
    if (!Array.isArray(para)) continue;
    let line = '';
    for (const elem of para as Array<Record<string, unknown>>) {
      if (elem.tag === 'text' && typeof elem.text === 'string') {
        line += elem.text;
      } else if (elem.tag === 'a' && typeof elem.href === 'string') {
        line += `[${String(elem.text ?? elem.href)}](${elem.href})`;
      } else if (elem.tag === 'at' && typeof elem.user_name === 'string') {
        line += `@${elem.user_name} `;
      } else if (elem.tag === 'img' && typeof elem.image_key === 'string') {
        imageKeys.push(elem.image_key);
      }
    }
    if (line.trim()) lines.push(line.trim());
  }

  return { text: stripFeishuMentions(lines.join('\n')), imageKeys };
}

export function parseFeishuInboundContent(
  messageType: string,
  contentJson: string,
  mentions?: Array<{ key?: string; id?: { open_id?: string }; name?: string }>,
  botOpenId?: string,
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
    const { text, imageKeys } = extractPostTextAndImages(parsed);
    return {
      text: text || (imageKeys.length > 0 ? '[发送了图片]' : ''),
      mentionsBot,
      imageKeys,
      files: [],
    };
  }

  if (messageType === 'image') {
    const imageKey = typeof parsed.image_key === 'string' ? parsed.image_key : '';
    return {
      text: '请查看并分析这张图片。',
      mentionsBot,
      imageKeys: imageKey ? [imageKey] : [],
      files: [],
    };
  }

  if (messageType === 'file') {
    const fileKey = typeof parsed.file_key === 'string' ? parsed.file_key : '';
    const fileName = typeof parsed.file_name === 'string' ? parsed.file_name : 'attachment';
    return {
      text: `请处理附件文件：${fileName}`,
      mentionsBot,
      imageKeys: [],
      files: fileKey ? [{ fileKey, fileName }] : [],
    };
  }

  return {
    text: typeof parsed.text === 'string' ? stripFeishuMentions(parsed.text) : `[${messageType}]`,
    mentionsBot,
    imageKeys: [],
    files: [],
  };
}
