import { DEFAULT_WEIXIN_MAX_MESSAGE_CHARS } from './weixin-api.js';

export const WEIXIN_PAGINATION_TTL_MS = 30 * 60_000;
export const WEIXIN_MAX_BUDGET_ENTRIES = 500;
export const WEIXIN_MAX_PAGINATION_ENTRIES = 500;
export const DEFAULT_WEIXIN_TARGET_BUBBLE_CHARS = 550;

export type WeixinLinkMode = 'footnote' | 'inline' | 'strip-local';
export type WeixinBubbleSplitMode = 'auto' | 'off';
export type WeixinRenderMode = 'native' | 'plain';
export type WeixinTableMode = 'auto' | 'native' | 'card';

export interface RenderWeixinMarkdownOptions {
  /**
   * How to render Markdown for Weixin:
   * - `native`: preserve standard Markdown (headings, bold, inline/fenced code, tables, lists) for
   *   modern Weixin ClawBot clients while still stripping local links and defanging false links.
   * - `plain`: convert Markdown to stylized plain text for legacy plain-text clients.
   */
  renderMode?: WeixinRenderMode;
  /**
   * How to render Markdown tables:
   * - `auto`: preserve native Markdown tables in `native` mode (Weixin supports horizontal scroll)
   *   and fall back to mobile cards in `plain` mode.
   * - `native`: always preserve raw Markdown tables.
   * - `card`: always convert tables into vertical mobile cards / compact pairs.
   */
  tableMode?: WeixinTableMode;
  /** How to render links: extract external URLs to footnotes, keep inline, or only strip local links. */
  linkMode?: WeixinLinkMode;
  /** Insert a zero-width space before common code/file extensions so Weixin stops highlighting filenames as blue URLs. */
  preventFalseLinks?: boolean;
}

const LOCAL_LINK_PROTOCOLS = /^(?:file|vscode|cursor|sidecar|conversation):\/\//i;
const WEB_LINK_PROTOCOLS = /^https?:\/\//i;

// Common file extensions that Weixin mobile mistakenly auto-links as domains (e.g. state.json, gateway.out.log, src/foo.ts).
const FALSE_LINK_FILENAME_RE =
  /(^|[^\w@:\\.-])([A-Za-z0-9][A-Za-z0-9_-]{0,63}(?:\.[A-Za-z0-9_-]{1,32})*)\.(ts|tsx|js|jsx|mjs|cjs|json|log|md|mdx|py|sh|zsh|bash|yaml|yml|toml|ini|conf|cfg|env|lock|txt|csv|xml|html|htm|css|scss|less|sql|db|sqlite|go|rs|java|kt|swift|rb|php|c|cc|cpp|h|hpp|vue|svelte|service|socket|timer|map|bak|tmp)(?=$|[^A-Za-z0-9_/-])/g;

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

/** Extract compact line range from local file URLs such as `#L249` or `#L10-L20`. */
function extractLocalLineRange(url: string): string | null {
  const hashIdx = url.indexOf('#');
  if (hashIdx < 0) return null;
  const fragment = url.slice(hashIdx + 1);
  const match = /^L?(\d+)(?:-L?(\d+))?$/i.exec(fragment);
  if (!match) return null;
  return match[2] ? `${match[1]}-${match[2]}` : match[1];
}

function formatLocalLinkLabel(label: string, url: string): string {
  const cleanLabel = label.trim();
  const lineRange = extractLocalLineRange(url);
  if (!cleanLabel) {
    const withoutHash = url.split('#')[0] ?? url;
    const base = withoutHash.split('/').filter(Boolean).pop() ?? withoutHash;
    return lineRange ? `${base}:${lineRange}` : base;
  }
  if (lineRange && !cleanLabel.includes(`:${lineRange}`) && !cleanLabel.includes(`#L${lineRange}`)) {
    return `${cleanLabel}:${lineRange}`;
  }
  return cleanLabel;
}

/**
 * Escape intraword underscores (e.g. `context_token`, `DEFAULT_TIMEOUT_MS`) in prose/tables so
 * Weixin's native Markdown parser does not swallow underscores as italic emphasis, while keeping
 * URLs, emails, Markdown link destinations, and intentional `_italic_` emphasis untouched.
 */
