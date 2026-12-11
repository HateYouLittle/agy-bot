export interface DetectedImageFormat {
  mimeType: string;
  ext: string;
}

const DEFAULT_IMAGE_FORMAT: DetectedImageFormat = { mimeType: 'image/png', ext: '.png' };

const MIME_FORMAT_TABLE = new Map<string, DetectedImageFormat>([
  ['image/jpeg', { mimeType: 'image/jpeg', ext: '.jpg' }],
  ['image/jpg', { mimeType: 'image/jpeg', ext: '.jpg' }],
  ['image/pjpeg', { mimeType: 'image/jpeg', ext: '.jpg' }],
  ['image/png', DEFAULT_IMAGE_FORMAT],
  ['image/webp', { mimeType: 'image/webp', ext: '.webp' }],
  ['image/gif', { mimeType: 'image/gif', ext: '.gif' }],
  ['image/bmp', { mimeType: 'image/bmp', ext: '.bmp' }],
]);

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
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) {
    return { mimeType: 'image/bmp', ext: '.bmp' };
  }
  return undefined;
}

/** Sniff the true image format by decoding only the leading header bytes of a base64 string. */
export function detectImageFormatFromBase64(base64Data: string): DetectedImageFormat | undefined {
  const head = base64Data.trim().slice(0, 32);
  if (!head) return undefined;
  return detectImageFormatFromBuffer(Buffer.from(head, 'base64'));
}

/** Normalize an HTTP/declared image MIME header (stripping parameters and legacy aliases). */
export function normalizeImageMime(headerMime?: string): DetectedImageFormat | undefined {
  if (!headerMime) return undefined;
  const bare = headerMime.split(';', 1)[0]?.trim().toLowerCase();
  return bare ? MIME_FORMAT_TABLE.get(bare) : undefined;
}

/** Resolve image format preferring magic bytes over HTTP header, defaulting to PNG. */
export function resolveImageFormat(buf: Buffer, headerMime?: string): DetectedImageFormat {
  return detectImageFormatFromBuffer(buf) ?? normalizeImageMime(headerMime) ?? DEFAULT_IMAGE_FORMAT;
}

/** Resolve ACP image block MIME type from actual base64 payload bytes first, then declared MIME. */
export function resolveBase64ImageMimeType(base64Data: string, declaredMimeType?: string): string {
  return (
    detectImageFormatFromBase64(base64Data)?.mimeType ??
    normalizeImageMime(declaredMimeType)?.mimeType ??
    declaredMimeType ??
    DEFAULT_IMAGE_FORMAT.mimeType
  );
}
