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
  isCardDowngradeStub?: boolean;
  notice?: string;
}

export interface FeishuMessageGetItem {
  message_id?: string;
  msg_type?: string;
  deleted?: boolean;
  upper_message_id?: string;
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
  if (Array.isArray(rawContent.content) || Array.isArray(rawContent.content_v2)) {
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
      if (
        Array.isArray(rec.content) ||
        Array.isArray(rec.content_v2) ||
        Array.isArray(rec.files) ||
        typeof rec.title === 'string'
      ) {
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
        fileName:
          typeof elem.file_name === 'string' && elem.file_name.trim()
            ? elem.file_name.trim()
            : `${elem.file_key}.mp4`,
        mediaKind: 'video',
      });
    }
    if (typeof elem.image_key === 'string' && elem.image_key) {
      pushImageKey(elem.image_key);
    }
    return {};
  }
  if (tag === 'file' && typeof elem.file_key === 'string' && elem.file_key) {
    pushFile({
      fileKey: elem.file_key,
      fileName:
        typeof elem.file_name === 'string' && elem.file_name.trim()
          ? elem.file_name.trim()
          : elem.file_key,
      mediaKind: 'file',
    });
    return {};
  }
  if (tag === 'code_block') {
    const lang = typeof elem.language === 'string' ? elem.language : '';
    const codeText = typeof elem.text === 'string'
      ? elem.text
      : typeof elem.content === 'string'
        ? elem.content
        : '';
    return codeText ? { block: `\`\`\`${lang}\n${codeText}\n\`\`\`` } : {};
  }
  if (tag === 'hr') {
    return { block: '---' };
  }
  return {};
}

function collectPostFilesArray(
  rawFiles: unknown,
  pushFile: (file: FeishuMediaFileRef) => void,
  lines: string[],
  seenFolders: Set<string>,
): void {
  if (!Array.isArray(rawFiles)) return;
  for (const entry of rawFiles) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const fileKey = typeof rec.file_key === 'string' ? rec.file_key.trim() : '';
    const fileName = typeof rec.file_name === 'string' ? rec.file_name.trim() : '';
    if (rec.is_folder) {
      const folderSig = `${fileKey}:${fileName}`;
      if (!seenFolders.has(folderSig)) {
        seenFolders.add(folderSig);
        lines.push(fileName ? `[文件夹: ${fileName}]` : '[文件夹]');
      }
      continue;
    }
    if (fileKey) {
      pushFile({
        fileKey,
        fileName: fileName || fileKey,
        mediaKind: 'file',
      });
    }
  }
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
  const seenFolders = new Set<string>();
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

  const paragraphs = Array.isArray(localeBlock.content)
    ? localeBlock.content
    : Array.isArray(localeBlock.content_v2)
      ? localeBlock.content_v2
      : localeBlock !== rawContent && Array.isArray(rawContent.content_v2)
        ? rawContent.content_v2
        : [];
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

  collectPostFilesArray(localeBlock.files, pushFile, lines, seenFolders);
  if (localeBlock !== rawContent) {
    collectPostFilesArray(rawContent.files, pushFile, lines, seenFolders);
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

const CARD_AST_BLOCK_TAGS = new Set([
  'p',
  'paragraph',
  'ul',
  'ol',
  'li',
  'blockquote',
  'heading',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'code_block',
  'hr',
  'table',
  'div',
]);

function extractCardTextObj(val: unknown): string {
  if (typeof val === 'string') return val.trim();
  if (val && typeof val === 'object') {
    const rec = val as Record<string, unknown>;
    if (typeof rec.content === 'string') return rec.content.trim();
    if (typeof rec.text === 'string') return rec.text.trim();
  }
  return '';
}

function formatCardTable(columns: unknown, rows: unknown): string {
  const colKeys: string[] = [];
  const headers: string[] = [];
  if (Array.isArray(columns)) {
    for (const col of columns) {
      if (!col || typeof col !== 'object') continue;
      const rec = col as Record<string, unknown>;
      const name = typeof rec.name === 'string' ? rec.name.trim() : '';
      const display = typeof rec.display_name === 'string' ? rec.display_name.trim() : name;
      if (name) {
        colKeys.push(name);
        headers.push(display || name);
      }
    }
  }
  const out: string[] = [];
  if (headers.length > 0) {
    out.push(`| ${headers.join(' | ')} |`);
  }
  if (Array.isArray(rows)) {
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const rec = row as Record<string, unknown>;
      const keys = colKeys.length > 0 ? colKeys : Object.keys(rec);
      const cells = keys.map((k) => {
        const val = rec[k];
        if (val && typeof val === 'object' && !Array.isArray(val)) {
          return extractCardTextObj(val) || String((val as Record<string, unknown>).text ?? '');
        }
        if (Array.isArray(val)) {
          return val.map((v) => extractCardTextObj(v) || String(v ?? '')).filter(Boolean).join(', ');
        }
        return val === undefined || val === null ? '' : String(val).trim();
      });
      if (cells.some(Boolean)) {
        out.push(`| ${cells.join(' | ')} |`);
      }
    }
  }
  return out.join('\n');
}