export function escapeWeixinNativeUnderscores(text: string): string {
  if (!text || !text.includes('_')) return text;
  const protectedTokens: string[] = [];
  const mask = (match: string): string => {
    protectedTokens.push(match);
    return `\u0000ESC${protectedTokens.length - 1}\u0000`;
  };
  // Protect URLs, emails, and Markdown link destinations `](...)` from escaping.
  let masked = text.replace(
    /https?:\/\/[^\s)）\]】>]+|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|\[\s*[^\]]*\]\([^)\s]+\)/g,
    mask,
  );
  // Escape intraword underscores between ASCII alphanumerics (e.g. foo_bar, a__b, v1_2_3).
  // Skip already-escaped underscores (`\_`).
  masked = masked.replace(/(?<=[A-Za-z0-9])(_+)(?=[A-Za-z0-9])/g, (underscores) =>
    underscores.replace(/_/g, '\\_'),
  );
  return masked.replace(/\u0000ESC(\d+)\u0000/g, (_m, idx: string) => protectedTokens[Number(idx)] ?? '');
}

/** Break false domain auto-linking on filenames while preserving real URLs and emails. */
export function defangWeixinFalseLinks(text: string): string {
  if (!text) return '';
  // Split out real http(s) URLs and email addresses so they remain untouched and clickable.
  const protectedTokens: string[] = [];
  const masked = text.replace(
    /https?:\/\/[^\s)）\]】>]+|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
    (match) => {
      protectedTokens.push(match);
      return `\u0000URL${protectedTokens.length - 1}\u0000`;
    },
  );
  const defanged = masked.replace(
    FALSE_LINK_FILENAME_RE,
    (_m, prefix: string, stem: string, ext: string) =>
      `${prefix}${stem.replace(/\./g, '\u200B.')}\u200B.${ext}`,
  );
  return defanged.replace(/\u0000URL(\d+)\u0000/g, (_m, idx: string) => protectedTokens[Number(idx)] ?? '');
}

function stripInlineFormatting(text: string): string {
  let out = text;
  // Bold and strikethrough
  out = out.replace(/\*\*([^*\n]+?)\*\*/g, '$1');
  out = out.replace(/__([^_\n]+?)__/g, '$1');
  out = out.replace(/~~([^~\n]+?)~~/g, '$1');
  // Italic: require non-identifier boundaries so DEFAULT_TIMEOUT_MS, snake_case, and a*b stay intact
  out = out.replace(
    /(^|[\s(（【「『《，。！？；：、])\*([^*\n]+?)\*(?=$|[\s)）】」』》，。！？；：、.,!?;:])/g,
    '$1$2',
  );
  out = out.replace(
    /(^|[\s(（【「『《，。！？；：、])_([^_\n]+?)_(?=$|[\s)）】」』》，。！？；：、.,!?;:])/g,
    '$1$2',
  );
  return out;
}

function renderTableBlock(header: string[], rows: string[][]): string[] {
  const rendered: string[] = [];
  const isCompactTwoCol =
    header.length === 2 &&
    rows.every((cells) => (cells[0] ?? '').length <= 18 && (cells[1] ?? '').length <= 36);

  if (isCompactTwoCol) {
    for (const cells of rows) {
      const left = cells[0] ?? '';
      const right = cells[1] ?? '';
      if (!left && !right) continue;
      if (left && right) rendered.push(`• ${left}：${right}`);
      else rendered.push(`• ${left || right}`);
    }
    return rendered;
  }

  for (let r = 0; r < rows.length; r += 1) {
    const cells = rows[r];
    const title = cells[0] ?? '';
    const detailLines: string[] = [];
    for (let c = 1; c < header.length; c += 1) {
      const col = header[c] ?? '';
      const val = cells[c] ?? '';
      if (!col && !val) continue;
      detailLines.push(col ? `  ${col}：${val}` : `  ${val}`);
    }
    if (title) {
      rendered.push(`▸ ${title}`);
    } else if (header[0]) {
      rendered.push(`▸ ${header[0]}`);
    }
    rendered.push(...detailLines);
    if (r < rows.length - 1) rendered.push('');
  }
  return rendered;
}

