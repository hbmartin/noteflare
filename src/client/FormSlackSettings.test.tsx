// @vitest-environment jsdom

import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CollaborativeColumn } from "../shared/table-protocol";
import { api } from "./api";
import { FormsControl } from "./FormsControl";

vi.mock("./api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./api")>()),
  api: vi.fn(),
}));

const column = (id: string, name: string, type: CollaborativeColumn["type"], options: string[] = []) =>
  ({
    id,
    name,
    type,
    position: 0,
    revision: 1,
    options: options.map((label, position) => ({ id: label, label, position })),
  }) as CollaborativeColumn;
const columns = [
  column("topic", "Topic", "text"),
  column("email", "Email", "text"),
  column("person", "Handler", "person"),
  column("stage", "Stage", "status", ["Open", "Done"]),
  column("empty", "Unused", "select"),
];
const field = (columnId: string, label: string) => ({
  columnId,
  label,
  description: "",
  required: false,
  type: "text",
  generation: 1,
  options: [],
});
const form = {
  id: "form",
  version: 1,
  title: "Requests",
  description: "",
  success_message: "Thanks",
  fields: [field("topic", "What is wrong?"), field("email", "Your email")],
  active: 1,
  expires_at: null,
  slack: null as unknown,
  slackProblem: null as string | null,
};
const channels = [{ id: "C1", name: "support" }];
const respond = (overrides: Partial<typeof form> = {}, slackChannels: typeof channels | null = channels) =>
  vi
    .mocked(api)
    .mockImplementation(async (_url, init) =>
      init?.method === "PUT"
        ? { id: "form", version: 2, url: "https://notes.example.test/forms/key" }
        : { forms: [{ ...form, ...overrides }], slackChannels },
    );
async function open() {
  const view = render(<FormsControl pageId="table" title="Requests" columns={columns} />);
  await userEvent.click(screen.getByRole("button", { name: "Forms" }));
  await screen.findByLabelText("Title");
  return view;
}
const saved = () =>
  JSON.parse(String(vi.mocked(api).mock.calls.find(([, init]) => init?.method === "PUT")![1]!.body)) as {
    slack: unknown;
  };

beforeEach(() => respond());
afterEach(() => {
  cleanup();
  vi.mocked(api).mockReset();
});

describe("Slack settings of a form", () => {
  it("hides every answer until the owner selects it", async () => {
    await open();
    await userEvent.selectOptions(screen.getByLabelText("Post new responses to"), "C1");
    for (const box of screen.getAllByRole("checkbox", { name: /in Slack/ }))
      expect((box as HTMLInputElement).checked).toBe(false);
    await userEvent.click(screen.getByLabelText("Show “What is wrong?” in Slack"));
    await userEvent.selectOptions(screen.getByLabelText("Claim button sets"), "person");
    await userEvent.selectOptions(screen.getByLabelText("Status menu sets"), "stage");
    await userEvent.click(screen.getByRole("button", { name: "Save form" }));
    expect(saved().slack).toEqual({
      channelId: "C1",
      personColumnId: "person",
      statusColumnId: "stage",
      visibleColumnIds: ["topic"],
    });
  });

  it("offers only properties that can hold a claim or a status", async () => {
    await open();
    await userEvent.selectOptions(screen.getByLabelText("Post new responses to"), "C1");
    const names = (label: string) =>
      within(screen.getByLabelText(label))
        .getAllByRole("option")
        .map((option) => option.textContent);
    expect(names("Claim button sets")).toEqual(["No Claim button", "Handler"]);
    expect(names("Status menu sets")).toEqual(["No status menu", "Stage"]);
  });

  it("stops showing an answer whose field is removed, and drops deleted properties", async () => {
    respond({
      slack: {
        channelId: "C1",
        personColumnId: "deleted",
        statusColumnId: "stage",
        visibleColumnIds: ["topic", "removed-elsewhere"],
      },
    });
    await open();
    await userEvent.click(screen.getAllByRole("button", { name: "Remove field" })[0]!);
    await userEvent.click(screen.getByRole("button", { name: "Save form" }));
    expect(saved().slack).toEqual({
      channelId: "C1",
      personColumnId: null,
      statusColumnId: "stage",
      visibleColumnIds: [],
    });
  });

  it("can still be saved when a property is deleted while the form is open", async () => {
    respond({
      slack: { channelId: "C1", personColumnId: "person", statusColumnId: "stage", visibleColumnIds: ["topic"] },
    });
    const { rerender } = await open();
    rerender(<FormsControl pageId="table" title="Requests" columns={columns.filter(({ id }) => id !== "person")} />);
    await userEvent.click(screen.getByRole("button", { name: "Save form" }));
    expect(saved().slack).toMatchObject({ personColumnId: null, statusColumnId: "stage" });
  });

  it("says why responses are missing from Slack and keeps an unmapped channel until it is changed", async () => {
    respond({
      slack: { channelId: "COLD", personColumnId: null, statusColumnId: null, visibleColumnIds: [] },
      slackProblem: "The last response was not posted.",
    });
    await open();
    expect(screen.getByText("The last response was not posted.")).toBeTruthy();
    expect(screen.getByRole("option", { name: "A channel that is no longer mapped" })).toBeTruthy();
    await userEvent.selectOptions(screen.getByLabelText("Post new responses to"), "");
    await userEvent.click(screen.getByRole("button", { name: "Save form" }));
    expect(saved().slack).toBeNull();
  });

  it("says that the channel sees a question that is also the status", async () => {
    respond({
      fields: [field("stage", "How bad is it?"), field("topic", "What is wrong?")],
      slack: { channelId: "C1", personColumnId: null, statusColumnId: "stage", visibleColumnIds: [] },
    });
    await open();
    const box = () => screen.getByLabelText<HTMLInputElement>("Show “How bad is it?” in Slack");
    expect([box().checked, box().disabled]).toEqual([true, true]);
    await userEvent.selectOptions(screen.getByLabelText("Status menu sets"), "");
    expect([box().checked, box().disabled]).toEqual([false, false]);
  });

  it("can stop posting while Slack is disconnected", async () => {
    respond({ slack: { channelId: "C1", personColumnId: null, statusColumnId: null, visibleColumnIds: [] } }, null);
    await open();
    await userEvent.selectOptions(screen.getByLabelText("Post new responses to"), "");
    await userEvent.click(screen.getByRole("button", { name: "Save form" }));
    expect(saved().slack).toBeNull();
  });

  it("explains a missing channel, and shows nothing without Slack", async () => {
    respond({}, []);
    await open();
    expect(screen.getByText(/first map a channel/)).toBeTruthy();
    cleanup();
    respond({}, null);
    await open();
    expect(screen.queryByText(/Slack/)).toBeNull();
  });
});
