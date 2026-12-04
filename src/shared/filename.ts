export const NORMALIZED_FILENAME_MAX_LENGTH = 180;

export function sanitizeFilename(name: string) {
  return name.replace(/[\r\n"\\/]/g, "_").trim();
}

/**
 * The filename normalization shared by the Worker and import CLI when computing
 * attachment upload request hashes. Both sides must hash the same filename bytes.
 *
 * Idempotent by construction: the trailing trim runs after the length cap, so
 * re-normalizing an already-normalized name is a no-op even when the cap lands on
 * whitespace.
 */
export function normalizeFilename(name: string) {
  return sanitizeFilename(name).slice(0, NORMALIZED_FILENAME_MAX_LENGTH).trim() || "download";
}

export function filenameWithSuffix(stem: string, suffix: string) {
  const truncated = sanitizeFilename(stem)
    .slice(0, NORMALIZED_FILENAME_MAX_LENGTH - suffix.length)
    .replace(/[\uD800-\uDBFF]$/, "")
    .replace(/[\uD800-\uDFFF]/gu, "�")
    .trimEnd();
  return `${truncated || "download"}${suffix}`;
}