function shouldKeepNativeTable(
  renderMode: WeixinRenderMode,
  tableMode: WeixinTableMode,
): boolean {
  if (tableMode === 'native') return true;
  if (tableMode === 'card') return false;
  return renderMode === 'native';
}

function processMarkdownTables(
  text: string,
  renderMode: WeixinRenderMode,
  tableMode: WeixinTableMode,
): string {
  const sourceLines = text.split('\n');
  const outLines: string[] = [];
  for (let i = 0; i < sourceLines.length; i += 1) {
    const line = sourceLines[i];
    if (isTableRow(line) && i + 1 < sourceLines.length && isTableSeparator(sourceLines[i + 1])) {
      const rawTableLines = [line, sourceLines[i + 1]];
      const header = splitTableRow(line);
      const rows: string[][] = [];
      i += 2;
      while (i < sourceLines.length && isTableRow(sourceLines[i])) {
        rawTableLines.push(sourceLines[i]);
        rows.push(splitTableRow(sourceLines[i]));
        i += 1;
      }
      i -= 1;

      if (shouldKeepNativeTable(renderMode, tableMode)) {
        if (outLines.length > 0 && outLines[outLines.length - 1] !== '') outLines.push('');
        outLines.push(...rawTableLines, '');
        continue;
      }

      const renderedTable = renderTableBlock(header, rows);
      if (renderedTable.length > 0) {
        if (outLines.length > 0 && outLines[outLines.length - 1] !== '') outLines.push('');
        outLines.push(...renderedTable, '');
      }
      continue;
    }
    outLines.push(line);
  }
  return outLines.join('\n');
}

function renderWeixinNativeMarkdown(
  markdown: string,
  options: {
    tableMode: WeixinTableMode;
    linkMode: WeixinLinkMode;
    preventFalseLinks: boolean;
  },
): string {
  const { tableMode, linkMode, preventFalseLinks } = options;
  const codeBlocks: string[] = [];
  const inlineCodes: string[] = [];
  const footnotes: string[] = [];
  const footnoteIndexByUrl = new Map<string, number>();

  const registerFootnote = (url: string): number => {
    const existing = footnoteIndexByUrl.get(url);
    if (existing !== undefined) return existing;
    footnotes.push(url);
    const num = footnotes.length;
    footnoteIndexByUrl.set(url, num);
    return num;
  };

  let text = String(markdown).replace(/\r\n?/g, '\n');

  // 1. Protect fenced code blocks verbatim (keep ``` fences intact for native Weixin rendering).
  text = text.replace(/```[^\n`]*\n?[\s\S]*?```/g, (match) => {
    codeBlocks.push(match);
    return `\u0000CODE${codeBlocks.length - 1}\u0000`;
  });

  // 2. Protect inline code spans verbatim (keep backticks for native code chips; never inject ZWSP inside).
  text = text.replace(/`[^`\n]+`/g, (match) => {
    inlineCodes.push(match);
    return `\u0000INLINE${inlineCodes.length - 1}\u0000`;
  });

  // 3. Process Markdown tables according to tableMode (auto keeps native tables in native mode).
  text = processMarkdownTables(text, 'native', tableMode);

  // 4. Clean local file:// links and format external links per linkMode.
  const renderLink = (rawLabel: string, rawUrl: string, isImage: boolean): string => {
    const label = rawLabel.trim();
    const url = rawUrl.trim();
    if (!url) return label;
    if (LOCAL_LINK_PROTOCOLS.test(url)) {
      return formatLocalLinkLabel(label, url);
    }
    if (!label || label === url) return url;
    if (linkMode === 'footnote' && WEB_LINK_PROTOCOLS.test(url)) {
      const idx = registerFootnote(url);
      return `${label} [${idx}]`;
    }
    if (linkMode === 'strip-local' && WEB_LINK_PROTOCOLS.test(url)) {
      return isImage ? `${label} (${url})` : `[${label}](${url})`;
    }
    return `${label} (${url})`;
  };

  text = text.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_m, label: string, url: string) =>
    renderLink(label, url, true),
  );
  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_m, label: string, url: string) =>
    renderLink(label, url, false),
  );
  // Strip bare parenthesized local links like `foo.ts (file:///home/...)`.
  text = text.replace(
    /\s*\((?:file|vscode|cursor|sidecar|conversation):\/\/[^)\s]+\)/gi,
    '',
  );

  // 5. Defang false filename links in prose/tables while keeping inline code & fenced blocks copy-paste clean.
  if (preventFalseLinks) {
    text = defangWeixinFalseLinks(text);
  }

  // 5.5. Protect bare snake_case / UPPER_CASE identifiers from Weixin's Markdown italic parser.
  text = escapeWeixinNativeUnderscores(text);

  // 6. Restore protected inline code spans and fenced code blocks verbatim.
  text = text.replace(/\u0000INLINE(\d+)\u0000/g, (_m, idx: string) => inlineCodes[Number(idx)] ?? '');
  text = text.replace(/\u0000CODE(\d+)\u0000/g, (_m, idx: string) => codeBlocks[Number(idx)] ?? '');

  // 7. Append deduplicated external link footnotes when in footnote mode.
  if (footnotes.length > 0) {
    const footerLines = [
      '📎 参考链接',
      ...footnotes.map((url, idx) => `[${idx + 1}] ${url}`),
    ];
    text = `${text.trimEnd()}\n\n${footerLines.join('\n')}`;
  }

  // 8. Compress excessive blank lines.
  text = text.replace(/\n{3,}/g, '\n\n');
  return text.trim();
}

