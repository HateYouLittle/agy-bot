import { closeSync, openSync, readSync } from 'node:fs';

export interface DetectedImageFormat {
  mimeType: string;
  ext: string;
}

const DEFAULT_IMAGE_FORMAT: DetectedImageFormat = { mimeType: 'image/png', ext: '.png' };

const ACP_SUPPORTED_IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
]);

const FEISHU_UPLOADABLE_IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/tiff',
  'image/bmp',
  'image/x-icon',
]);

const MIME_FORMAT_TABLE = new Map<string, DetectedImageFormat>([
  ['image/jpeg', { mimeType: 'image/jpeg', ext: '.jpg' }],
  ['image/jpg', { mimeType: 'image/jpeg', ext: '.jpg' }],
  ['image/pjpeg', { mimeType: 'image/jpeg', ext: '.jpg' }],
  ['image/png', DEFAULT_IMAGE_FORMAT],
  ['image/webp', { mimeType: 'image/webp', ext: '.webp' }],
  ['image/gif', { mimeType: 'image/gif', ext: '.gif' }],
  ['image/bmp', { mimeType: 'image/bmp', ext: '.bmp' }],
  ['image/x-ms-bmp', { mimeType: 'image/bmp', ext: '.bmp' }],
  ['image/tiff', { mimeType: 'image/tiff', ext: '.tiff' }],
  ['image/tif', { mimeType: 'image/tiff', ext: '.tiff' }],
  ['image/x-icon', { mimeType: 'image/x-icon', ext: '.ico' }],
  ['image/vnd.microsoft.icon', { mimeType: 'image/x-icon', ext: '.ico' }],
  ['image/heic', { mimeType: 'image/heic', ext: '.heic' }],
  ['image/heif', { mimeType: 'image/heif', ext: '.heif' }],
  ['image/avif', { mimeType: 'image/avif', ext: '.avif' }],
  ['image/svg+xml', { mimeType: 'image/svg+xml', ext: '.svg' }],
]);

function matchIsoBmffBrand(brand: string): DetectedImageFormat | undefined {
  if (brand === 'avif' || brand === 'avis') {
    return { mimeType: 'image/avif', ext: '.avif' };
  }
  if (brand === 'heic' || brand === 'heix' || brand === 'hevc' || brand === 'hevx') {
    return { mimeType: 'image/heic', ext: '.heic' };
  }
  if (brand === 'mif1' || brand === 'msf1' || brand === 'heif') {
    return { mimeType: 'image/heif', ext: '.heif' };
  }
  return undefined;
}

/** Sniff the true image MIME type and canonical extension from magic header bytes. */
export function detectImageFormatFromBuffer(buf: Buffer): DetectedImageFormat | undefined {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mimeType: 'image/jpeg', ext: '.jpg' };
  }
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return DEFAULT_IMAGE_FORMAT;
  }
  if (
    buf.length >= 6 &&
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    return { mimeType: 'image/gif', ext: '.gif' };
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { mimeType: 'image/webp', ext: '.webp' };
  }
  // BMP requires 14-byte BITMAPFILEHEADER with reserved bytes 6..9 = 0 and pixel data offset >= 14
  if (
    buf.length >= 14 &&
    buf[0] === 0x42 &&
    buf[1] === 0x4d &&
    buf[6] === 0x00 &&
    buf[7] === 0x00 &&
    buf[8] === 0x00 &&
    buf[9] === 0x00 &&
    buf.readUInt32LE(10) >= 14
  ) {
    return { mimeType: 'image/bmp', ext: '.bmp' };
  }
  // TIFF (little-endian II*\0 or big-endian MM\0*)
  if (
    buf.length >= 4 &&
    ((buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a && buf[3] === 0x00) ||
      (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && buf[3] === 0x2a))
  ) {
    return { mimeType: 'image/tiff', ext: '.tiff' };
  }
  // ICO (00 00 01 00)
  if (buf.length >= 4 && buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && buf[3] === 0x00) {
    return { mimeType: 'image/x-icon', ext: '.ico' };
  }
  // ISO BMFF (AVIF / HEIC / HEIF)
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const major = buf.subarray(8, 12).toString('ascii');
    const matchedMajor = matchIsoBmffBrand(major);
    if (matchedMajor) return matchedMajor;

    const maxScan = Math.min(buf.length, 32);
    for (let offset = 16; offset + 4 <= maxScan; offset += 4) {
      const compat = buf.subarray(offset, offset + 4).toString('ascii');
      const matchedCompat = matchIsoBmffBrand(compat);
      if (matchedCompat) return matchedCompat;
    }
  }
  // SVG text header
  if (buf.length >= 4) {
    const headText = buf
      .subarray(0, 256)
      .toString('utf8')
      .replace(/^\uFEFF/, '')
      .trimStart()
      .toLowerCase();
    if (headText.startsWith('<svg') || (headText.startsWith('<?xml') && headText.includes('<svg'))) {
      return { mimeType: 'image/svg+xml', ext: '.svg' };
    }
  }
  return undefined;
}

