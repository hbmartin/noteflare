import { describe, expect, it } from "vitest";
import { pageListHeading, pageListNodeHeading, parsePageListConfig } from "./page-lists";

const TAG = "0b8f5f4e-55d2-4d8a-9c3c-1f2e3d4c5b6a";

describe("parsePageListConfig", () => {
  it("fills defaults and reads JSON tag lists", () => {
    expect(parsePageListConfig({})).toEqual({
      mode: "recent",
      tagIds: [],
      excludeTagIds: [],
      match: "any",
      scope: "space",
      sort: "updated",
      limit: 10,
      heading: "",
      showSpace: false,
    });
    expect(
      parsePageListConfig({ mode: "tags", tagIds: JSON.stringify([TAG.toUpperCase(), TAG]), excludeTagIds: [] }),
    ).toMatchObject({ mode: "tags", tagIds: [TAG], excludeTagIds: [] });
  });

  it("rejects anything it can't read instead of dropping the condition", () => {
    for (const props of [
      null,
      [],
      "recent",
      { mode: "all" },
      { match: "some" },
      { scope: "global" },
      { sort: "created" },
      { tagIds: "{" },
      { tagIds: JSON.stringify(["tag"]) },
      { tagIds: JSON.stringify(Array.from({ length: 21 }, (_, index) => TAG.replace(/a$/, index.toString(16)))) },
      { excludeTagIds: 5 },
      { limit: 0 },
      { limit: 51 },
      { limit: "10" },
      { heading: 7 },
      { heading: "x".repeat(121) },
      { showSpace: "true" },
    ])
      expect(parsePageListConfig(props)).toBeNull();
  });
});

describe("pageListHeading", () => {
  it("uses the stored heading or a default for the mode", () => {
    expect(pageListHeading(null)).toBe("Recently updated");
    expect(pageListHeading({ mode: "tags", heading: "  " })).toBe("Pages by tag");
    expect(pageListHeading({ mode: "recent", heading: " Team updates " })).toBe("Team updates");
    expect(pageListNodeHeading({ type: "pageList", attrs: { mode: "tags", heading: "Specs" } })).toBe("Specs");
    expect(pageListNodeHeading({ type: "pageList", attrs: { mode: "nope" } })).toBe("Recently updated");
  });
});