/** Render Markdown for the Weixin client (native Markdown by default, or stylized plain text). */
export function renderWeixinMarkdown(
  markdown: string,
  options: RenderWeixinMarkdownOptions = {},
): string {
  if (!markdown) return '';
  const renderMode: WeixinRenderMode = options.renderMode ?? 'native';
  const tableMode: WeixinTableMode = options.tableMode ?? 'auto';
  const linkMode: WeixinLinkMode = options.linkMode ?? 'footnote';
  const preventFalseLinks = options.preventFalseLinks !== false;

  if (renderMode === 'native') {
    return renderWeixinNativeMarkdown(markdown, {
      tableMode,
      linkMode,
      preventFalseLinks,
    });
  }

  const codeBlocks: string[] = [];
  const inlineCodes: string[] = [];
  const footnotes: string[] = [];
  const footnoteIndexByUrl = new Map<string, number>();

  const registerFootnote = (url: string): number => {
    const existing = footnoteIndexByUrl.get(url);
    if (existing !== undefined) return existing;
    footnotes.push(url);
    const num = footnotes.length;
    footnoteIndexByUrl.set(url, num);
    return num;
  };

  let text = String(markdown).replace(/\r\n?/g, '\n');

  // 1. Protect fenced code blocks completely (never mutate code or inject zero-width spaces inside).
  text = text.replace(/```([^\n`]*)\n?([\s\S]*?)```/g, (_match, langRaw: string, code: string) => {
    const lang = String(langRaw ?? '').trim();
    const label = lang ? `${lang} 代码` : '代码';
    const body = String(code ?? '').replace(/\n+$/, '');
    codeBlocks.push(`\n【${label}】\n${body}\n────────\n`);
    return `\u0000CODE${codeBlocks.length - 1}\u0000`;
  });

  // 2. Protect inline code spans so underscores/asterisks inside `DEFAULT_TIMEOUT_MS` are untouched.
  text = text.replace(/`([^`\n]+)`/g, (_match, inner: string) => {
    inlineCodes.push(inner);
    return `\u0000INLINE${inlineCodes.length - 1}\u0000`;
  });

  // 3. Convert Markdown tables into mobile-readable cards or compact pairs (unless tableMode='native').
  text = processMarkdownTables(text, 'plain', tableMode);

  // 4. Process links & images BEFORE stripping inline formatting.
  const renderLink = (rawLabel: string, rawUrl: string): string => {
    const label = rawLabel.trim();
    const url = rawUrl.trim();
    if (!url) return label;
    if (LOCAL_LINK_PROTOCOLS.test(url)) {
      return formatLocalLinkLabel(label, url);
    }
    if (!label || label === url) return url;
    if (linkMode === 'footnote' && WEB_LINK_PROTOCOLS.test(url)) {
      const idx = registerFootnote(url);
      return `${label} [${idx}]`;
    }
    return `${label} (${url})`;
  };

  text = text.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_m, label: string, url: string) =>
    renderLink(label, url),
  );
  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_m, label: string, url: string) =>
    renderLink(label, url),
  );
  // Also strip bare parenthesized local links like `foo.ts (file:///home/...)`.
  text = text.replace(
    /\s*\((?:file|vscode|cursor|sidecar|conversation):\/\/[^)\s]+\)/gi,
    '',
  );

  // 5. Block-level formatting: headings, standalone bold subheadings, horizontal rules, quotes, nested lists.
  const blockLines = text.split('\n');
  const formattedLines: string[] = [];

  for (let i = 0; i < blockLines.length; i += 1) {
    const rawLine = blockLines[i];
    const trimmed = rawLine.trim();

    // Horizontal rules
    if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
      formattedLines.push('', '────────', '');
      continue;
    }

    // Markdown headings
    const headingMatch = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(rawLine);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const title = stripInlineFormatting(headingMatch[2].trim());
      if (formattedLines.length > 0 && formattedLines[formattedLines.length - 1] !== '') {
        formattedLines.push('');
      }
      formattedLines.push(level <= 2 ? `▎ ${title}` : `▸ ${title}`);
      continue;
    }

    // Standalone bold line (commonly used as section heading, e.g. `**常用交互命令**`)
    const standaloneBoldMatch = /^\*\*([^*\n]{1,60})\*\*[：:]?$/.exec(trimmed);
    if (standaloneBoldMatch) {
      const title = standaloneBoldMatch[1].trim();
      if (formattedLines.length > 0 && formattedLines[formattedLines.length - 1] !== '') {
        formattedLines.push('');
      }
      formattedLines.push(`▸ ${title}`);
      continue;
    }

    // Blockquotes
    const quoteMatch = /^(\s*)>\s?(.*)$/.exec(rawLine);
    if (quoteMatch) {
      formattedLines.push(`${quoteMatch[1]}｜ ${quoteMatch[2]}`);
      continue;
    }

    // Unordered lists with clean indentation tiers
    const ulMatch = /^(\s*)[-*+]\s+(.*)$/.exec(rawLine);
    if (ulMatch) {
      const indentLen = ulMatch[1].replace(/\t/g, '  ').length;
      const body = ulMatch[2];
      if (indentLen >= 4) {
        formattedLines.push(`    ▪ ${body}`);
      } else if (indentLen >= 2) {
        formattedLines.push(`  ◦ ${body}`);
      } else {
        formattedLines.push(`• ${body}`);
      }
      continue;
    }

    // Top-level ordered list items: add breathing room before item if previous line was long or nested
    const olMatch = /^(\d+)\.\s+(.*)$/.exec(rawLine);
    if (olMatch) {
      const prev = formattedLines[formattedLines.length - 1] ?? '';
      const shouldSpace =
        formattedLines.length > 0 &&
        prev !== '' &&
        !prev.startsWith('▎ ') &&
        !prev.startsWith('▸ ') &&
        (prev.startsWith('  ◦ ') || prev.startsWith('    ▪ ') || prev.length >= 60);
      if (shouldSpace) formattedLines.push('');
      formattedLines.push(`${olMatch[1]}. ${olMatch[2]}`);
      continue;
    }

    formattedLines.push(rawLine);
  }

  text = formattedLines.join('\n');

  // 6. Strip remaining inline emphasis safely (outside inline code & fenced blocks).
  text = stripInlineFormatting(text);

  // 7. Restore inline codes (still outside fenced blocks, so false-link defanging applies cleanly to filenames).
  text = text.replace(/\u0000INLINE(\d+)\u0000/g, (_m, idx: string) => inlineCodes[Number(idx)] ?? '');

  // 8. Defang false filename links outside fenced code blocks.
  if (preventFalseLinks) {
    text = defangWeixinFalseLinks(text);
  }

  // 9. Restore fenced code blocks verbatim.
  text = text.replace(/\u0000CODE(\d+)\u0000/g, (_m, idx: string) => codeBlocks[Number(idx)] ?? '');

  // 10. Append deduplicated external link footnotes when in footnote mode.
  if (footnotes.length > 0) {
    const footerLines = [
      '📎 参考链接',
      ...footnotes.map((url, idx) => `[${idx + 1}] ${url}`),
    ];
    text = `${text.trimEnd()}\n\n${footerLines.join('\n')}`;
  }

  // 11. Compress excessive blank lines.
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
    const paraAt = remaining.lastIndexOf('\n\n', maxChars);
    if (paraAt >= minSoft && paraAt > 0) {
      splitAt = paraAt;
    }
    if (splitAt < 0) {
      const newlineAt = remaining.lastIndexOf('\n', maxChars);
      if (newlineAt >= minSoft && newlineAt > 0) {
        splitAt = newlineAt;
      }
    }
    if (splitAt < 0) {
      const terminators = ['。', '！', '？', '. '];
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
    chunks.push(remaining.slice(0, splitAt).trimEnd());
    remaining = remaining.slice(splitAt).replace(/^\n+/, '');
  }
  if (remaining) chunks.push(remaining);
  return chunks.filter((chunk) => chunk.length > 0);
}