export function isLegacyCardDowngradeStubText(text: string): boolean {
  const cleaned = text.replace(/\[图片\]/g, '').trim();
  return (
    cleaned === '请升级至最新版本客户端，以查看内容' ||
    cleaned === '请升级至最新版本客户端以查看内容' ||
    cleaned.toLowerCase().includes('please upgrade to the latest version')
  );
}

function extractRawCardAstNode(node: unknown, depth = 0): string {
  if (depth > 16 || !node || typeof node !== 'object') return '';
  const rec = node as Record<string, unknown>;
  const tag = typeof rec.tag === 'string' ? rec.tag.toLowerCase() : '';
  const prop =
    rec.property && typeof rec.property === 'object'
      ? (rec.property as Record<string, unknown>)
      : rec;

  if (tag === 'text' || tag === 'plain_text' || tag === 'lark_md') {
    return typeof prop.content === 'string'
      ? prop.content
      : typeof prop.text === 'string'
        ? prop.text
        : '';
  }
  if (tag === 'a') {
    const label = extractCardTextObj(prop.text ?? prop.content);
    const href = typeof prop.href === 'string' ? prop.href.trim() : '';
    return href && label ? `[${label}](${href})` : href || label;
  }
  if (tag === 'at') {
    const label = typeof prop.user_name === 'string'
      ? prop.user_name
      : typeof prop.user_id === 'string'
        ? prop.user_id
        : 'user';
    return `@${label}`;
  }
  if (tag === 'img') {
    const alt = extractCardTextObj(prop.alt);
    return alt ? `[图片: ${alt}]` : '[图片]';
  }
  if (tag === 'hr') {
    return '---';
  }
  if (tag === 'table') {
    return formatCardTable(prop.columns ?? rec.columns, prop.rows ?? rec.rows);
  }

  const subElements = Array.isArray(prop.elements)
    ? prop.elements
    : Array.isArray(rec.elements)
      ? rec.elements
      : Array.isArray(prop.columns)
        ? prop.columns
        : Array.isArray(rec.columns)
          ? rec.columns
          : undefined;

  if (tag === 'code_block') {
    const lang = typeof prop.language === 'string' ? prop.language : '';
    let code = typeof prop.content === 'string'
      ? prop.content
      : typeof prop.text === 'string'
        ? prop.text
        : '';
    if (!code && subElements) {
      code = subElements.map((sub) => extractRawCardAstNode(sub, depth + 1)).join('');
    }
    return code ? `\n\`\`\`${lang}\n${code}\n\`\`\`\n` : '';
  }

  if (tag === 'markdown' && subElements) {
    const hasBlock = subElements.some(
      (sub) =>
        sub &&
        typeof sub === 'object' &&
        typeof (sub as Record<string, unknown>).tag === 'string' &&
        CARD_AST_BLOCK_TAGS.has(((sub as Record<string, unknown>).tag as string).toLowerCase()),
    );
    if (!hasBlock) {
      return subElements.map((sub) => extractRawCardAstNode(sub, depth + 1)).join('').trim();
    }
    const chunks: string[] = [];
    let inlineBuf = '';
    for (const sub of subElements) {
      const subTag =
        sub && typeof sub === 'object' && typeof (sub as Record<string, unknown>).tag === 'string'
          ? ((sub as Record<string, unknown>).tag as string).toLowerCase()
          : '';
      const rendered = extractRawCardAstNode(sub, depth + 1);
      if (CARD_AST_BLOCK_TAGS.has(subTag)) {
        if (inlineBuf.trim()) {
          chunks.push(inlineBuf.trim());
        }
        inlineBuf = '';
        if (rendered.trim()) chunks.push(rendered.trim());
      } else {
        inlineBuf += rendered;
      }
    }
    if (inlineBuf.trim()) chunks.push(inlineBuf.trim());
    return chunks.join('\n').trim();
  }

  const parts: string[] = [];
  if (tag === 'collapsible_panel') {
    const hdr =
      prop.header && typeof prop.header === 'object'
        ? (prop.header as Record<string, unknown>)
        : rec.header && typeof rec.header === 'object'
          ? (rec.header as Record<string, unknown>)
          : undefined;
    if (hdr) {
      const ht = extractCardTextObj(hdr.title);
      if (ht) parts.push(ht);
    }
  }
  const propText = extractCardTextObj(prop.text) || extractCardTextObj(prop.content);
  if (propText) parts.push(propText);
  if (subElements) {
    for (const sub of subElements) {
      const subText = extractRawCardAstNode(sub, depth + 1).trim();
      if (subText) parts.push(subText);
    }
  }
  return parts.join('\n').trim();
}

