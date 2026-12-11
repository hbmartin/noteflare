/*
 * Recognizes the image and video formats the editor shows inline from their first bytes. Some sources send
 * files with no type, or a generic one: drags from certain apps, share sheets, and API clients that never
 * set it. The editor chooses the block from the type, so such a photo would land as a generic file. This
 * table is deliberately small; anything it does not know keeps the type it arrived with.
 */

/** How many leading bytes `detectMediaType` needs. */
export const FILE_SIGNATURE_BYTES = 64;

export type DetectedMediaType =
  | "image/png"
  | "image/jpeg"
  | "image/gif"
  | "image/webp"
  | "image/avif"
  | "video/mp4"
  | "video/webm"
  | "video/quicktime";

const DETECTABLE = new Set<string>([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "video/mp4",
  "video/webm",
  "video/quicktime",
]);

/** Alternative names some platforms send for the same formats. */
const ALIASES: Record<string, DetectedMediaType> = {
  "image/jpg": "image/jpeg",
  "image/pjpeg": "image/jpeg",
  "video/x-m4v": "video/mp4",
  "video/x-quicktime": "video/quicktime",
};

const GENERIC = new Set(["", "application/octet-stream", "binary/octet-stream", "application/unknown"]);

/** ISO base media brands that mean an MP4 video. HEIC, audio-only M4A and 3GP are left out on purpose. */
const MP4_BRANDS = new Set([
  "isom",
  "iso2",
  "iso3",
  "iso4",
  "iso5",
  "iso6",
  "mp41",
  "mp42",
  "avc1",
  "dash",
  "M4V ",
  "mmp4",
  "MSNV",
]);

function baseType(type: string) {
  return type.toLowerCase().split(";", 1)[0]!.trim();
}

function matches(bytes: Uint8Array, signature: readonly number[], offset = 0) {
  return (
    bytes.length >= offset + signature.length && signature.every((value, index) => bytes[offset + index] === value)
  );
}

function ascii(bytes: Uint8Array, offset: number, length: number) {
  if (bytes.length < offset + length) return "";
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

function isoBaseMediaType(bytes: Uint8Array): DetectedMediaType | null {
  const major = ascii(bytes, 8, 4);
  const boxSize = ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0;
  const end = Math.min(bytes.length, boxSize || bytes.length);
  const brands = [major];
  for (let offset = 16; offset + 4 <= end; offset += 4) brands.push(ascii(bytes, offset, 4));
  if (brands.includes("avif") || brands.includes("avis")) return "image/avif";
  if (major === "qt  ") return "video/quicktime";
  if (MP4_BRANDS.has(major)) return "video/mp4";
  return null;
}

/** The format the bytes start with, or null when it is not one of the formats above. */
export function detectMediaType(bytes: Uint8Array): DetectedMediaType | null {
  if (matches(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (matches(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  const gif = ascii(bytes, 0, 6);
  if (gif === "GIF87a" || gif === "GIF89a") return "image/gif";
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") return "image/webp";
  if (ascii(bytes, 4, 4) === "ftyp") return isoBaseMediaType(bytes);
  // Older QuickTime movies start with a movie or wide atom instead of a file type box.
  if (["moov", "wide"].includes(ascii(bytes, 4, 4))) return "video/quicktime";
  // WebM is Matroska with a "webm" document type; other Matroska files are not listed here.
  if (matches(bytes, [0x1a, 0x45, 0xdf, 0xa3]))
    return ascii(bytes, 0, bytes.length).includes("webm") ? "video/webm" : null;
  return null;
}

/** Whether a declared type says nothing about the content. */
export function isGenericMediaType(type: string) {
  return GENERIC.has(baseType(type));
}

export type MediaTypeResolution = {
  /** The type to store: the detected type for a generic declaration, otherwise the declared type. */
  type: string;
  /** Set when a declared image or video type this table knows disagrees with the bytes. */
  mismatch: { declared: string; detected: DetectedMediaType | null } | null;
};

/**
 * Fills in a generic declared type from the bytes. A specific declared type is kept even when the bytes
 * disagree, and the disagreement is reported for logging only.
 */
export function resolveMediaType(declared: string, bytes: Uint8Array): MediaTypeResolution {
  const detected = detectMediaType(bytes);
  if (isGenericMediaType(declared)) return { type: detected ?? declared, mismatch: null };
  const base = baseType(declared);
  const normalized = ALIASES[base] ?? base;
  if (DETECTABLE.has(normalized) && detected !== normalized) {
    return { type: declared, mismatch: { declared: normalized, detected } };
  }
  return { type: declared, mismatch: null };
}
