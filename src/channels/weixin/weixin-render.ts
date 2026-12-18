import { DEFAULT_WEIXIN_MAX_MESSAGE_CHARS } from './weixin-api.js';

export const WEIXIN_PAGINATION_TTL_MS = 30 * 60_000;

function isTableSeparator(line: string): boolean {
  return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line);
}

function isTableRow(line: string): boolean {
  return line.includes('|') && !line.includes('\u0000CODE');
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
  return trimmed.split('|').map((cell) => cell.trim());
}

/** Render Markdown into readable plain text for the Weixin mobile client. */
export function renderWeixinMarkdown(markdown: string): string {
  if (!markdown) return '';
  const codeBlocks: string[] = [];
  let text = String(markdown).replace(/```([^\n`]*)\n?([\s\S]*?)```/g, (_match, langRaw: string, code: string) => {
    const lang = String(langRaw ?? '').trim();
    const label = lang ? `${lang} 代码` : '代码';
    const body = String(code ?? '').replace(/\n+$/, '');
    codeBlocks.push(`【${label}】\n${body}\n────────`);
    return `\u0000CODE${codeBlocks.length - 1}\u0000`;
  });

  // Tables -> compact per-row bullet list
  const sourceLines = text.split('\n');
  const outLines: string[] = [];
  for (let i = 0; i < sourceLines.length; i += 1) {
    const line = sourceLines[i];
    if (
      isTableRow(line) &&
      i + 1 < sourceLines.length &&
      isTableSeparator(sourceLines[i + 1])
    ) {
      const header = splitTableRow(line);
      i += 2;
      while (i < sourceLines.length && isTableRow(sourceLines[i])) {
        const cells = splitTableRow(sourceLines[i]);
        const parts = header
          .map((col, idx) => {
            const value = cells[idx] ?? '';
            if (!value && !col) return '';
            return `${col}: ${value}`;
          })
          .filter(Boolean);
        if (parts.length > 0) outLines.push(`• ${parts.join(' | ')}`);
        i += 1;
      }
      i -= 1;
      continue;
    }
    outLines.push(line);
  }
  text = outLines.join('\n');

  // Headings
  text = text
    .split('\n')
    .map((line) => {
      const match = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
      if (!match) return line;
      const level = match[1].length;
      const title = match[2].trim();
      return level <= 2 ? `\n【${title}】\n` : `【${title}】`;
    })
    .join('\n');

  // Quotes and lists
  text = text.replace(/^(\s*)>\s?/gm, '$1｜ ');
  text = text.replace(/^(\s*)[-*+]\s+/gm, '$1• ');

  // Links and images
  text = text.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_m, label: string, url: string) =>
    label.trim() === url.trim() ? label : `${label} (${url})`,
  );
  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_m, label: string, url: string) =>
    label.trim() === url.trim() ? label : `${label} (${url})`,
  );

  // Inline formatting
  text = text.replace(/`([^`\n]+)`/g, '$1');
  text = text.replace(/\*\*([^*\n]+)\*\*/g, '$1');
  text = text.replace(/__([^_\n]+)__/g, '$1');
  text = text.replace(/~~([^~\n]+)~~/g, '$1');
  text = text.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1$2');
  text = text.replace(/(^|[^_])_([^_\n]+)_(?!_)/g, '$1$2');

  // Restore code blocks
  text = text.replace(/\u0000CODE(\d+)\u0000/g, (_m, idx: string) => codeBlocks[Number(idx)] ?? '');

  // Compress excessive blank lines
  text = text.replace(/\n{3,}/g, '\n\n');
  return text.trim();
}