/** Strip optional data URL prefix and whitespace/newlines from a base64 image payload. */
export function stripBase64DataUrlPrefix(base64Data: string): string {
  return base64Data
    .trim()
    .replace(/^data:[^;,\s]+;base64,/i, '')
    .replace(/\s+/g, '');
}

/** Sniff the true image format by decoding only the leading header bytes of a base64 string. */
export function detectImageFormatFromBase64(base64Data: string): DetectedImageFormat | undefined {
  const cleaned = stripBase64DataUrlPrefix(base64Data);
  const head = cleaned.slice(0, 64);
  if (head.length < 4) return undefined;
  return detectImageFormatFromBuffer(Buffer.from(head, 'base64'));
}

/** Normalize an HTTP/declared image MIME header (stripping parameters and legacy aliases). */
export function normalizeImageMime(headerMime?: string): DetectedImageFormat | undefined {
  if (!headerMime) return undefined;
  const bare = headerMime.split(';', 1)[0]?.trim().toLowerCase();
  return bare ? MIME_FORMAT_TABLE.get(bare) : undefined;
}

/** Whether the MIME type is safe for inline ACP multimodal image blocks. */
export function isAcpSupportedImageMime(mimeType?: string): boolean {
  const norm = normalizeImageMime(mimeType);
  return Boolean(norm && ACP_SUPPORTED_IMAGE_MIMES.has(norm.mimeType));
}

/** Whether the MIME type is supported by Feishu im.v1.image.create uploads. */
export function isFeishuUploadableImageMime(mimeType?: string): boolean {
  const norm = normalizeImageMime(mimeType);
  return Boolean(norm && FEISHU_UPLOADABLE_IMAGE_MIMES.has(norm.mimeType));
}

/** Detect empty responses, text/HTML/JSON content types, or Feishu JSON error payloads. */
export function looksLikeErrorPayload(buf: Buffer, headerMime?: string): boolean {
  if (buf.length === 0) return true;
  const bareHeader = headerMime?.split(';', 1)[0]?.trim().toLowerCase();
  if (
    bareHeader &&
    (bareHeader.startsWith('application/json') ||
      bareHeader.startsWith('text/html') ||
      bareHeader.startsWith('text/plain'))
  ) {
    return true;
  }
  if (buf.length <= 8192) {
    const trimmed = buf.toString('utf8').trimStart();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        if (parsed && typeof parsed === 'object' && typeof parsed.code === 'number' && Number.isFinite(parsed.code) && parsed.code !== 0) {
          return true;
        }
      } catch {
        // Not valid JSON
      }
    }
  }
  return false;
}

/** Resolve image format preferring magic bytes over HTTP header, returning undefined if invalid/unknown. */
export function resolveImageFormat(buf: Buffer, headerMime?: string): DetectedImageFormat | undefined {
  if (buf.length === 0 || looksLikeErrorPayload(buf, headerMime)) {
    return undefined;
  }
  return detectImageFormatFromBuffer(buf) ?? normalizeImageMime(headerMime);
}

/** Resolve ACP image block MIME type strictly from actual base64 magic bytes for ACP-supported formats. */
export function resolveBase64ImageMimeType(
  base64Data: string,
  _declaredMimeType?: string,
): string | undefined {
  const detected = detectImageFormatFromBase64(base64Data);
  if (detected && isAcpSupportedImageMime(detected.mimeType)) {
    return detected.mimeType;
  }
  return undefined;
}

/** Sniff the true image format from the leading bytes of a local file without reading the whole file. */
export function detectImageFormatFromFile(filePath: string): DetectedImageFormat | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.alloc(256);
    const bytesRead = readSync(fd, buf, 0, 256, 0);
    if (bytesRead <= 0) return undefined;
    return detectImageFormatFromBuffer(buf.subarray(0, bytesRead));
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}
