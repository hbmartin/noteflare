import { describe, expect, it } from "vitest";
import type { CommentBody } from "../shared/types";
import { richTextComment, richTextMentions, slackRichText } from "./slack-rich-text";

const members = new Map([["UVIEWER", { id: "viewer", name: "Viewer" }]]);
const slackIds = new Map([["viewer", "UVIEWER"]]);
type Block = { type: string; props: object; content: unknown[]; children: unknown[] };
const shown = (body: Block[]) => slackRichText(body as unknown as CommentBody, slackIds);
const text = (value: string, styles: Record<string, boolean> = {}) => ({ type: "text", text: value, styles });
const block = (type: string, content: unknown[], props = {}): Block => ({ type, props, content, children: [] });
const rich = (...elements: unknown[]) => ({ type: "rich_text", elements });
const section = (...elements: unknown[]) => ({ type: "rich_text_section", elements });
const comment = (value: unknown) => richTextComment(value, members, "T123");

describe("Slack rich text", () => {
  it("returns a comment unchanged after a trip through Slack", () => {
    const body = [
      block("paragraph", [
        text("Hello "),
        { type: "mention", props: { entityType: "user", entityId: "viewer", label: "Viewer" } },
        text(", see "),
        { type: "link", href: "https://example.test/a", content: [text("the notes", { bold: true })] },
        text(" *literally*", { italic: true, code: true }),
      ]),
      block("quote", [text("Quoted")]),
      block("codeBlock", [text("const a = 1;\nconst b = 2;")], { language: "text" }),
      block("codeBlock", [text("npm test")], { language: "text" }),
      block("paragraph", [text("Done", { strike: true, underline: true })]),
    ];
    const { blocks, complete } = shown(body);
    expect(complete).toBe(true);
    expect(comment(blocks)).toEqual(body);
  });

  it("joins neighbouring paragraphs and splits them again", () => {
    const body = [block("paragraph", [text("One")]), block("paragraph", []), block("paragraph", [text("Two")])];
    const { blocks, complete } = shown(body);
    expect(blocks.elements).toHaveLength(1);
    expect(complete).toBe(true);
    expect(comment(blocks)).toEqual(body);
  });

  it("offers to edit a comment whose block settings are the usual ones", () => {
    const usual = { textColor: "default", backgroundColor: "default", textAlignment: "left" };
    expect(shown([block("paragraph", [text("Plain")], usual)]).complete).toBe(true);
  });

  it.each([
    ["code in a named language", [block("codeBlock", [text("let a;")], { language: "javascript" })], "let a;"],
    ["a centred paragraph", [block("paragraph", [text("Middle")], { textAlignment: "center" })], "Middle"],
    ["a mention of someone Slack does not know", [block("paragraph", [mention("stranger")])], "@Person"],
    ["a block Slack does not have", [block("heading", [text("Plan")])], "Plan"],
    [
      "a nested block",
      [{ ...block("paragraph", [text("Parent")]), children: [block("paragraph", [text("Child")])] }],
      "Child",
    ],
    ["a text colour", [block("paragraph", [{ type: "text", text: "Red", styles: { textColor: "red" } }])], "Red"],
    [
      "a link that is not a web address",
      [block("paragraph", [{ type: "link", href: "javascript:alert(1)", content: [text("Run")] }])],
      "Run",
    ],
    ["a very long comment", [block("paragraph", [text("a".repeat(9_000))])], "…"],
  ])("shows %s but does not offer to edit it", (_, body, words) => {
    const { blocks, complete } = shown(body);
    expect(complete).toBe(false);
    expect(JSON.stringify(blocks)).toContain(words);
    expect(JSON.stringify(blocks)).not.toContain("javascript:");
  });

  it("keeps which channel was meant", () => {
    const body = comment(
      rich(
        section(
          { type: "channel", channel_id: "CRELEASES" },
          { type: "text", text: " and " },
          { type: "channel", channel_id: "GSUPPORT" },
          { type: "channel", channel_id: "not a channel" },
        ),
      ),
    );
    const link = (id: string) => ({
      type: "link",
      href: `https://slack.com/app_redirect?channel=${id}&team=T123`,
      content: [text("#channel")],
    });
    expect(body).toEqual([block("paragraph", [link("CRELEASES"), text(" and "), link("GSUPPORT"), text("#channel")])]);
    const { blocks, complete } = shown(body as Block[]);
    expect(complete).toBe(true);
    expect(comment(blocks)).toEqual(body);
  });

  it("never sends an empty block, which Slack rejects", () => {
    expect(shown([])).toMatchObject({
      complete: false,
      blocks: { elements: [{ elements: [{ type: "text", text: " " }] }] },
    });
  });

  it("keeps lists, emoji and unknown people readable", () => {
    const body = comment(
      rich(
        section(
          { type: "text", text: "Ask " },
          { type: "user", user_id: "UOTHER" },
          { type: "emoji", name: "tada", unicode: "1f389" },
        ),
        {
          type: "rich_text_list",
          style: "ordered",
          indent: 1,
          elements: [section({ type: "text", text: "First" }), section({ type: "text", text: "Second" })],
        },
        { type: "rich_text_list", style: "bullet", elements: [section({ type: "emoji", name: "custom" })] },
        section({ type: "broadcast", range: "here" }, { type: "link", url: "javascript:alert(1)", text: "Run" }),
      ),
    ) as Array<{ content: Array<{ type: string; text: string }> }>;
    expect(body.map(({ content }) => content.map((node) => node.text).join(""))).toEqual([
      "Ask @Slack member🎉",
      "  1. First",
      "  2. Second",
      "• :custom:",
      "@hereRun",
    ]);
    expect(body.flatMap(({ content }) => content).every(({ type }) => type === "text")).toBe(true);
  });

  it("reads nothing from malformed input", () => {
    expect(comment(null)).toEqual([]);
    expect(comment(rich(section({ type: "text" }), { type: "rich_text_section", elements: "no" }))).toEqual([]);
    expect(comment(rich(section({ type: "emoji", unicode: "ffffff", name: "odd" })))).toMatchObject([
      { content: [{ text: ":odd:" }] },
    ]);
  });

  it("finds each mentioned person once, also inside a list", () => {
    const user = { type: "user", user_id: "UVIEWER" };
    expect(
      richTextMentions(
        rich(section(user), { type: "rich_text_list", elements: [section(user, { type: "user", user_id: "bad id" })] }),
      ),
    ).toEqual(["UVIEWER"]);
  });
});

function mention(entityId: string) {
  return { type: "mention", props: { entityType: "user", entityId, label: "Person" } };
}