export const markdownToWeixinText = renderWeixinMarkdown;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Split long plain text into chunks, preferring line breaks then sentence boundaries. */
export function splitWeixinText(
  text: string,
  maxChars = DEFAULT_WEIXIN_MAX_MESSAGE_CHARS,
): string[] {
  if (typeof text !== 'string') return [];
  if (maxChars <= 0) throw new RangeError('maxChars must be positive');
  if (text.length <= maxChars) return [text];
  const minSoft = Math.floor(maxChars * 0.6);
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > maxChars) {
    let splitAt = -1;
    const newlineAt = remaining.lastIndexOf('\n', maxChars);
    if (newlineAt >= minSoft && newlineAt > 0) {
      splitAt = newlineAt;
    }
    if (splitAt < 0) {
      const terminators = ['\n\n', '。', '！', '？', '. '];
      let bestEnd = -1;
      for (const term of terminators) {
        const idx = remaining.lastIndexOf(term, maxChars);
        if (idx < minSoft) continue;
        const end = idx + term.length;
        if (end <= maxChars && end > bestEnd) bestEnd = end;
      }
      if (bestEnd > 0) splitAt = bestEnd;
    }
    if (splitAt <= 0) splitAt = maxChars;
    if (splitAt > 0 && splitAt < remaining.length) {
      const prev = remaining.charCodeAt(splitAt - 1);
      const next = remaining.charCodeAt(splitAt);
      if (isHighSurrogate(prev) && isLowSurrogate(next)) splitAt -= 1;
    }
    if (splitAt <= 0) splitAt = Math.min(maxChars, remaining.length);
    chunks.push(remaining.slice(0, splitAt));
    remaining = remaining.slice(splitAt).replace(/^\n+/, '');
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

export class WeixinSendBudget {
  private readonly remainingByUser = new Map<string, number>();

  constructor(private defaultBudget = 8) {}

  setDefaultBudget(value: number): void {
    this.defaultBudget = Math.max(0, Math.trunc(value));
  }

  reset(userId: string, budget = this.defaultBudget): void {
    this.remainingByUser.set(userId, Math.max(0, Math.trunc(budget)));
  }

  remaining(userId: string): number {
    return this.remainingByUser.has(userId)
      ? (this.remainingByUser.get(userId) as number)
      : Math.max(0, Math.trunc(this.defaultBudget));
  }

  getRemaining(userId: string): number {
    return this.remaining(userId);
  }

  consume(userId: string, count = 1): boolean {
    const current = this.remaining(userId);
    if (current < count) return false;
    this.remainingByUser.set(userId, current - count);
    return true;
  }
}

export interface WeixinPaginationEntry {
  chunks: string[];
  createdAt: number;
}

export class WeixinPaginationStore {
  private readonly entries = new Map<string, WeixinPaginationEntry>();

  constructor(
    private readonly ttlMs = WEIXIN_PAGINATION_TTL_MS,
    private readonly now: () => number = () => Date.now(),
  ) {}

  private expire(chatId: string, current: number): WeixinPaginationEntry | null {
    const entry = this.entries.get(chatId);
    if (!entry) return null;
    if (current - entry.createdAt > this.ttlMs) {
      this.entries.delete(chatId);
      return null;
    }
    return entry;
  }

  set(chatId: string, chunks: string[], createdAt = this.now()): void {
    const cleaned = chunks.filter((chunk) => typeof chunk === 'string' && chunk.length > 0);
    if (cleaned.length === 0) {
      this.entries.delete(chatId);
      return;
    }
    this.entries.set(chatId, { chunks: [...cleaned], createdAt });
  }

  prepend(chatId: string, chunks: string[], now = this.now()): void {
    const cleaned = chunks.filter((chunk) => typeof chunk === 'string' && chunk.length > 0);
    if (cleaned.length === 0) return;
    const existing = this.expire(chatId, now);
    this.entries.set(chatId, {
      chunks: [...cleaned, ...(existing?.chunks ?? [])],
      createdAt: existing?.createdAt ?? now,
    });
  }

  append(chatId: string, chunks: string[], now = this.now()): void {
    const cleaned = chunks.filter((chunk) => typeof chunk === 'string' && chunk.length > 0);
    if (cleaned.length === 0) return;
    const existing = this.expire(chatId, now);
    if (!existing) {
      this.entries.set(chatId, { chunks: [...cleaned], createdAt: now });
      return;
    }
    existing.chunks.push(...cleaned);
  }

  get(chatId: string, now = this.now()): string[] | null {
    const entry = this.expire(chatId, now);
    return entry ? [...entry.chunks] : null;
  }

  peek(chatId: string, now = this.now()): string[] | null {
    return this.get(chatId, now);
  }

  has(chatId: string, now = this.now()): boolean {
    return Boolean(this.expire(chatId, now));
  }

  size(chatId: string, now = this.now()): number {
    return this.expire(chatId, now)?.chunks.length ?? 0;
  }

  clear(chatId: string): void {
    this.entries.delete(chatId);
  }
}

export type WeixinChunkSendResult =
  | string
  | null
  | void
  | {
      providerMessageIds?: string[];
      messageId?: string;
      clientId?: string;
      [key: string]: unknown;
    };

export type WeixinChunkSender = (chunk: string) => Promise<WeixinChunkSendResult>;

export interface DeliverChunkedReplyOptions {
  chatId: string;
  text?: string;
  chunks?: string[];
  markdown?: boolean;
  maxChars?: number;
  maxChunksPerTurn?: number;
  budget?: WeixinSendBudget;
  sendBudget?: WeixinSendBudget;
  pagination?: WeixinPaginationStore;
  paginationStore?: WeixinPaginationStore;
  sendChunk?: WeixinChunkSender;
  send?: WeixinChunkSender;
  continueFromQueue?: boolean;
  isMore?: boolean;
  onWarn?: (message: string) => void;
}

export interface DeliverChunkedReplyResult {
  providerMessageIds: string[];
  sentChunks: number;
  remainingChunks: number;
  quotaExhausted: boolean;
}

function isQuotaExceededError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const rec = error as { code?: unknown; providerCode?: unknown };
  return String(rec.providerCode ?? '') === '-2';
}

function collectProviderIds(
  result: WeixinChunkSendResult,
  into: string[],
): void {
  if (typeof result === 'string' && result) {
    into.push(result);
    return;
  }
  if (result && typeof result === 'object') {
    if (Array.isArray(result.providerMessageIds)) {
      for (const id of result.providerMessageIds) {
        if (typeof id === 'string' && id) into.push(id);
      }
      return;
    }
    if (typeof result.messageId === 'string' && result.messageId) into.push(result.messageId);
    else if (typeof result.clientId === 'string' && result.clientId) into.push(result.clientId);
  }
}

