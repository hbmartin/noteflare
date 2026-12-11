import { describe, expect, it } from "vitest";
import { detectMediaType, FILE_SIGNATURE_BYTES, isGenericMediaType, resolveMediaType } from "./file-signature";

function bytes(...parts: Array<string | number[]>) {
  return new Uint8Array(
    parts.flatMap((part) => (typeof part === "string" ? Array.from(part, (c) => c.charCodeAt(0)) : part)),
  );
}

/** An ISO base media file type box with the given major and compatible brands. */
function ftyp(major: string, ...compatible: string[]) {
  const size = 16 + compatible.length * 4;
  return bytes([0, 0, 0, size], "ftyp", major, [0, 0, 0, 0], ...compatible, "....mdat");
}

const HEADERS = {
  "image/png": bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13], "IHDR"),
  "image/jpeg": bytes([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10], "JFIF"),
  "image/gif": bytes("GIF89a", [1, 0, 1, 0]),
  "image/webp": bytes("RIFF", [0x24, 0, 0, 0], "WEBPVP8 "),
  "image/avif": ftyp("avif", "mif1", "miaf"),
  "video/mp4": ftyp("isom", "isom", "iso2", "avc1", "mp41"),
} as const;

describe("file signatures", () => {
  it.each(Object.entries(HEADERS))("recognizes %s", (type, header) => {
    expect(detectMediaType(header)).toBe(type);
  });

  it("recognizes AVIF behind a generic major brand and a video-specific MP4 major brand", () => {
    expect(detectMediaType(ftyp("mif1", "avif", "miaf"))).toBe("image/avif");
    expect(detectMediaType(ftyp("M4V ", "M4V ", "mp42"))).toBe("video/mp4");
  });

  it("leaves ambiguous containers and misleading box names untyped", () => {
    expect(detectMediaType(ftyp("isom", "isom", "iso2", "mp41"))).toBeNull();
    expect(detectMediaType(ftyp("qt  ", "qt  "))).toBeNull();
    expect(detectMediaType(bytes([0, 0, 0, 8], "wide", [0, 0, 0, 0], "mdat"))).toBeNull();
    expect(detectMediaType(bytes("the wide ocean"))).toBeNull();
    expect(detectMediaType(bytes("the moov fragment"))).toBeNull();
    expect(detectMediaType(bytes([0x1a, 0x45, 0xdf, 0xa3, 0x42, 0x82, 0x84], "webm"))).toBeNull();
    expect(detectMediaType(ftyp("isom", "avc1").subarray(0, 18))).toBeNull();
    expect(detectMediaType(bytes([0, 0, 0, 17], "ftyp", "avc1", [0, 0, 0, 0, 0]))).toBeNull();
  });

  it("leaves unlisted formats, truncated headers and other bytes unrecognized", () => {
    expect(detectMediaType(ftyp("heic", "mif1", "heic"))).toBeNull();
    expect(detectMediaType(ftyp("M4A ", "M4A ", "mp42"))).toBeNull();
    expect(detectMediaType(bytes([0x1a, 0x45, 0xdf, 0xa3, 0x42, 0x82, 0x88], "matroska"))).toBeNull();
    expect(detectMediaType(bytes([0x89, 0x50, 0x4e]))).toBeNull();
    expect(detectMediaType(bytes("RIFF", [0, 0, 0, 0], "WAVE"))).toBeNull();
    expect(detectMediaType(bytes("%PDF-1.7"))).toBeNull();
    expect(detectMediaType(new Uint8Array())).toBeNull();
    expect(detectMediaType(new Uint8Array(FILE_SIGNATURE_BYTES).fill(0xff))).toBeNull();
  });

  it("treats empty and octet-stream types as saying nothing", () => {
    for (const type of [
      "",
      "application/octet-stream",
      "Application/Octet-Stream; charset=binary",
      "binary/octet-stream",
    ])
      expect(isGenericMediaType(type)).toBe(true);
    for (const type of ["image/png", "text/plain", "application/pdf"]) expect(isGenericMediaType(type)).toBe(false);
  });
});

describe("resolving an upload's type", () => {
  it("fills in a generic type from the bytes", () => {
    expect(resolveMediaType("", HEADERS["image/png"])).toEqual({ type: "image/png", mismatch: null });
    expect(resolveMediaType("application/octet-stream", HEADERS["video/mp4"])).toEqual({
      type: "video/mp4",
      mismatch: null,
    });
    expect(resolveMediaType("application/octet-stream", bytes("%PDF"))).toEqual({
      type: "application/octet-stream",
      mismatch: null,
    });
  });

  it("keeps a declared type and reports a disagreement it can judge", () => {
    expect(resolveMediaType("image/png", HEADERS["image/jpeg"])).toEqual({
      type: "image/png",
      mismatch: { declared: "image/png", detected: "image/jpeg" },
    });
    expect(resolveMediaType("video/mp4", bytes("not a video"))).toEqual({
      type: "video/mp4",
      mismatch: null,
    });
    expect(resolveMediaType("image/jpg", HEADERS["image/jpeg"])).toEqual({ type: "image/jpg", mismatch: null });
    expect(resolveMediaType("image/bmp", HEADERS["image/png"])).toEqual({ type: "image/bmp", mismatch: null });
    expect(resolveMediaType("text/plain", HEADERS["image/png"])).toEqual({ type: "text/plain", mismatch: null });
  });
});
