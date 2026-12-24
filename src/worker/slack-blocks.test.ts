import { describe, expect, it } from "vitest";
import {
  pageCardBlocks,
  sharedByBlocks,
  sharedPageBlocks,
  shareModal,
  slackLabel,
  type SlackPageCard,
} from "./slack-blocks";

describe("Slack labels", () => {
  it("keeps labels at the 75-code-point limit unchanged", () => {
    const label = "a".repeat(75);
    expect(slackLabel(label)).toBe(label);
  });

  it("truncates Unicode labels to 74 code points plus an ellipsis", () => {
    const label = "😀".repeat(76);
    const truncated = slackLabel(label);
    expect(Array.from(truncated)).toHaveLength(75);
    expect(truncated).toBe(`${"😀".repeat(74)}…`);
    expect(truncated.endsWith("\ud83d")).toBe(false);
  });
});

describe("page cards", () => {
  const card: SlackPageCard = {
    title: "Plan <!channel>",
    kind: "document",
    excerpt: "Read *this* & that",
    spaceName: "General",
    editorName: "Ada",
    updatedAt: 1_700_000_000_000,
    task: null,
  };

  it("links the title and neutralizes Slack markup from page content", () => {
    const text = JSON.stringify(pageCardBlocks(card, { url: "https://notes.example.com/?page=a&b=1" }));
    expect(text).toContain("<https://notes.example.com/?page=a&amp;b=1|");
    expect(text).not.toContain("<!channel>");
    expect(text).toContain("General");
    expect(text).toContain("Edited by Ada");
  });

  it("keeps public sharing in a secondary menu, and only when it is offered", () => {
    const plain = JSON.stringify(pageCardBlocks(card, { url: "https://notes.example.com/" }));
    expect(plain).not.toContain("overflow");
    const menu = JSON.stringify(
      pageCardBlocks(card, {
        url: "https://notes.example.com/",
        publicShare: { referenceId: "reference", active: false },
      }),
    );
    expect(menu).toContain('"type":"overflow"');
    expect(menu).toContain("share_create:reference");
    expect(menu).not.toContain('"type":"button"');
  });

  it("withholds the page's content once its public link is revoked", () => {
    const options = { url: "https://notes.example.com/share/a", pageUrl: "https://notes.example.com/?page=a" };
    const text = JSON.stringify(sharedPageBlocks(card, { ...options, referenceId: "reference", share: "revoked" }));
    expect(text).toContain("Public access was revoked.");
    expect(text).toContain("share_create:reference");
    expect(text).not.toMatch(/General|Ada|share\/a/);
    expect(text).not.toContain(card.excerpt.slice(0, 10));
  });

  it("keeps a note within Slack's limit after escaping", () => {
    const text = (note: string) => sharedByBlocks({ slackUserId: "UONE", note })[0]?.text?.text ?? "";
    expect(text("&".repeat(1000)).length).toBeLessThanOrEqual(3000);
    expect(text("&".repeat(1000))).toMatch(/^(&amp;)+$/);
    expect(text("*Read* <!here>")).toBe("*Read* &lt;!here&gt;");
  });

  it("names the page in the share form", () => {
    const view = shareModal({ id: "post:page", title: "Plan <!channel>", noteMax: 1000 });
    expect(view).toMatchObject({ callback_id: "noteflare_share_post", private_metadata: "post:page" });
    expect(JSON.stringify(view)).toContain("exclude_external_shared_channels");
  });
});
