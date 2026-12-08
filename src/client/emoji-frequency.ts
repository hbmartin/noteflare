import { readPreference, savePreference } from "./WorkspaceUI";

/** Most recent first. Counts decide the ranking; recency breaks ties. */
export type EmojiUsage = { emoji: string; count: number }[];

const TRACKED = 30;
const FREQUENT = 24;
const MAX_COUNT = 1_000_000;

export function emojiUsageKey(workspaceId: string, userId: string) {
  return `notes:ui:${workspaceId}:${userId}:emoji-frequency`;
}

/** Stored preferences are untrusted: keep only well-formed, unique entries. */
export function readEmojiUsage(key: string): EmojiUsage {
  const stored: unknown = readPreference<unknown>(key, {});
  if (!Array.isArray(stored)) return [];
  const seen = new Set<string>();
  const usage: EmojiUsage = [];
  for (const entry of stored as unknown[]) {
    if (typeof entry !== "object" || entry === null) continue;
    const { emoji, count } = entry as { emoji?: unknown; count?: unknown };
    if (typeof emoji !== "string" || !emoji || emoji.length > 32 || seen.has(emoji)) continue;
    if (typeof count !== "number" || !Number.isInteger(count) || count < 1) continue;
    seen.add(emoji);
    usage.push({ emoji, count: Math.min(count, MAX_COUNT) });
    if (usage.length === TRACKED) break;
  }
  return usage;
}

function ranked(usage: EmojiUsage) {
  // Array.prototype.sort is stable, so equal counts keep their recency order.
  return [...usage].sort((left, right) => right.count - left.count);
}

/** Counts one use. The emoji just used is never the one evicted. */
export function recordEmoji(usage: EmojiUsage, emoji: string): EmojiUsage {
  const count = Math.min((usage.find((entry) => entry.emoji === emoji)?.count ?? 0) + 1, MAX_COUNT);
  const others = usage.filter((entry) => entry.emoji !== emoji);
  if (others.length >= TRACKED) {
    const kept = new Set(ranked(others).slice(0, TRACKED - 1));
    return [{ emoji, count }, ...others.filter((entry) => kept.has(entry))];
  }
  return [{ emoji, count }, ...others];
}

/** The top emojis by count, always including the last one used. */
export function frequentEmojis(usage: EmojiUsage): string[] {
  const top = ranked(usage)
    .slice(0, FREQUENT)
    .map((entry) => entry.emoji);
  const last = usage[0]?.emoji;
  if (last && !top.includes(last)) top.splice(FREQUENT - 1, 1, last);
  return top;
}

/** Puts frequently used matches first and records each pick. Other matches keep the picker's order. */
export function rankEmojiItems<T extends { id: string; onItemClick: () => void }>(items: T[], key: string): T[] {
  const order = new Map(frequentEmojis(readEmojiUsage(key)).map((emoji, index) => [emoji, index]));
  return items
    .map((item, index) => ({ item, index, rank: order.get(item.id) ?? FREQUENT + index }))
    .sort((left, right) => left.rank - right.rank || left.index - right.index)
    .map(({ item }) => ({
      ...item,
      onItemClick: () => {
        savePreference(key, recordEmoji(readEmojiUsage(key), item.id));
        item.onItemClick();
      },
    }));
}