export async function deliverChunkedReply(
  options: DeliverChunkedReplyOptions,
): Promise<DeliverChunkedReplyResult> {
  const sender = options.sendChunk ?? options.send;
  if (!sender) throw new TypeError('sendChunk is required');
  const budget = options.budget ?? options.sendBudget ?? new WeixinSendBudget(8);
  const pagination = options.pagination ?? options.paginationStore ?? new WeixinPaginationStore();
  const maxChars = options.maxChars ?? DEFAULT_WEIXIN_MAX_MESSAGE_CHARS;
  const maxChunksPerTurn = Math.max(1, Math.trunc(options.maxChunksPerTurn ?? 3));
  const isMore = options.continueFromQueue === true || options.isMore === true;
  const warn = options.onWarn ?? (() => {});

  let chunks: string[];
  if (isMore) {
    const queued = pagination.get(options.chatId);
    if (!queued || queued.length === 0) {
      return {
        providerMessageIds: [],
        sentChunks: 0,
        remainingChunks: 0,
        quotaExhausted: false,
      };
    }
    chunks = queued;
  } else if (Array.isArray(options.chunks)) {
    chunks = options.chunks.filter((chunk) => typeof chunk === 'string' && chunk.length > 0);
  } else {
    const raw = options.text ?? '';
    const rendered = options.markdown === false ? raw : renderWeixinMarkdown(raw);
    chunks = splitWeixinText(rendered, maxChars).filter((chunk) => chunk.length > 0);
  }

  const total = chunks.length;
  const result: DeliverChunkedReplyResult = {
    providerMessageIds: [],
    sentChunks: 0,
    remainingChunks: 0,
    quotaExhausted: false,
  };
  if (total === 0) return result;

  // A plain short reply that hits quota/ret=-2 must not wipe an earlier long reply's
  // pending chunks. New long replies still intentionally replace the old queue.
  const hadQueuedBefore = !isMore && pagination.has(options.chatId);
  const preserveExistingQueue = !isMore && total === 1 && hadQueuedBefore;

  const remainingBudget = Math.max(0, budget.remaining(options.chatId));
  const limit = Math.min(maxChunksPerTurn, remainingBudget);

  if (limit <= 0) {
    if (preserveExistingQueue) pagination.append(options.chatId, chunks);
    else pagination.set(options.chatId, chunks);
    result.remainingChunks = total;
    return result;
  }

  const storeRemaining = (fromIndex: number): void => {
    const rest = chunks.slice(fromIndex);
    if (rest.length > 0) {
      if (preserveExistingQueue) pagination.append(options.chatId, rest);
      else pagination.set(options.chatId, rest);
    } else {
      pagination.clear(options.chatId);
    }
    result.remainingChunks = rest.length;
  };

  const sendOne = async (text: string): Promise<'sent' | 'quota' | 'stop'> => {
    if (budget.remaining(options.chatId) <= 0) return 'quota';
    try {
      const sendResult = await sender(text);
      collectProviderIds(sendResult, result.providerMessageIds);
      budget.consume(options.chatId, 1);
      result.sentChunks += 1;
      return 'sent';
    } catch (error) {
      if (isQuotaExceededError(error)) {
        result.quotaExhausted = true;
        warn('[weixin] send rejected with ret=-2; preserving unsent chunks for /more recovery');
        return 'stop';
      }
      throw error;
    }
  };

  if (total <= limit) {
    for (let i = 0; i < total; i += 1) {
      const marker = isMore && i === total - 1 ? '\n\n（已全部发送完毕）' : '';
      const status = await sendOne(`${chunks[i]}${marker}`);
      if (status !== 'sent') {
        if (status === 'quota') result.quotaExhausted = true;
        storeRemaining(i);
        return result;
      }
    }
    if (isMore) pagination.clear(options.chatId);
    else result.remainingChunks = 0;
    return result;
  }

  if (limit === 1) {
    const first = `${chunks[0]}\n\n[还有 ${total - 1} 段，发送 /more 继续]`;
    const status = await sendOne(first);
    if (status !== 'sent') {
      if (status === 'quota') result.quotaExhausted = true;
      storeRemaining(0);
      return result;
    }
    storeRemaining(1);
    return result;
  }

  const contentCount = limit - 1;
  for (let i = 0; i < contentCount; i += 1) {
    const status = await sendOne(chunks[i]);
    if (status !== 'sent') {
      if (status === 'quota') result.quotaExhausted = true;
      storeRemaining(i);
      return result;
    }
  }

  const notice = `📄 回复较长，已发送第 1~${contentCount}/${total} 段，发送 /more 查看后续（剩余 ${total - contentCount} 段）。`;
  const noticeStatus = await sendOne(notice);
  if (noticeStatus === 'quota') result.quotaExhausted = true;
  storeRemaining(contentCount);
  return result;
}