function extractRawCardContent(rawContent: Record<string, unknown>): string {
  const rawJc = rawContent.json_card;
  let jc: Record<string, unknown> = {};
  if (typeof rawJc === 'string') {
    try {
      const parsed = JSON.parse(rawJc);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        jc = parsed as Record<string, unknown>;
      }
    } catch {
      return '';
    }
  } else if (rawJc && typeof rawJc === 'object' && !Array.isArray(rawJc)) {
    jc = rawJc as Record<string, unknown>;
  }

  const lines: string[] = [];
  const header = jc.header as Record<string, unknown> | undefined;
  if (header && typeof header === 'object') {
    const hdrProp =
      header.property && typeof header.property === 'object'
        ? (header.property as Record<string, unknown>)
        : header;
    const title = extractCardTextObj(hdrProp.title);
    const subtitle = extractCardTextObj(hdrProp.subtitle);
    if (title) lines.push(title);
    if (subtitle) lines.push(subtitle);
  }
  if (jc.body && typeof jc.body === 'object') {
    const bodyText = extractRawCardAstNode(jc.body, 0);
    if (bodyText) lines.push(bodyText);
  }
  if (lines.length === 0 && jc.config && typeof jc.config === 'object') {
    const summary = extractCardTextObj((jc.config as Record<string, unknown>).summary);
    if (summary) lines.push(summary);
  }
  return stripFeishuMentions(lines.join('\n'));
}

function walkCardElements(elements: unknown, lines: string[], depth = 0): void {
  if (depth > 8 || !Array.isArray(elements)) return;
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
      const mainText = extractCardTextObj(rec.text);
      if (mainText) lines.push(mainText);
      if (Array.isArray(rec.fields)) {
        for (const field of rec.fields) {
          if (!field || typeof field !== 'object') continue;
          const content = extractCardTextObj((field as Record<string, unknown>).text);
          if (content) lines.push(content);
        }
      }
      continue;
    }

    if (tag === 'note') {
      walkCardElements(rec.elements, lines, depth + 1);
      continue;
    }

    if (tag === 'column_set' && Array.isArray(rec.columns)) {
      for (const col of rec.columns) {
        if (col && typeof col === 'object') {
          walkCardElements((col as Record<string, unknown>).elements, lines, depth + 1);
        }
      }
      continue;
    }

    if (tag === 'collapsible_panel') {
      const header = rec.header as Record<string, unknown> | undefined;
      const title = extractCardTextObj(header?.title);
      if (title) lines.push(title);
      walkCardElements(rec.elements, lines, depth + 1);
      continue;
    }

    if (tag === 'img') {
      const alt = extractCardTextObj(rec.alt);
      lines.push(alt ? `[图片: ${alt}]` : '[图片]');
      continue;
    }

    if (tag === 'table') {
      const tbl = formatCardTable(rec.columns, rec.rows);
      if (tbl) lines.push(tbl);
      continue;
    }

    if (tag === 'hr') {
      lines.push('---');
      continue;
    }

    if (tag === 'button') {
      const btnText = extractCardTextObj(rec.text);
      if (btnText) lines.push(btnText);
      continue;
    }

    if (tag === 'action' && Array.isArray(rec.actions)) {
      const labels = rec.actions
        .filter((a): a is Record<string, unknown> => Boolean(a && typeof a === 'object'))
        .map((a) => extractCardTextObj(a.text))
        .filter(Boolean);
      if (labels.length > 0) lines.push(labels.join(' | '));
      continue;
    }

    if (typeof rec.content === 'string' && rec.content.trim()) {
      lines.push(rec.content.trim());
    } else if (typeof rec.text === 'string' && rec.text.trim()) {
      lines.push(rec.text.trim());
    }
    if (Array.isArray(rec.elements)) {
      walkCardElements(rec.elements, lines, depth + 1);
    }
  }
}

