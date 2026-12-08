// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  emojiUsageKey,
  frequentEmojis,
  rankEmojiItems,
  readEmojiUsage,
  recordEmoji,
  type EmojiUsage,
} from "./emoji-frequency";

const key = emojiUsageKey("workspace", "user");
const emojis = (count: number) => Array.from({ length: count }, (_, index) => String.fromCodePoint(0x1f600 + index));

beforeEach(() => localStorage.clear());

describe("recordEmoji", () => {
  it("counts a pick and moves it to the front", () => {
    const usage = recordEmoji(recordEmoji(recordEmoji([], "a"), "b"), "a");
    expect(usage).toEqual([
      { emoji: "a", count: 2 },
      { emoji: "b", count: 1 },
    ]);
  });

  it("tracks 30 emojis and evicts the least used, never the one just picked", () => {
    let usage: EmojiUsage = [];
    for (const emoji of emojis(30)) usage = recordEmoji(recordEmoji(usage, emoji), emoji);
    // Every tracked emoji has two picks, so the new one takes the place of the oldest of them.
    usage = recordEmoji(usage, "new");
    expect(usage).toHaveLength(30);
    expect(usage[0]).toEqual({ emoji: "new", count: 1 });
    expect(usage.map((entry) => entry.emoji)).not.toContain(emojis(30)[0]);
    // Now "new" is the least used of the others, so it makes room for the latest pick.
    usage = recordEmoji(usage, "newer");
    expect(usage).toHaveLength(30);
    expect(usage[0]).toEqual({ emoji: "newer", count: 1 });
    expect(usage.map((entry) => entry.emoji)).not.toContain("new");
  });
});

describe("frequentEmojis", () => {
  it("ranks by count, breaks ties by recency, and always includes the last pick", () => {
    let usage: EmojiUsage = [];
    for (const emoji of emojis(26)) usage = recordEmoji(recordEmoji(usage, emoji), emoji);
    usage = recordEmoji(usage, "latest");
    const frequent = frequentEmojis(usage);
    expect(frequent).toHaveLength(24);
    expect(frequent[0]).toBe(emojis(26)[25]);
    expect(frequent.at(-1)).toBe("latest");
    expect(frequentEmojis([])).toEqual([]);
  });
});

describe("readEmojiUsage", () => {
  it("keeps only well-formed, unique entries", () => {
    localStorage.setItem(
      key,
      JSON.stringify([
        { emoji: "a", count: 3 },
        { emoji: "a", count: 9 },
        { emoji: "", count: 1 },
        { emoji: "b", count: 0 },
        { emoji: "c", count: 1.5 },
        { emoji: "x".repeat(33), count: 1 },
        "d",
        null,
        { emoji: "e", count: 1 },
      ]),
    );
    expect(readEmojiUsage(key)).toEqual([
      { emoji: "a", count: 3 },
      { emoji: "e", count: 1 },
    ]);
    localStorage.setItem(key, "{broken");
    expect(readEmojiUsage(key)).toEqual([]);
    localStorage.setItem(key, JSON.stringify({ emoji: "a" }));
    expect(readEmojiUsage(key)).toEqual([]);
  });
});

describe("rankEmojiItems", () => {
  it("keeps the picker's order for the rest and records the pick before inserting it", () => {
    localStorage.setItem(key, JSON.stringify([{ emoji: "c", count: 1 }]));
    const inserted = vi.fn(() => expect(readEmojiUsage(key)[0]).toEqual({ emoji: "b", count: 1 }));
    const items = rankEmojiItems(
      ["a", "b", "c"].map((id) => ({ id, onItemClick: id === "b" ? inserted : vi.fn() })),
      key,
    );
    expect(items.map((item) => item.id)).toEqual(["c", "a", "b"]);
    items[2]!.onItemClick();
    expect(inserted).toHaveBeenCalledOnce();
  });
});
