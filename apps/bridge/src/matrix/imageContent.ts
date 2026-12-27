export interface ImageSize {
  readonly width: number;
  readonly height: number;
}

export interface DetectedImageType {
  readonly mimeType: "image/jpeg" | "image/png" | "image/gif" | "image/webp";
  readonly extension: string;
}

/**
 * Detect the image formats every Threema client can display from their magic bytes. `undefined`
 * means "not one of these", not "not an image" (e.g. HEIC, AVIF).
 */
export function detectImageType(bytes: Buffer): DetectedImageType | undefined {
  const header = bytes.toString("latin1", 0, 12);
  if (header.startsWith("\xff\xd8\xff")) return { mimeType: "image/jpeg", extension: "jpg" };
  if (header.startsWith("\x89PNG\r\n\x1a\n")) return { mimeType: "image/png", extension: "png" };
  if (/^GIF8[79]a/.test(header)) return { mimeType: "image/gif", extension: "gif" };
  if (/^RIFF[^]{4}WEBP/.test(header)) return { mimeType: "image/webp", extension: "webp" };
  return undefined;
}

/** Tell HEIC and AVIF apart from the brands in the leading ISO-BMFF `ftyp` box. */
export function detectHeifType(bytes: Buffer): "image/heic" | "image/avif" | undefined {
  if (bytes.length < 12 || bytes.toString("latin1", 4, 8) !== "ftyp") return undefined;
  const brands = bytes.toString("latin1", 8, Math.min(bytes.readUInt32BE(0), 256));
  // AVIF first: both formats may also list the generic "mif1" brand.
  if (/avi[fs]/.test(brands)) return "image/avif";
  if (/hei[cxms]|hev[cxms]|mif1|msf1/.test(brands)) return "image/heic";
  return undefined;
}

/**
 * Read the stored pixel size from a JPEG or PNG header. EXIF rotation is not applied. Returns
 * `undefined` for other formats and for malformed data.
 */
export function readImageSize(bytes: Buffer): ImageSize | undefined {
  switch (detectImageType(bytes)?.mimeType) {
    case "image/png":
      return bytes.length < 24 ? undefined : positiveSize(bytes.readUInt32BE(16), bytes.readUInt32BE(20));
    case "image/jpeg":
      return readJpegSize(bytes);
    default:
      return undefined;
  }
}

/** Largest edge a JPEG can have; bounds the untrusted sizes from events. */
const MAX_IMAGE_EDGE = 65_535;

/** Return the size only when both values are positive integers of a plausible magnitude. */
export function positiveSize(width: unknown, height: unknown): ImageSize | undefined {
  return isPlausibleEdge(width) && isPlausibleEdge(height) ? { width, height } : undefined;
}

/**
 * True for empty content and for text that is an HTML page or a JSON object (typically an error
 * response stored as an image). Unknown binary formats and SVG are not rejected.
 */
export function isClearlyNotAnImage(bytes: Buffer): boolean {
  const text = bytes
    .toString("utf8", 0, 1024)
    .replace(/^\ufeff/, "")
    .trimStart();
  if (text === "" || /^\{\s*"/.test(text)) return true;
  if (!text.startsWith("<")) return false;
  const firstElement = /<(svg|!doctype\s+html|html)\b/i.exec(text)?.[1];
  return firstElement !== undefined && firstElement.toLowerCase() !== "svg";
}

function isPlausibleEdge(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) > 0 && (value as number) <= MAX_IMAGE_EDGE;
}

function readJpegSize(bytes: Buffer): ImageSize | undefined {
  // Walk the segments after SOI until a start-of-frame segment (SOF0-SOF15 without DHT, JPG, DAC).
  let offset = 2;
  while (offset + 9 <= bytes.length && bytes[offset] === 0xff) {
    const marker = bytes.readUInt8(offset + 1);
    if (marker === 0xff) {
      offset += 1; // Fill byte
      continue;
    }
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return positiveSize(bytes.readUInt16BE(offset + 7), bytes.readUInt16BE(offset + 5));
    }
    const segmentLength = bytes.readUInt16BE(offset + 2);
    if (segmentLength < 2) return undefined;
    offset += 2 + segmentLength;
  }
  return undefined;
}
