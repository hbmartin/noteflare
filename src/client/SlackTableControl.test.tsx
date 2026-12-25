// @vitest-environment jsdom

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TableView } from "../shared/table-protocol";
import type { SlackTables } from "../shared/types";
import { api } from "./api";
import { SlackTableControl } from "./SlackTableControl";

vi.mock("./api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./api")>()),
  api: vi.fn(),
}));

const view = (overrides: Partial<TableView> = {}) =>
  ({ id: "view", name: "Open work", kind: "grid", ownerId: null, visibleColumnIds: [], ...overrides }) as TableView;
const ready = (overrides: Partial<SlackTables> = {}): SlackTables => ({
  status: "ready",
  channels: [
    { id: "C1", name: "launch" },
    { id: "C2", name: "support" },
  ],
  posts: [],
  ...overrides,
});
const live = {
  id: "post",
  viewId: "view",
  channelName: "#support",
  state: "live",
  problem: null,
  canStop: true,
} as const;
async function open(current: TableView | null = view(), canPost = true) {
  render(<SlackTableControl pageId="table" canPost={canPost} view={current} views={[view()]} />);
  await userEvent.click(screen.getByRole("button", { name: canPost ? "Post to Slack" : "Slack posts" }));
}
const posts = () => vi.mocked(api).mock.calls.filter(([, init]) => init?.method === "POST");

afterEach(() => {
  cleanup();
  vi.mocked(api).mockReset();
  vi.useRealTimers();
});

describe("SlackTableControl", () => {
  it("posts the open view to the chosen channel, then stops sharing it", async () => {
    vi.mocked(api).mockResolvedValue(ready());
    await open();
    await userEvent.selectOptions(await screen.findByLabelText("Channel"), "C2");
    vi.mocked(api).mockResolvedValue(ready({ posts: [live] }));
    await userEvent.click(screen.getByRole("button", { name: "Post “Open work”" }));
    expect(await screen.findByText("Open work in #support: Live")).toBeTruthy();
    expect(JSON.parse(String(posts()[0]![1]!.body))).toMatchObject({ viewId: "view", channelId: "C2" });
    vi.mocked(api).mockResolvedValue(ready());
    await userEvent.click(screen.getByRole("button", { name: "Stop sharing Open work in #support" }));
    await waitFor(() => expect(screen.queryByText(/in #support/)).toBeNull());
    expect(vi.mocked(api)).toHaveBeenLastCalledWith("/api/pages/table/slack-tables/post", { method: "DELETE" });
  });

  it("lets someone who can only read the table stop what they posted", async () => {
    vi.mocked(api).mockResolvedValue(ready({ channels: [], posts: [live] }));
    await open(view(), false);
    const stop = await screen.findByRole("button", { name: "Stop sharing Open work in #support" });
    expect(screen.queryByText(/No channel is available/)).toBeNull();
    vi.mocked(api).mockResolvedValue(ready({ channels: [] }));
    await userEvent.click(stop);
    expect(await screen.findByText("This table is not posted in Slack.")).toBeTruthy();
    expect(vi.mocked(api)).toHaveBeenLastCalledWith("/api/pages/table/slack-tables/post", { method: "DELETE" });
  });

  it("repeats an unanswered request with the same ID", async () => {
    vi.mocked(api).mockResolvedValueOnce(ready());
    await open();
    vi.mocked(api).mockRejectedValueOnce(new Error("offline"));
    const button = await screen.findByRole("button", { name: "Post “Open work”" });
    await userEvent.click(button);
    expect((await screen.findByRole("alert")).textContent).toContain("could not be posted");
    vi.mocked(api).mockResolvedValueOnce(ready({ posts: [live] }));
    await userEvent.click(button);
    await screen.findByText(/#support: Live/);
    const ids = posts().map(([, init]) => (JSON.parse(String(init!.body)) as { id: string }).id);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(ids[1]);
  });

  it("checks again until Slack has the post, and explains a failure", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.mocked(api).mockResolvedValue(ready({ posts: [{ ...live, state: "posting" }] }));
    await open();
    await screen.findByText(/Posting…/);
    vi.mocked(api).mockRejectedValueOnce(new Error("offline"));
    await vi.advanceTimersByTimeAsync(3000);
    expect((await screen.findByRole("alert")).textContent).toContain("could not be loaded");
    vi.mocked(api).mockResolvedValue(
      ready({ posts: [{ ...live, state: "failed", problem: "Invite the app first." }] }),
    );
    await vi.advanceTimersByTimeAsync(3000);
    expect(await screen.findByText("Invite the app first.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Dismiss Open work in #support" })).toBeTruthy();
    const loaded = vi.mocked(api).mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(vi.mocked(api).mock.calls).toHaveLength(loaded);
  });

  it.each([
    ["a personal view", view({ ownerId: "me" }), ready(), /This view is personal/],
    ["no saved view", null, ready(), /Choose a saved view above/],
    ["a broken view", view({ invalid: true }), ready(), /Repair this view/],
    ["no mapped channel", view(), ready({ channels: [] }), /map one to this table's space/],
    ["no personal connection", view(), ready({ status: "disconnected" }), /Connect your Slack account/],
    ["no workspace connection", view(), ready({ status: "unavailable" }), /not connected to this workspace/],
  ])("says what is missing for %s", async (_, current, tables, message) => {
    vi.mocked(api).mockResolvedValue(tables);
    await open(current);
    expect(await screen.findByText(message)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Post “/ })).toBeNull();
  });
});
