import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const COLORS = ["gray", "brown", "red", "orange", "yellow", "green", "blue", "purple", "pink"] as const;
const AA_NORMAL_TEXT = 4.5;

const editorColors = readFileSync(new URL("./editor-colors.css", import.meta.url), "utf8");
const appStyles = readFileSync(new URL("./styles.css", import.meta.url), "utf8");

function declarations(css: string, selector: string) {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`Missing ${selector} block`);
  const body = css.slice(start + selector.length + 2, css.indexOf("}", start));
  return new Map(
    [...body.matchAll(/(--[\w-]+):\s*(#[0-9a-f]{6})\s*;/gi)].map((match) => [match[1]!, match[2]!.toLowerCase()]),
  );
}

function luminance(hex: string) {
  const [red, green, blue] = [1, 3, 5].map((index) => {
    const channel = Number.parseInt(hex.slice(index, index + 2), 16) / 255;
    return channel <= 0.039_28 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red! + 0.7152 * green! + 0.0722 * blue!;
}

function contrast(first: string, second: string) {
  const [lighter, darker] = [luminance(first), luminance(second)].sort((a, b) => b - a);
  return (lighter! + 0.05) / (darker! + 0.05);
}

const themes = [
  { name: "light", selector: ":root" },
  { name: "dark", selector: ':root[data-mantine-color-scheme="dark"]' },
].map(({ name, selector }) => {
  const palette = declarations(editorColors, selector);
  const app = declarations(appStyles, selector);
  const required = (map: Map<string, string>, key: string) => {
    const value = map.get(key);
    if (!value) throw new Error(`${name} theme is missing ${key}`);
    return value;
  };
  return {
    name,
    ink: required(app, "--ink"),
    surfaces: ["--paper", "--canvas", "--surface"].map((key) => required(app, key)),
    colors: COLORS.map((color) => ({
      color,
      text: required(palette, `--notes-color-${color}-text`),
      background: required(palette, `--notes-color-${color}-background`),
    })),
  };
});

describe("editor colors", () => {
  it("overrides every BlockNote text and highlight color in both themes", () => {
    for (const color of COLORS) {
      for (const kind of ["textColor", "backgroundColor"]) {
        expect(editorColors).toContain(`:root [data-style-type="${kind}"][data-value="${color}"]`);
      }
      expect(editorColors).toContain(`:root [data-text-color="${color}"]`);
      expect(editorColors).toContain(`:root [data-background-color="${color}"]`);
      expect(editorColors).toContain(`:root .bn-block:has(> .bn-block-content[data-text-color="${color}"])`);
      expect(editorColors).toContain(`:root .bn-block:has(> .bn-block-content[data-background-color="${color}"])`);
    }
  });

  it.each(themes)("keeps colored text readable on every $name surface", ({ colors, surfaces }) => {
    const failures = colors.flatMap(({ color, text }) =>
      surfaces
        .filter((surface) => contrast(text, surface) < AA_NORMAL_TEXT)
        .map((surface) => `${color} on ${surface}: ${contrast(text, surface).toFixed(2)}`),
    );
    expect(failures).toEqual([]);
  });

  it.each(themes)("keeps body text readable on every $name highlight", ({ colors, ink }) => {
    const failures = colors
      .filter(({ background }) => contrast(ink, background) < AA_NORMAL_TEXT)
      .map(({ color, background }) => `${color}: ${contrast(ink, background).toFixed(2)}`);
    expect(failures).toEqual([]);
  });

  it.each(themes)("keeps every $name text color readable on every highlight", ({ colors }) => {
    const failures = colors.flatMap(({ color, text }) =>
      colors
        .filter(({ background }) => contrast(text, background) < AA_NORMAL_TEXT)
        .map(
          ({ color: highlight, background }) => `${color} on ${highlight}: ${contrast(text, background).toFixed(2)}`,
        ),
    );
    expect(failures).toEqual([]);
  });
});