/** Extract readable text from Feishu interactive cards (Schema 2.0, 1.0, raw_card_content, or message.get payload). */
export function extractInteractiveCardContent(rawContent: Record<string, unknown>): string {
  if ('json_card' in rawContent) {
    return extractRawCardContent(rawContent);
  }

  const lines: string[] = [];

  if (typeof rawContent.title === 'string' && rawContent.title.trim()) {
    lines.push(rawContent.title.trim());
  }

  const header = rawContent.header as Record<string, unknown> | undefined;
  if (header && typeof header === 'object') {
    const title = extractCardTextObj(header.title);
    const subtitle = extractCardTextObj(header.subtitle);
    if (title) lines.push(title);
    if (subtitle) lines.push(subtitle);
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

export const MERGE_FORWARD_MAX_MEDIA = 10;

export interface MergeForwardExpansion {
  text: string;
  imageKeys: string[];
  files: FeishuMediaFileRef[];
  omittedMedia: number;
}

/** Expand sub-messages returned by Feishu message.get for a merge_forward message (text + capped media refs). */
export function expandMergeForwardItems(
  items: FeishuMessageGetItem[],
  containerMessageId?: string,
  options?: { maxMedia?: number },
): MergeForwardExpansion {
  const lines: string[] = [];
  const imageKeys: string[] = [];
  const seenImages = new Set<string>();
  const files: FeishuMediaFileRef[] = [];
  const seenFiles = new Set<string>();
  const maxMedia = options?.maxMedia ?? MERGE_FORWARD_MAX_MEDIA;
  let omittedMedia = 0;

  for (const item of items) {
    if (containerMessageId && item.message_id === containerMessageId) continue;
    if (!containerMessageId && item.msg_type === 'merge_forward') continue;

    const senderPrefix = item.sender?.id ? `[${item.sender.id}] ` : '';
    if (item.deleted) {
      lines.push(`- ${senderPrefix}[已删除消息]`);
      continue;
    }

    const sub = parseFeishuInboundContent(
      item.msg_type ?? 'text',
      item.body?.content ?? '{}',
      undefined,
      undefined,
      { isQuote: true },
    );
    if (sub.text) {
      lines.push(`- ${senderPrefix}${sub.text}`);
    }

    for (const imgKey of sub.imageKeys) {
      if (!imgKey || seenImages.has(imgKey)) continue;
      if (imageKeys.length + files.length < maxMedia) {
        seenImages.add(imgKey);
        imageKeys.push(imgKey);
      } else {
        omittedMedia += 1;
      }
    }
    for (const file of sub.files) {
      if (!file.fileKey || seenFiles.has(file.fileKey)) continue;
      if (imageKeys.length + files.length < maxMedia) {
        seenFiles.add(file.fileKey);
        files.push(file);
      } else {
        omittedMedia += 1;
      }
    }
  }

  return {
    text: lines.length > 0 ? `[合并转发消息]\n${lines.join('\n')}` : '[合并转发消息]',
    imageKeys,
    files,
    omittedMedia,
  };
}

/** Format sub-messages returned by Feishu message.get for a merge_forward message. */
export function formatMergeForwardItems(
  items: FeishuMessageGetItem[],
  containerMessageId?: string,
): string {
  return expandMergeForwardItems(items, containerMessageId).text;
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

  if (messageType === 'interactive' || messageType === 'card') {
    const cardText = extractInteractiveCardContent(parsed);
    const isStub = isLegacyCardDowngradeStubText(cardText);
    return {
      text: cardText || '[interactive]',
      mentionsBot,
      imageKeys: [],
      files: [],
      ...(isStub ? { isCardDowngradeStub: true } : {}),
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