export interface SplitWeixinBubblesOptions {
  maxChars?: number;
  targetBubbleChars?: number;
  maxBubbles?: number;
  bubbleSplit?: WeixinBubbleSplitMode;
}

/**
 * Split rendered text into short, readable mobile chat bubbles at natural section/paragraph
 * boundaries without ever forcing unnecessary `/more` pagination when content fits in `maxBubbles`.
 */
export function splitWeixinBubbles(
  text: string,
  options: SplitWeixinBubblesOptions = {},
): string[] {
  if (typeof text !== 'string' || !text.trim()) return [];
  const maxChars = options.maxChars ?? DEFAULT_WEIXIN_MAX_MESSAGE_CHARS;
  const bubbleSplit = options.bubbleSplit ?? 'auto';
  const targetChars = Math.min(
    maxChars,
    Math.max(250, options.targetBubbleChars ?? DEFAULT_WEIXIN_TARGET_BUBBLE_CHARS),
  );
  const maxBubbles = Math.max(1, Math.trunc(options.maxBubbles ?? 3));

  if (bubbleSplit === 'off' || maxBubbles <= 1 || text.length <= targetChars) {
    return splitWeixinText(text, maxChars);
  }

  // Build atomic blocks: never split inside fenced code blocks (```...```) or rendered plain
  // code blocks (`【...代码】...────────`), even when they contain internal blank lines.
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const rawBlocks: string[] = [];
  let buf: string[] = [];
  let inMarkdownFence = false;
  let inPlainCodeBlock = false;

  const flushBuf = () => {
    const joined = buf.join('\n').trim();
    if (joined) rawBlocks.push(joined);
    buf = [];
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!inPlainCodeBlock && /^```/.test(trimmed)) {
      if (!inMarkdownFence && buf.length > 0 && buf[buf.length - 1].trim() === '') {
        flushBuf();
      }
      inMarkdownFence = !inMarkdownFence;
      buf.push(line);
      continue;
    }
    if (!inMarkdownFence && /^【[^】]*代码】$/.test(trimmed)) {
      inPlainCodeBlock = true;
      buf.push(line);
      continue;
    }
    if (inPlainCodeBlock && trimmed === '────────') {
      buf.push(line);
      inPlainCodeBlock = false;
      continue;
    }
    if (!inMarkdownFence && !inPlainCodeBlock && trimmed === '') {
      flushBuf();
      continue;
    }
    buf.push(line);
  }
  flushBuf();

  // Keep standalone headings attached to their immediately following block (e.g. a table or list)
  // so a bubble never ends with a dangling orphan heading.
  const blocks: string[] = [];
  for (let i = 0; i < rawBlocks.length; i += 1) {
    const blk = rawBlocks[i];
    const isStandaloneHeading =
      !blk.includes('\n') && /^(?:#{1,6}\s|[▎▸]\s)/.test(blk);
    if (
      isStandaloneHeading &&
      i + 1 < rawBlocks.length &&
      blk.length + 2 + rawBlocks[i + 1].length <= maxChars
    ) {
      blocks.push(`${blk}\n\n${rawBlocks[i + 1]}`);
      i += 1;
      continue;
    }
    blocks.push(blk);
  }

  if (blocks.length <= 1) {
    return splitWeixinText(text, maxChars);
  }

  const bubbles: string[] = [];
  let current = '';

  const pushCurrent = () => {
    if (current.trim()) {
      bubbles.push(...splitWeixinText(current.trim(), maxChars));
      current = '';
    }
  };

  for (const block of blocks) {
    const isMajorSectionStart =
      /^#{1,2}\s/.test(block) || block.startsWith('▎ ') || block.startsWith('📎 参考链接');

    if (!current) {
      current = block;
      continue;
    }

    const combinedLen = current.length + 2 + block.length;
    if (combinedLen > maxChars) {
      pushCurrent();
      current = block;
      continue;
    }

    // Prefer starting a fresh bubble on major section breaks once current bubble has substance.
    if (isMajorSectionStart && current.length >= Math.floor(targetChars * 0.45)) {
      pushCurrent();
      current = block;
      continue;
    }

    if (combinedLen > targetChars && current.length >= Math.floor(targetChars * 0.55)) {
      pushCurrent();
      current = block;
      continue;
    }

    current = `${current}\n\n${block}`;
  }
  pushCurrent();

  // Avoid leaving a tiny trailing orphan bubble (< 90 chars) unless it's the links footer.
  while (bubbles.length > 1) {
    const last = bubbles[bubbles.length - 1];
    const prev = bubbles[bubbles.length - 2];
    if (
      last.length < 90 &&
      !last.startsWith('📎 参考链接') &&
      prev.length + 2 + last.length <= maxChars
    ) {
      bubbles.splice(bubbles.length - 2, 2, `${prev}\n\n${last}`);
    } else {
      break;
    }
  }

  // Merge adjacent shortest pairs if semantic splitting produced more bubbles than `maxBubbles`,
  // so multi-bubble formatting never forces `/more` pagination when the reply fits within maxChars.
  while (bubbles.length > maxBubbles) {
    let bestIdx = -1;
    let bestLen = Infinity;
    for (let i = 0; i < bubbles.length - 1; i += 1) {
      const mergedLen = bubbles[i].length + 2 + bubbles[i + 1].length;
      if (mergedLen <= maxChars && mergedLen < bestLen) {
        bestLen = mergedLen;
        bestIdx = i;
      }
    }
    if (bestIdx < 0) break;
    bubbles.splice(bestIdx, 2, `${bubbles[bestIdx]}\n\n${bubbles[bestIdx + 1]}`);
  }

  return bubbles;
}

export class WeixinSendBudget {
  private readonly remainingByUser = new Map<string, number>();
  private readonly maxByUser = new Map<string, number>();

  constructor(
    private defaultBudget = 8,
    private readonly maxEntries = WEIXIN_MAX_BUDGET_ENTRIES,
  ) {}

  private setBounded(userId: string, value: number, maxBudget?: number): void {
    this.remainingByUser.delete(userId);
    this.remainingByUser.set(userId, value);
    if (maxBudget !== undefined) {
      this.maxByUser.delete(userId);
      this.maxByUser.set(userId, maxBudget);
    }
    while (this.remainingByUser.size > this.maxEntries) {
      const oldest = this.remainingByUser.keys().next().value;
      if (oldest === undefined) break;
      this.remainingByUser.delete(oldest);
      this.maxByUser.delete(oldest);
    }
  }

  setDefaultBudget(value: number): void {
    this.defaultBudget = Math.max(0, Math.trunc(value));
  }

  reset(userId: string, budget = this.defaultBudget): void {
    const normalized = Math.max(0, Math.trunc(budget));
    this.setBounded(userId, normalized, normalized);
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
    const cap = this.maxByUser.get(userId) ?? Math.max(0, Math.trunc(this.defaultBudget));
    this.setBounded(userId, current - count, cap);
    return true;
  }

  refund(userId: string, count = 1): void {
    if (count <= 0) return;
    const current = this.remaining(userId);
    const cap = this.maxByUser.get(userId) ?? Math.max(0, Math.trunc(this.defaultBudget));
    this.setBounded(userId, Math.min(cap, current + count), cap);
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
    private readonly maxEntries = WEIXIN_MAX_PAGINATION_ENTRIES,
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

  private pruneExpired(current: number): void {
    for (const [chatId, entry] of this.entries) {
      if (current - entry.createdAt > this.ttlMs) {
        this.entries.delete(chatId);
      }
    }
  }

  private setBounded(chatId: string, entry: WeixinPaginationEntry, current: number): void {
    this.entries.delete(chatId);
    this.entries.set(chatId, entry);
    if (this.entries.size > this.maxEntries) {
      this.pruneExpired(current);
      while (this.entries.size > this.maxEntries) {
        const oldest = this.entries.keys().next().value;
        if (oldest === undefined) break;
        this.entries.delete(oldest);
      }
    }
  }

  set(chatId: string, chunks: string[], createdAt = this.now()): void {
    const cleaned = chunks.filter((chunk) => typeof chunk === 'string' && chunk.length > 0);
    if (cleaned.length === 0) {
      this.entries.delete(chatId);
      return;
    }
    this.setBounded(chatId, { chunks: [...cleaned], createdAt }, createdAt);
  }

  prepend(chatId: string, chunks: string[], now = this.now()): void {
    const cleaned = chunks.filter((chunk) => typeof chunk === 'string' && chunk.length > 0);
    if (cleaned.length === 0) return;
    const existing = this.expire(chatId, now);
    this.setBounded(
      chatId,
      {
        chunks: [...cleaned, ...(existing?.chunks ?? [])],
        createdAt: existing?.createdAt ?? now,
      },
      now,
    );
  }

  append(chatId: string, chunks: string[], now = this.now()): void {
    const cleaned = chunks.filter((chunk) => typeof chunk === 'string' && chunk.length > 0);
    if (cleaned.length === 0) return;
    const existing = this.expire(chatId, now);
    if (!existing) {
      this.setBounded(chatId, { chunks: [...cleaned], createdAt: now }, now);
      return;
    }
    existing.chunks.push(...cleaned);
    this.setBounded(chatId, existing, now);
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
  renderMode?: WeixinRenderMode;
  tableMode?: WeixinTableMode;
  linkMode?: WeixinLinkMode;
  preventFalseLinks?: boolean;
  bubbleSplit?: WeixinBubbleSplitMode;
  targetBubbleChars?: number;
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

  const remainingBudget = Math.max(0, budget.remaining(options.chatId));
  const limit = Math.min(maxChunksPerTurn, remainingBudget);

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
    const rendered =
      options.markdown === false
        ? raw
        : renderWeixinMarkdown(raw, {
            renderMode: options.renderMode,
            tableMode: options.tableMode,
            linkMode: options.linkMode,
            preventFalseLinks: options.preventFalseLinks,
          });
    chunks = splitWeixinBubbles(rendered, {
      maxChars,
      targetBubbleChars: options.targetBubbleChars,
      maxBubbles: Math.max(1, limit || maxChunksPerTurn),
      bubbleSplit: options.markdown === false ? 'off' : (options.bubbleSplit ?? 'auto'),
    }).filter((chunk) => chunk.length > 0);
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

  const sendOne = async (
    text: string,
    failedFromIndex: number,
  ): Promise<'sent' | 'quota' | 'stop'> => {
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
      // Preserve unsent chunks on transient/timeout errors so the user can recover via /more
      // without losing an already-generated model response.
      storeRemaining(failedFromIndex);
      warn('[weixin] send failed; preserved unsent chunks in /more queue for recovery');
      throw error;
    }
  };

  if (total <= limit) {
    for (let i = 0; i < total; i += 1) {
      const marker = isMore && i === total - 1 ? '\n\n（已全部发送完毕）' : '';
      const status = await sendOne(`${chunks[i]}${marker}`, i);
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
    const first = `${chunks[0]}\n\n[还有 ${total - 1} 段，回复「继续」或 /more 查看]`;
    const status = await sendOne(first, 0);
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
    const status = await sendOne(chunks[i], i);
    if (status !== 'sent') {
      if (status === 'quota') result.quotaExhausted = true;
      storeRemaining(i);
      return result;
    }
  }

  const notice = `📄 回复较长，已发送第 1~${contentCount}/${total} 段，回复「继续」或 /more 查看后续（剩余 ${total - contentCount} 段）。`;
  const noticeStatus = await sendOne(notice, contentCount);
  if (noticeStatus === 'quota') result.quotaExhausted = true;
  storeRemaining(contentCount);
  return result;
}
