import { describe, expect, it } from "vitest";
import { triageBlocks, type TriageResponse } from "./slack-triage-blocks";

const response = (overrides: Partial<TriageResponse> = {}): TriageResponse => ({
  postId: "triage:row",
  revision: 3,
  formTitle: "Report a problem",
  url: "https://notes.example.test/?page=table",
  receivedAt: 1_700_000_000_000,
  claimedBy: null,
  status: null,
  answers: [],
  ...overrides,
});
const types = (input: TriageResponse) => triageBlocks(input).blocks.map((block) => block.type);
const actions = (input: TriageResponse) =>
  (triageBlocks(input).blocks.at(-1) as { elements: Array<Record<string, unknown>> }).elements;

describe("triageBlocks", () => {
  it("shows only what the owner turned on", () => {
    expect(types(response())).toEqual(["section", "context"]);
    expect(JSON.stringify(triageBlocks(response()))).not.toMatch(/claimed|status/i);
    expect(types(response({ claimedBy: ["Ada"], answers: [{ label: "Topic", value: "" }] }))).toEqual([
      "section",
      "rich_text",
      "context",
    ]);
  });

  it("keeps menus and answers within Slack's limits", () => {
    const options = Array.from({ length: 120 }, (_, index) => ({ id: `o${index}`, label: "x".repeat(90) }));
    const [menu] = actions(response({ status: { current: "o1", options } })) as Array<{
      options: Array<{ text: { text: string } }>;
      initial_option: unknown;
    }>;
    expect(menu!.options).toHaveLength(100);
    expect(menu!.options[0]!.text.text).toHaveLength(75);
    expect(menu!.initial_option).toEqual(menu!.options[1]);
    expect(actions(response({ status: { current: "o110", options } }))[0]).not.toHaveProperty("initial_option");
    const long = JSON.stringify(triageBlocks(response({ answers: [{ label: "Topic", value: "y".repeat(10_000) }] })));
    expect(long.length).toBeLessThan(1_500);
  });

  it("offers Claim until somebody has claimed it", () => {
    expect(actions(response({ claimedBy: [] }))).toMatchObject([{ action_id: "noteflare_triage_claim" }]);
    expect(types(response({ claimedBy: ["Ada", "Grace"] }))).toEqual(["section", "context"]);
    expect(JSON.stringify(triageBlocks(response({ claimedBy: ["Ada", "Grace"] })))).toContain("Claimed by Ada, Grace");
  });
});
