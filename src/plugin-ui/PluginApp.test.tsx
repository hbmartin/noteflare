// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { App } from "@modelcontextprotocol/ext-apps";
import type { PluginDocument, PluginSpaces } from "../shared/plugin-contracts";
import { PluginToolError, type CreateInput, type PluginApi, type SaveInput } from "./api";
import { PluginApp } from "./PluginApp";
import { MarkdownPreview } from "./MarkdownPreview";
import { SourcePreview } from "./SourcePreview";
import { pluginModelContext } from "./model-context";

async function checkPrevious() {
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Check previous save" })));
}

const document: PluginDocument = {
  id: "doc",
  title: "Project notes",
  url: "https://notes.example/?page=doc",
  spaceId: "space",
  parentId: null,
  markdown: "Original text",
  revision: 4,
  contentEpoch: 2,
  truncated: false,
  unknownBlockIds: [],
  canEdit: true,
};
function fixture(overrides: Partial<PluginDocument> = {}, permissions = true) {
  const page = { ...document, ...overrides };
  let stored = page;
  const spaces: PluginSpaces = {
    workspace: { id: "wiki", name: "Test wiki" },
    scopes: ["pages:read", "pages:write"],
    spaces: [{ id: "space", name: "Private test", canEdit: permissions }],
  };
  const api = {
    spaces: vi.fn().mockResolvedValue(spaces),
    pages: vi.fn().mockResolvedValue({ pages: [{ ...page, kind: "document" }], nextCursor: null }),
    search: vi
      .fn()
      .mockResolvedValue({ pages: [{ ...page, kind: "document", snippet: "Original" }], nextCursor: null }),
    document: vi.fn().mockImplementation(async (_id: string) => stored),
    resolve: vi.fn(),
    table: vi.fn(),
    tableColumns: vi.fn(),
    diagram: vi.fn(),
    prepareSidebarSave: vi.fn(),
    prepareLiveEditor: vi.fn(),
    sidebarSaveStatus: vi.fn(),
    create: vi.fn().mockImplementation(async (input: CreateInput) => {
      stored = { ...page, title: input.title, markdown: input.markdown, revision: 1, contentEpoch: 1 };
      return { id: page.id, title: input.title, url: page.url, revision: 1, operationId: input.operation_id };
    }),
    save: vi.fn().mockImplementation(async (input: SaveInput) => {
      stored = {
        ...stored,
        revision: input.expected_revision + 1,
        contentEpoch: input.expected_content_epoch,
        markdown: input.command.replace_content.new_str,
      };
      return {
        id: input.page_id,
        title: stored.title,
        url: stored.url,
        revision: stored.revision,
        operationId: input.operation_id,
      };
    }),
    context: vi.fn().mockResolvedValue(undefined),
    canAttach: vi.fn().mockReturnValue(false),
    attach: vi.fn().mockResolvedValue({ retained: 1, updated: 0 }),
    link: vi.fn().mockResolvedValue(undefined),
  } satisfies PluginApi;
  return { api, page };
}
async function edit(api: PluginApi) {
  render(<PluginApp api={api} initialPageId="doc" />);
  fireEvent.click(await screen.findByRole("button", { name: "Edit Markdown" }));
  fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "My unsaved draft" } });
}
async function beginCreate() {
  const button = screen.getByRole("button", { name: "New document" });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
}
async function createDraft(title: string) {
  await beginCreate();
  fireEvent.change(screen.getByLabelText("Title"), { target: { value: title } });
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

type StatusCheck = ReturnType<typeof deferred<Awaited<ReturnType<PluginApi["sidebarSaveStatus"]>>>>;

async function sidebarFixture() {
  const { api, page } = fixture();
  api.spaces.mockResolvedValue({ ...(await api.spaces()), scopes: ["pages:read", "pages:write:sidebar"] });
  const approval = {
    approvalId: "5c654a17-8513-4aa9-bdd9-665b2662ca47",
    reviewUrl: "https://notes.example/oauth/sidebar-saves/5c654a17-8513-4aa9-bdd9-665b2662ca47",
    expiresAt: Date.now() + 600_000,
  };
  api.prepareSidebarSave.mockResolvedValue(approval);
  api.sidebarSaveStatus.mockResolvedValue({ state: "pending" });
  return { api, page, approval };
}

describe("NoteFlare embedded editor", () => {
  it("waits for a NoteFlare approval and preserves edits made while the save was pending", async () => {
    const { api, page } = fixture();
    const spaces = await api.spaces();
    api.spaces.mockResolvedValue({ ...spaces, scopes: ["pages:read", "pages:write:sidebar"] });
    const approval = {
      approvalId: "5c654a17-8513-4aa9-bdd9-665b2662ca47",
      reviewUrl: "https://notes.example/oauth/sidebar-saves/5c654a17-8513-4aa9-bdd9-665b2662ca47",
      expiresAt: Date.now() + 600_000,
    };
    api.prepareSidebarSave.mockResolvedValue(approval);
    api.sidebarSaveStatus.mockResolvedValueOnce({ state: "pending" });
    await edit(api);
    fireEvent.click(screen.getByRole("button", { name: /^Save$/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Review in NoteFlare" }));
    expect(api.link).toHaveBeenCalledWith(approval.reviewUrl);
    expect(api.save).not.toHaveBeenCalled();
    const mutation = api.prepareSidebarSave.mock.calls[0]![0];
    expect(mutation).toMatchObject({
      kind: "update",
      input: { command: { replace_content: { new_str: "My unsaved draft" } } },
    });
    fireEvent.click(screen.getByRole("button", { name: "Check save status" }));
    expect(await screen.findByText("Waiting for your approval in NoteFlare.")).toBeVisible();
    fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Newer text" } });
    api.document.mockResolvedValue({ ...page, revision: 5, markdown: "My unsaved draft" });
    api.sidebarSaveStatus.mockResolvedValueOnce({
      state: "saved",
      receipt: { id: page.id, url: page.url, title: page.title, revision: 5, operationId: mutation.input.operation_id },
    });
    fireEvent.click(screen.getByRole("button", { name: "Check save status" }));
    expect(await screen.findByText("Previous save confirmed. Your newer changes are still unsaved.")).toBeVisible();
    expect(screen.getByLabelText("Markdown draft")).toHaveValue("Newer text");
    expect(api.prepareSidebarSave).toHaveBeenCalledTimes(1);
    expect(api.save).not.toHaveBeenCalled();
  });
  it("lets a refused approval request be saved again without submitted-save recovery", async () => {
    const { api } = fixture();
    const spaces = await api.spaces();
    api.spaces.mockResolvedValue({ ...spaces, scopes: ["pages:read", "pages:write:sidebar"] });
    api.prepareSidebarSave.mockRejectedValue(
      new PluginToolError("Review or decline a pending sidebar save first.", "too_many_pending_saves", true),
    );
    render(<PluginApp api={api} initialPageId="doc" />);
    await screen.findByRole("button", { name: "Edit Markdown" });
    await createDraft("Refused draft");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Review or decline a pending sidebar save first.")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Retry previous save" })).not.toBeInTheDocument();
    expect(screen.getByLabelText("Title")).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.prepareSidebarSave).toHaveBeenCalledTimes(2));
    const [first, second] = api.prepareSidebarSave.mock.calls;
    expect(first![0].input.operation_id).not.toBe(second![0].input.operation_id);
    await screen.findByText("Review or decline a pending sidebar save first.");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByText(/cannot undo a save that has already been submitted/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Discard and continue" }));
    await waitFor(() => expect(screen.queryByLabelText("Title")).not.toBeInTheDocument());
    expect(screen.queryByText(/The submitted creation may still complete/)).not.toBeInTheDocument();
    expect(api.sidebarSaveStatus).not.toHaveBeenCalled();
  });
  it.each(["update", "create"] as const)("follows a discarded %s approval until it settles", async (kind) => {
    const { api, page } = fixture();
    const spaces = await api.spaces();
    api.spaces.mockResolvedValue({ ...spaces, scopes: ["pages:read", "pages:write:sidebar"] });
    const approval = {
      approvalId: "5c654a17-8513-4aa9-bdd9-665b2662ca47",
      reviewUrl: "https://notes.example/oauth/sidebar-saves/5c654a17-8513-4aa9-bdd9-665b2662ca47",
      expiresAt: Date.now() + 600_000,
    };
    api.prepareSidebarSave.mockResolvedValue(approval);
    api.sidebarSaveStatus.mockResolvedValue({ state: "pending" });
    if (kind === "update") await edit(api);
    else {
      render(<PluginApp api={api} initialPageId="doc" />);
      await screen.findByRole("button", { name: "Edit Markdown" });
      await createDraft("Declined later");
    }
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Review in NoteFlare" });
    const operation = api.prepareSidebarSave.mock.calls[0]![0].input.operation_id;
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fireEvent.click(screen.getByRole("button", { name: "Discard and continue" }));
      await checkPrevious();
      expect(api.sidebarSaveStatus).toHaveBeenLastCalledWith(approval.approvalId);
      const refresh = /Refresh the document before editing/;
      const warning = /The submitted creation may still complete/;
      expect(screen.queryByText(refresh)).not.toBeInTheDocument();
      expect(screen.queryByText(warning) !== null).toBe(kind === "create");
      api.sidebarSaveStatus.mockResolvedValue(
        kind === "update"
          ? {
              state: "saved",
              receipt: { id: page.id, url: page.url, title: page.title, revision: 5, operationId: operation },
            }
          : { state: "declined" },
      );
      const checks = api.sidebarSaveStatus.mock.calls.length;
      await checkPrevious();
      expect(api.sidebarSaveStatus).toHaveBeenCalledTimes(checks + 1);
      expect(screen.queryByText(refresh) !== null).toBe(kind === "update");
      expect(screen.queryByText(warning)).not.toBeInTheDocument();
      await act(async () => vi.advanceTimersByTimeAsync(60_000));
      expect(api.sidebarSaveStatus).toHaveBeenCalledTimes(checks + 1);
    } finally {
      vi.useRealTimers();
    }
    expect(api.save).not.toHaveBeenCalled();
    expect(api.create).not.toHaveBeenCalled();
  });

  it.each(["Save", "Save and continue"])(
    "preserves a draft overtaken by a discarded approval before %s",
    async (button) => {
      const { api, page } = await sidebarFixture();
      await edit(api);
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await screen.findByRole("button", { name: "Review in NoteFlare" });
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      const first = api.prepareSidebarSave.mock.calls[0]![0].input;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        fireEvent.click(screen.getByRole("button", { name: "Discard and continue" }));
        fireEvent.click(screen.getByRole("button", { name: "Edit Markdown" }));
        fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "A newer draft" } });
        if (button === "Save and continue") fireEvent.click(screen.getByRole("button", { name: "Space roots" }));
        api.document.mockResolvedValue({ ...page, revision: 5, markdown: "Previously approved content" });
        api.sidebarSaveStatus.mockResolvedValue({
          state: "saved",
          receipt: { id: page.id, url: page.url, title: page.title, revision: 5, operationId: first.operation_id },
        });
        await checkPrevious();
        expect(screen.getByRole("button", { name: button })).toBeDisabled();
        expect(screen.queryByText(/Keep editing to review the current document/) !== null).toBe(
          button === "Save and continue",
        );
        if (button === "Save and continue") fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
      } finally {
        vi.useRealTimers();
      }
      expect(screen.getByLabelText("Markdown draft")).toHaveValue("A newer draft");
      fireEvent.click(screen.getByRole("button", { name: "Review current version" }));
      expect(await screen.findByText("Previously approved content")).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "I’ve reconciled my draft" }));
      expect(screen.getByLabelText("Markdown draft")).toHaveValue("A newer draft");
      if (button === "Save and continue") fireEvent.click(screen.getByRole("button", { name: "Space roots" }));
      fireEvent.click(screen.getByRole("button", { name: button }));
      await waitFor(() => expect(api.prepareSidebarSave).toHaveBeenCalledTimes(2));
      expect(api.prepareSidebarSave.mock.calls[1]![0]).toMatchObject({
        kind: "update",
        input: {
          expected_revision: 5,
          command: { replace_content: { new_str: "A newer draft" } },
        },
      });
      expect(api.prepareSidebarSave.mock.calls[1]![0].input.operation_id).not.toBe(first.operation_id);
    },
  );

  it.each([
    ["saved", "page_unavailable", "Saved in NoteFlare. This connection can no longer open the saved document."],
    ["failed", "operation_receipt_unverifiable", "NoteFlare could not confirm the prior save."],
  ] as const)("checks the original creation again after %s/%s", async (state, errorCode, message) => {
    const { api, approval } = await sidebarFixture();
    render(<PluginApp api={api} initialPageId="doc" />);
    await screen.findByRole("button", { name: "Edit Markdown" });
    await createDraft("An approved creation");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Review in NoteFlare" });
    api.sidebarSaveStatus.mockResolvedValue({ state, errorCode });
    fireEvent.click(screen.getByRole("button", { name: "Check save status" }));
    expect(await screen.findByText(message, { exact: false })).toBeVisible();
    api.sidebarSaveStatus.mockResolvedValue({ state: "failed", errorCode: "operation_receipt_unverifiable" });
    fireEvent.click(screen.getByRole("button", { name: "Check save status" }));
    expect(await screen.findByText(message, { exact: false })).toBeVisible();
    await waitFor(() => expect(api.sidebarSaveStatus).toHaveBeenCalledTimes(2));
    expect(api.sidebarSaveStatus.mock.calls).toEqual([[approval.approvalId], [approval.approvalId]]);
    expect(api.prepareSidebarSave).toHaveBeenCalledTimes(1);
    expect(api.create).not.toHaveBeenCalled();
  });

  it("lets a reconciled draft be saved again once its approval can no longer be confirmed", async () => {
    const { api, page, approval } = await sidebarFixture();
    await edit(api);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Review in NoteFlare" });
    const first = api.prepareSidebarSave.mock.calls[0]![0].input;
    api.sidebarSaveStatus.mockResolvedValue({ state: "failed", errorCode: "operation_receipt_unverifiable" });
    fireEvent.click(screen.getByRole("button", { name: "Check save status" }));
    expect(await screen.findByText(/NoteFlare could not confirm the prior save/)).toBeVisible();
    api.document.mockResolvedValue({ ...page, revision: 5, markdown: "Changed elsewhere" });
    fireEvent.click(screen.getByRole("button", { name: "Review current version" }));
    expect(await screen.findByText("Changed elsewhere")).toBeVisible();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fireEvent.click(screen.getByRole("button", { name: "I’ve reconciled my draft" }));
      expect(screen.queryByRole("button", { name: "Check save status" })).not.toBeInTheDocument();
      const checks = api.sidebarSaveStatus.mock.calls.length;
      await checkPrevious();
      expect(api.sidebarSaveStatus).toHaveBeenCalledTimes(checks + 1);
      expect(api.sidebarSaveStatus).toHaveBeenLastCalledWith(approval.approvalId);
    } finally {
      vi.useRealTimers();
    }
    expect(screen.getByLabelText("Markdown draft")).toHaveValue("My unsaved draft");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.prepareSidebarSave).toHaveBeenCalledTimes(2));
    const second = api.prepareSidebarSave.mock.calls[1]![0];
    expect(second).toMatchObject({
      kind: "update",
      input: { expected_revision: 5, command: { replace_content: { new_str: "My unsaved draft" } } },
    });
    expect(second.input.operation_id).not.toBe(first.operation_id);
  });

  it("recovers a late receipt after inconclusive manual checks and preserves the reconciled draft", async () => {
    const { api, page, approval } = await sidebarFixture();
    const unverifiable = { state: "failed", errorCode: "operation_receipt_unverifiable" };
    await edit(api);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Review in NoteFlare" });
    const operation = api.prepareSidebarSave.mock.calls[0]![0].input.operation_id;
    api.sidebarSaveStatus.mockResolvedValue(unverifiable);
    fireEvent.click(screen.getByRole("button", { name: "Check save status" }));
    await screen.findByText(/NoteFlare could not confirm the prior save/);
    fireEvent.click(screen.getByRole("button", { name: "Review current version" }));
    const reconcile = await screen.findByRole("button", { name: "I’ve reconciled my draft" });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fireEvent.click(reconcile);
      fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "A newer draft" } });
      const save = screen.getByRole("button", { name: "Save" });
      await checkPrevious();
      expect(save).toBeEnabled();
      api.sidebarSaveStatus.mockRejectedValueOnce(new PluginToolError("Try again", "tool_failed", true));
      await checkPrevious();
      api.sidebarSaveStatus.mockResolvedValueOnce({
        state: "saved",
        receipt: { id: page.id, title: page.title, url: page.url, revision: 5, operationId: operation },
      });
      await checkPrevious();
      expect(api.sidebarSaveStatus.mock.calls).toEqual(Array.from({ length: 4 }, () => [approval.approvalId]));
      expect(save).toBeDisabled();
      expect(screen.getByLabelText("Markdown draft")).toHaveValue("A newer draft");
      await act(async () => vi.advanceTimersByTimeAsync(90_000));
      expect(api.sidebarSaveStatus).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("applies a receipt from a manual check that outlives the recovery window", async () => {
    const { api, page, approval } = await sidebarFixture();
    const unverifiable = { state: "failed", errorCode: "operation_receipt_unverifiable" };
    await edit(api);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Review in NoteFlare" });
    const operation = api.prepareSidebarSave.mock.calls[0]![0].input.operation_id;
    api.sidebarSaveStatus.mockResolvedValue(unverifiable);
    fireEvent.click(screen.getByRole("button", { name: "Check save status" }));
    await screen.findByText(/NoteFlare could not confirm the prior save/);
    fireEvent.click(screen.getByRole("button", { name: "Review current version" }));
    const reconcile = await screen.findByRole("button", { name: "I’ve reconciled my draft" });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const late = deferred<Awaited<ReturnType<PluginApi["sidebarSaveStatus"]>>>();
      fireEvent.click(reconcile);
      fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "A newer draft" } });
      const save = screen.getByRole("button", { name: "Save" });
      await checkPrevious();
      await checkPrevious();
      api.sidebarSaveStatus.mockReturnValueOnce(late.promise);
      await checkPrevious();
      await act(async () => vi.advanceTimersByTimeAsync(30_000));
      expect(api.sidebarSaveStatus.mock.calls).toEqual(Array.from({ length: 4 }, () => [approval.approvalId]));
      expect(save).toBeEnabled();
      await act(async () =>
        late.resolve({
          state: "saved",
          receipt: { id: page.id, title: page.title, url: page.url, revision: 5, operationId: operation },
        }),
      );
      expect(save).toBeDisabled();
      expect(screen.getByLabelText("Markdown draft")).toHaveValue("A newer draft");
      await act(async () => vi.advanceTimersByTimeAsync(90_000));
      expect(api.sidebarSaveStatus).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps following an approval through reconciliation while its outcome is still open", async () => {
    const { api, page } = await sidebarFixture();
    await edit(api);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Review in NoteFlare" });
    api.sidebarSaveStatus.mockRejectedValueOnce(new PluginToolError("Operation reused", "operation_id_reused", false));
    fireEvent.click(screen.getByRole("button", { name: "Check save status" }));
    expect(await screen.findByText("Operation reused")).toBeVisible();
    api.document.mockResolvedValue({ ...page, revision: 5, markdown: "Changed elsewhere" });
    fireEvent.click(screen.getByRole("button", { name: "Review current version" }));
    expect(await screen.findByText("Changed elsewhere")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "I’ve reconciled my draft" }));
    fireEvent.click(screen.getByRole("button", { name: "Check save status" }));
    expect(await screen.findByText("Waiting for your approval in NoteFlare.")).toBeVisible();
    expect(api.prepareSidebarSave).toHaveBeenCalledTimes(1);
  });

  it.each(["changed revision", "same revision"])(
    "requires a fresh read after discarding a replacement saved without a receipt at the %s",
    async (version) => {
      const { api, page } = await sidebarFixture();
      await edit(api);
      if (version === "same revision") {
        fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: `${page.markdown}\n` } });
      }
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await screen.findByRole("button", { name: "Review in NoteFlare" });
      api.sidebarSaveStatus.mockResolvedValueOnce({ state: "failed", errorCode: "operation_receipt_unverifiable" });
      fireEvent.click(screen.getByRole("button", { name: "Check save status" }));
      await screen.findByText(/NoteFlare could not confirm the prior save/);
      fireEvent.click(screen.getByRole("button", { name: "Review current version" }));
      await screen.findByRole("button", { name: "I’ve reconciled my draft" });

      api.sidebarSaveStatus.mockResolvedValueOnce({ state: "saved", errorCode: "page_unavailable" });
      fireEvent.click(screen.getByRole("button", { name: "Check save status" }));
      const saved = "Saved in NoteFlare. This connection can no longer open the saved document.";
      expect(await screen.findByText(saved)).toBeVisible();
      expect(screen.queryByRole("button", { name: "I’ve reconciled my draft" })).not.toBeInTheDocument();
      api.document.mockRejectedValue(new PluginToolError("This document is unavailable.", "page_not_found", false));
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      fireEvent.click(screen.getByRole("button", { name: "Discard and continue" }));
      expect(await screen.findByText("This document is unavailable.")).toBeVisible();
      expect(screen.getByText(saved)).toBeVisible();
      expect(screen.getByText(/Refresh the document before editing/)).toBeVisible();
      expect(screen.queryByText(/The submitted save may still complete/)).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Edit Markdown" })).toBeDisabled();
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Refresh" })));
      expect(screen.getByText(saved)).toBeVisible();
      expect(screen.getByRole("button", { name: "Edit Markdown" })).toBeDisabled();

      api.document.mockResolvedValue(
        version === "same revision" ? page : { ...page, revision: 5, markdown: "My unsaved draft" },
      );
      fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
      await waitFor(() => expect(screen.getByRole("button", { name: "Edit Markdown" })).toBeEnabled());
      expect(screen.queryByText(/Refresh the document before editing/)).not.toBeInTheDocument();
      expect(screen.queryByText(/The submitted save may still complete/)).not.toBeInTheDocument();
      expect(api.prepareSidebarSave).toHaveBeenCalledTimes(1);
    },
  );

  it("releases a confirmed approval after the editor reconciles against a fresh comparison", async () => {
    const { api, page } = await sidebarFixture();
    await edit(api);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Review in NoteFlare" });
    fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "A newer draft" } });
    api.sidebarSaveStatus.mockResolvedValueOnce({ state: "saved", errorCode: "page_unavailable" });
    fireEvent.click(screen.getByRole("button", { name: "Check save status" }));
    await screen.findByText(/Saved in NoteFlare/);
    api.document.mockResolvedValue({ ...page, revision: 5, markdown: "My unsaved draft" });
    fireEvent.click(screen.getByRole("button", { name: "Review current version" }));
    fireEvent.click(await screen.findByRole("button", { name: "I’ve reconciled my draft" }));
    expect(screen.getByLabelText("Markdown draft")).toHaveValue("A newer draft");
    expect(screen.queryByRole("button", { name: "Check save status" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.prepareSidebarSave).toHaveBeenCalledTimes(2));
    const [first, second] = api.prepareSidebarSave.mock.calls;
    expect(second![0].input.operation_id).not.toBe(first![0].input.operation_id);
    expect(second![0]).toMatchObject({
      input: { expected_revision: 5, command: { replace_content: { new_str: "A newer draft" } } },
    });
  });

  it("blocks reconciliation during a foreground status check", async () => {
    const { api, approval } = await sidebarFixture();
    const unverifiable = { state: "failed", errorCode: "operation_receipt_unverifiable" };
    await edit(api);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Review in NoteFlare" });
    api.sidebarSaveStatus.mockResolvedValueOnce(unverifiable);
    fireEvent.click(screen.getByRole("button", { name: "Check save status" }));
    await screen.findByText(/NoteFlare could not confirm the prior save/);
    fireEvent.click(screen.getByRole("button", { name: "Review current version" }));
    const reconcile = await screen.findByRole("button", { name: "I’ve reconciled my draft" });
    const check = deferred<typeof unverifiable>();
    api.sidebarSaveStatus.mockReturnValueOnce(check.promise);
    fireEvent.click(screen.getByRole("button", { name: "Check save status" }));
    expect(reconcile).toBeDisabled();
    fireEvent.click(reconcile);
    await act(async () => check.resolve(unverifiable));
    expect(reconcile).toBeEnabled();
    expect(api.sidebarSaveStatus.mock.calls).toEqual([[approval.approvalId], [approval.approvalId]]);
    fireEvent.click(reconcile);
    expect(screen.queryByRole("button", { name: "Check save status" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    expect(api.prepareSidebarSave).toHaveBeenCalledTimes(1);
  });

  it("hands an in-flight status check to the previous save action without changing the next draft", async () => {
    const { api, approval } = await sidebarFixture();
    const check = deferred<Awaited<ReturnType<PluginApi["sidebarSaveStatus"]>>>();
    api.sidebarSaveStatus.mockReturnValueOnce(check.promise);
    await edit(api);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Review in NoteFlare" });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fireEvent.click(screen.getByRole("button", { name: "Check save status" }));
      fireEvent.click(screen.getByRole("button", { name: "New document" }));
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Discard and continue" })));
      fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Another document" } });
      await checkPrevious();
      expect(api.sidebarSaveStatus.mock.calls).toEqual([[approval.approvalId]]);
      await act(async () => check.resolve({ state: "failed", errorCode: "operation_receipt_unverifiable" }));
      expect(screen.getByLabelText("Title")).toHaveValue("Another document");
      expect(screen.queryByRole("button", { name: "Check save status" })).not.toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(api.prepareSidebarSave).toHaveBeenCalledTimes(1);
      await checkPrevious();
      expect(api.sidebarSaveStatus.mock.calls).toEqual([[approval.approvalId], [approval.approvalId]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries the same prepare input after a host loses the approval response", async () => {
    const { api } = await sidebarFixture();
    api.prepareSidebarSave.mockRejectedValueOnce(
      new PluginToolError("Approval response unavailable", "tool_failed", false),
    );
    await edit(api);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Approval response unavailable")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Retry previous save" }));
    await screen.findByRole("button", { name: "Review in NoteFlare" });
    expect(api.prepareSidebarSave.mock.calls[1]).toEqual(api.prepareSidebarSave.mock.calls[0]);
  });

  it.each(["terminal error", "unverifiable receipt", "unavailable saved page"])(
    "settles the discarded creation warning after a %s",
    async (outcome) => {
      const { api } = await sidebarFixture();
      render(<PluginApp api={api} initialPageId="doc" />);
      await screen.findByRole("button", { name: "Edit Markdown" });
      await createDraft("Discarded draft");
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await screen.findByRole("button", { name: "Review in NoteFlare" });
      if (outcome === "terminal error")
        api.sidebarSaveStatus.mockRejectedValue(new PluginToolError("Save unavailable", "save_unavailable", false));
      else
        api.sidebarSaveStatus.mockResolvedValue(
          outcome === "unverifiable receipt"
            ? { state: "failed", errorCode: "save_expired" }
            : { state: "saved", errorCode: "page_unavailable" },
        );
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      try {
        const late = deferred<Awaited<ReturnType<PluginApi["sidebarSaveStatus"]>>>();
        const retrying = outcome === "unverifiable receipt";
        const warning = /The submitted creation may still complete/;
        fireEvent.click(screen.getByRole("button", { name: "Discard and continue" }));
        expect(screen.getByText(warning)).toBeVisible();
        await checkPrevious();
        if (retrying) {
          await checkPrevious();
          await checkPrevious();
          api.sidebarSaveStatus.mockReturnValueOnce(late.promise);
          await checkPrevious();
          await act(async () => vi.advanceTimersByTimeAsync(30_000));
        }
        expect(api.sidebarSaveStatus).toHaveBeenCalledTimes(retrying ? 4 : 1);
        expect(screen.queryByText(warning) !== null).toBe(retrying);
        if (retrying) await act(async () => late.resolve({ state: "failed", errorCode: "save_expired" }));
        expect(screen.queryByText(warning)).not.toBeInTheDocument();
        const message =
          outcome === "unavailable saved page"
            ? /^Created “Discarded draft”/
            : /^Couldn’t confirm whether “Discarded draft”/;
        expect(screen.getByRole("group", { name: message })).toBeVisible();
        expect(screen.queryByRole("button", { name: "Open document Discarded draft" })).not.toBeInTheDocument();
        await act(async () => vi.advanceTimersByTimeAsync(60_000));
        expect(api.sidebarSaveStatus).toHaveBeenCalledTimes(retrying ? 4 : 1);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("recovers an open approval from a new host without resubmitting or navigating", async () => {
    const { api, page, approval } = await sidebarFixture();
    api.spaces.mockResolvedValue({
      ...(await api.spaces()),
      openReviews: [{ id: approval.approvalId, pageId: null, epoch: null }],
    });
    api.sidebarSaveStatus.mockResolvedValue({
      state: "saved",
      receipt: { id: "late", title: "Previous", revision: 1, operationId: "old", url: page.url },
    });
    render(<PluginApp api={api} initialPageId="doc" />);
    fireEvent.click(await screen.findByRole("button", { name: "Check previous save" }));
    expect(await screen.findByRole("button", { name: "Open document Previous" })).toBeVisible();
    expect(api.sidebarSaveStatus).toHaveBeenCalledWith(approval.approvalId);
    expect(api.create).not.toHaveBeenCalled();
    expect(api.prepareSidebarSave).not.toHaveBeenCalled();
    expect(api.document).not.toHaveBeenCalledWith("late");
  });

  it.each([
    ["Review previous save in NoteFlare", "Keep editing"],
    ["Discard and continue", "Discard and continue"],
  ])("preserves dialog focus when a previous review settles while focused on %s", async (focused, expected) => {
    const { api, page, approval } = await sidebarFixture();
    api.spaces.mockResolvedValue({
      ...(await api.spaces()),
      openReviews: [
        { id: approval.approvalId, pageId: page.id, epoch: page.contentEpoch, reviewUrl: approval.reviewUrl },
      ],
    });
    const status = deferred<{ state: "declined" }>();
    api.sidebarSaveStatus.mockReturnValueOnce(status.promise);
    await edit(api);
    fireEvent.click(screen.getByRole("button", { name: "Space roots" }));
    const previous = screen.getByRole("button", { name: "Check previous save" });
    fireEvent.click(previous);
    screen.getByRole("button", { name: focused }).focus();
    await act(async () => status.resolve({ state: "declined" }));
    expect(previous).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: expected })).toHaveFocus();
  });

  it("keeps the review controls usable during a shared focus check", async () => {
    const { api, approval } = await sidebarFixture();
    const status = deferred<{ state: "pending" }>();
    api.sidebarSaveStatus.mockReturnValueOnce(status.promise);
    await edit(api);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    const review = await screen.findByRole("button", { name: "Review in NoteFlare" });
    await act(async () => fireEvent.focus(window));
    expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
    fireEvent.click(review);
    expect(api.link).toHaveBeenCalledWith(approval.reviewUrl);
    fireEvent.click(screen.getByRole("button", { name: "Check save status" }));
    await act(async () => status.resolve({ state: "pending" }));
    expect(api.sidebarSaveStatus).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Waiting for your approval in NoteFlare.")).toBeVisible();
  });

  it("ignores a return check if the user has cancelled the navigation", async () => {
    const { api, page } = await sidebarFixture();
    const check = deferred<Awaited<ReturnType<PluginApi["sidebarSaveStatus"]>>>();
    api.sidebarSaveStatus.mockReturnValueOnce(check.promise);
    await edit(api);
    fireEvent.click(screen.getByRole("button", { name: "Space roots" }));
    fireEvent.click(screen.getByRole("button", { name: "Save and continue" }));
    await screen.findAllByRole("button", { name: "Review in NoteFlare" });
    await act(async () => fireEvent.focus(window));
    expect(api.sidebarSaveStatus).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    await act(async () =>
      check.resolve({
        state: "saved",
        receipt: {
          id: page.id,
          title: page.title,
          url: page.url,
          revision: 5,
          operationId: api.prepareSidebarSave.mock.calls[0]![0].input.operation_id,
        },
      }),
    );
    expect(screen.getByLabelText("Markdown draft")).toHaveValue("My unsaved draft");
    expect(api.document).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it.each(["declined", "expired", "failed"] as const)(
    "continues a dependent Save when a shared check returns %s",
    async (state) => {
      const { api, approval } = await sidebarFixture();
      await edit(api);
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await screen.findByRole("button", { name: "Review in NoteFlare" });
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      fireEvent.click(screen.getByRole("button", { name: "Discard and continue" }));
      fireEvent.click(screen.getByRole("button", { name: "Review previous save in NoteFlare" }));
      expect(api.link).toHaveBeenCalledWith(approval.reviewUrl);
      fireEvent.click(screen.getByRole("button", { name: "Edit Markdown" }));
      fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Next draft" } });
      const status = deferred<{ state: typeof state }>();
      api.sidebarSaveStatus.mockReturnValueOnce(status.promise);
      fireEvent.click(screen.getByRole("button", { name: "Check previous save" }));
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      expect(api.prepareSidebarSave).toHaveBeenCalledTimes(1);
      await act(async () => status.resolve({ state }));
      expect(api.sidebarSaveStatus).toHaveBeenCalledTimes(1);
      expect(api.prepareSidebarSave).toHaveBeenCalledTimes(2);
      expect(api.prepareSidebarSave.mock.calls[1]![0].input.command.replace_content.new_str).toBe("Next draft");
    },
  );

  it("never submits newer edits made while checking an earlier review", async () => {
    const { api, approval, page } = await sidebarFixture();
    api.spaces.mockResolvedValue({
      ...(await api.spaces()),
      openReviews: [
        { id: approval.approvalId, pageId: page.id, epoch: page.contentEpoch, reviewUrl: approval.reviewUrl },
      ],
    });
    await edit(api);
    fireEvent.click(screen.getByRole("button", { name: "Review previous save in NoteFlare" }));
    expect(api.link).toHaveBeenCalledWith(approval.reviewUrl);
    const status = deferred<{ state: "declined" }>();
    api.sidebarSaveStatus.mockReturnValueOnce(status.promise);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Newer draft" } });
    await act(async () => status.resolve({ state: "declined" }));
    expect(screen.getByText(/Your draft changed during the check/)).toBeVisible();
    expect(api.prepareSidebarSave).not.toHaveBeenCalled();
  });

  it("requires a fresh read after an inconclusive restored review with no baseline revision", async () => {
    const { api, approval, page } = await sidebarFixture();
    api.spaces.mockResolvedValue({
      ...(await api.spaces()),
      openReviews: [{ id: approval.approvalId, pageId: page.id, epoch: page.contentEpoch }],
    });
    api.sidebarSaveStatus.mockResolvedValue({ state: "failed", errorCode: "operation_receipt_unverifiable" });
    render(<PluginApp api={api} initialPageId="doc" />);
    const refresh = await screen.findByRole("button", { name: "Refresh" });
    const check = screen.getByRole("button", { name: "Check previous save" });
    const read = deferred<PluginDocument>();
    api.document.mockReturnValueOnce(read.promise);
    vi.useFakeTimers({ toFake: ["performance"] });
    try {
      await act(async () => fireEvent.click(check));
      fireEvent.click(refresh);
      vi.advanceTimersByTime(125_000);
      await act(async () => fireEvent.click(check));
      await act(async () => read.resolve(page));
      expect(screen.getByText(/The submitted save may still complete/)).toBeVisible();
      expect(screen.getByRole("button", { name: "Edit Markdown" })).toBeDisabled();
      await act(async () => fireEvent.click(refresh));
      expect(screen.queryByText(/The submitted save may still complete/)).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Edit Markdown" })).toBeEnabled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("checks a duplicate creation but allows another title, then lists the approved page without navigation", async () => {
    const { api, page } = await sidebarFixture();
    render(<PluginApp api={api} initialPageId="doc" />);
    await screen.findByRole("button", { name: "Edit Markdown" });
    await createDraft("Earlier");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Review in NoteFlare" });
    const operationId = api.prepareSidebarSave.mock.calls[0]![0].input.operation_id;
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Discard and continue" }));
    await createDraft("Earlier");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save" })));
    expect(api.sidebarSaveStatus).toHaveBeenCalledTimes(1);
    expect(api.prepareSidebarSave).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Later" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save" })));
    expect(api.prepareSidebarSave).toHaveBeenCalledTimes(2);
    expect(api.sidebarSaveStatus).toHaveBeenCalledTimes(1);
    const listings = api.pages.mock.calls.length;
    api.sidebarSaveStatus.mockResolvedValueOnce({
      state: "saved",
      receipt: { id: "late", title: "Earlier", url: page.url, revision: 1, operationId },
    });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Check previous save" })));
    expect(api.pages).toHaveBeenCalledTimes(listings + 1);
    expect(screen.getByRole("navigation", { name: "Recently created" })).toHaveTextContent("Earlier");
    expect(screen.getByLabelText("Title")).toHaveValue("Later");
    expect(api.document).not.toHaveBeenCalledWith("late");
  });

  it.each(["More pages", "Refresh navigation"])(
    "refreshes the listing when a restored creation settles during %s",
    async (action) => {
      const { api, approval, page } = await sidebarFixture();
      api.spaces.mockResolvedValue({
        ...(await api.spaces()),
        openReviews: [{ id: approval.approvalId, pageId: null, epoch: null }],
      });
      const original = { ...page, kind: "document" as const };
      const created = { ...original, id: "created", title: "Earlier creation" };
      const pending = deferred<Awaited<ReturnType<PluginApi["pages"]>>>();
      api.pages
        .mockResolvedValueOnce({ pages: [original], nextCursor: "old" })
        .mockReturnValueOnce(pending.promise)
        .mockResolvedValueOnce({ pages: [original, created], nextCursor: null });
      api.sidebarSaveStatus.mockResolvedValueOnce({
        state: "saved",
        receipt: { id: created.id, title: created.title, url: created.url, revision: 1, operationId: "earlier" },
      });
      render(<PluginApp api={api} />);
      fireEvent.click(await screen.findByRole("button", { name: action }));
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Check previous save" })));
      expect(api.pages).toHaveBeenCalledTimes(2);
      await act(async () => pending.resolve({ pages: [original], nextCursor: null }));
      expect(screen.getByRole("button", { name: created.title })).toBeVisible();
      expect(api.pages).toHaveBeenCalledTimes(3);
      expect(api.pages).toHaveBeenLastCalledWith(page.spaceId, undefined);
      expect(screen.queryByRole("navigation", { name: "Recently created" })).not.toBeInTheDocument();
      expect(api.document).not.toHaveBeenCalled();
    },
  );

  it("requires a separate creation choice when a restored request has no destination", async () => {
    const { api, approval } = await sidebarFixture();
    api.spaces.mockResolvedValue({
      ...(await api.spaces()),
      openReviews: [{ id: approval.approvalId, pageId: null, epoch: null }],
    });
    render(<PluginApp api={api} initialPageId="doc" />);
    await screen.findByRole("button", { name: "Edit Markdown" });
    await createDraft("Separate");
    const save = screen.getByRole("button", { name: "Save" });
    expect(save).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: /different document/ }));
    await act(async () => fireEvent.click(save));
    expect(api.prepareSidebarSave).toHaveBeenCalledTimes(1);
    expect(api.sidebarSaveStatus).not.toHaveBeenCalled();
  });

  it("checks on return and never polls a dismissed request", async () => {
    const { api, approval } = await sidebarFixture();
    await edit(api);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Review in NoteFlare" });
    await act(async () => fireEvent.focus(window));
    expect(api.sidebarSaveStatus).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Discard and continue" }));
    vi.useFakeTimers();
    try {
      await act(async () => vi.advanceTimersByTimeAsync(600000));
      expect(api.sidebarSaveStatus).toHaveBeenCalledTimes(1);
      api.sidebarSaveStatus.mockResolvedValue({ state: "declined" });
      await act(async () => fireEvent.focus(window));
      expect(api.sidebarSaveStatus).toHaveBeenCalledTimes(2);
      expect(api.sidebarSaveStatus).toHaveBeenLastCalledWith(approval.approvalId);
      expect(screen.queryByRole("button", { name: "Check previous save" })).not.toBeInTheDocument();
      expect(api.prepareSidebarSave).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    {
      result: "a saved page",
      settle: (late: StatusCheck) => late.resolve({ state: "saved", errorCode: "page_unavailable" }),
      message: /^Created “Discarded draft”/,
    },
    {
      result: "a retryable error",
      settle: (late: StatusCheck) => late.reject(new PluginToolError("Try again", "tool_failed", true)),
      message: /^Couldn’t confirm whether “Discarded draft”/,
    },
    {
      result: "a request timeout",
      settle: (late: StatusCheck) => late.reject(new Error("Request timed out")),
      message: /^Couldn’t confirm whether “Discarded draft”/,
    },
  ])(
    "settles a discarded creation with $result from a check that outlives the recovery window",
    async ({ settle, message }) => {
      const { api } = await sidebarFixture();
      render(<PluginApp api={api} initialPageId="doc" />);
      await screen.findByRole("button", { name: "Edit Markdown" });
      await createDraft("Discarded draft");
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await screen.findByRole("button", { name: "Review in NoteFlare" });
      api.sidebarSaveStatus.mockResolvedValue({ state: "failed", errorCode: "save_expired" });
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      try {
        const late = deferred<Awaited<ReturnType<PluginApi["sidebarSaveStatus"]>>>();
        const warning = /The submitted creation may still complete/;
        fireEvent.click(screen.getByRole("button", { name: "Discard and continue" }));
        await checkPrevious();
        await checkPrevious();
        await checkPrevious();
        api.sidebarSaveStatus.mockReturnValueOnce(late.promise);
        await checkPrevious();
        await act(async () => vi.advanceTimersByTimeAsync(30_000));
        expect(api.sidebarSaveStatus).toHaveBeenCalledTimes(4);
        expect(screen.getByText(warning)).toBeVisible();
        await act(async () => settle(late));
        expect(screen.queryByText(warning)).not.toBeInTheDocument();
        expect(screen.getByRole("group", { name: message })).toBeVisible();
        await act(async () => vi.advanceTimersByTimeAsync(60_000));
        expect(api.sidebarSaveStatus).toHaveBeenCalledTimes(4);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("checks a dismissed approval before a dependent write and keeps a newer draft intact", async () => {
    const { api, page, approval } = await sidebarFixture();
    await edit(api);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Review in NoteFlare" });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Discard and continue" })));
    api.document.mockResolvedValue({ ...page, revision: 5, markdown: "Current" });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Refresh" })));
    fireEvent.click(screen.getByRole("button", { name: "Edit Markdown" }));
    fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Second draft" } });
    api.sidebarSaveStatus.mockResolvedValue({ state: "saved", errorCode: "page_unavailable" });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save" })));
    expect(api.sidebarSaveStatus).toHaveBeenLastCalledWith(approval.approvalId);
    expect(api.prepareSidebarSave).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText("Markdown draft")).toHaveValue("Second draft");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("requires a read started after the previous approval confirms the save", async () => {
    const { api, page } = await sidebarFixture();
    const check = deferred<Awaited<ReturnType<PluginApi["sidebarSaveStatus"]>>>();
    api.sidebarSaveStatus.mockReturnValueOnce(check.promise);
    await edit(api);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Review in NoteFlare" });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fireEvent.click(screen.getByRole("button", { name: "Discard and continue" }));
      await checkPrevious();
      const read = deferred<PluginDocument>();
      api.document.mockReturnValueOnce(read.promise);
      fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
      await act(async () => check.resolve({ state: "saved", errorCode: "page_unavailable" }));
      await act(async () => read.resolve(page));
      const editButton = screen.getByRole("button", { name: "Edit Markdown" });
      expect(editButton).toBeDisabled();
      expect(screen.getByText(/Saved in NoteFlare/)).toBeVisible();
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Refresh" })));
      expect(editButton).toBeEnabled();
      expect(screen.queryByText(/The submitted save may still complete/)).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("refreshes a document while its discarded approval status check is still running", async () => {
    const { api, page } = await sidebarFixture();
    const check = deferred<{ state: "pending" }>();
    api.sidebarSaveStatus.mockReturnValue(check.promise);
    await edit(api);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Review in NoteFlare" });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fireEvent.click(screen.getByRole("button", { name: "Discard and continue" }));
      await checkPrevious();
      expect(api.sidebarSaveStatus).toHaveBeenCalledTimes(1);
      api.document.mockResolvedValue({ ...page, revision: 5, markdown: "Refreshed while waiting" });
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Refresh" })));
      expect(screen.getByText("Refreshed while waiting")).toBeVisible();
      await checkPrevious();
      expect(api.sidebarSaveStatus).toHaveBeenCalledTimes(1);
      await act(async () => check.resolve({ state: "pending" }));
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears a table preview when a continuation changes snapshot", async () => {
    const { api } = fixture();
    const table = {
      id: "table",
      title: "Runbook index",
      url: "https://notes.example/?page=table",
      kind: "table" as const,
    };
    api.canAttach.mockReturnValue(true);
    api.resolve.mockResolvedValue({
      workspace: { id: "wiki", name: "Test wiki" },
      initialPageId: null,
      linkedPage: table,
    });
    const first = {
      ...table,
      revision: 2,
      contentEpoch: 1,
      nextCursor: "cursor",
      complete: false,
      filter: "",
      totalRows: 2,
      columns: [{ id: "status", name: "Status", type: "text", position: 1, options: [] }],
      rows: [{ id: "old", position: 1, cells: { status: "Pending" } }],
    };
    api.table.mockResolvedValueOnce(first).mockResolvedValueOnce({
      ...first,
      revision: 3,
      nextCursor: null,
      complete: true,
      rows: [{ id: "new", position: 2, cells: { status: "Closed" } }],
    });
    render(<PluginApp api={api} target={{ id: table.id, kind: "resolve" }} />);
    fireEvent.click(await screen.findByRole("checkbox", { name: "Select row 1" }));
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("The source changed");
    expect(screen.queryByText("Pending")).toBeNull();
    expect(screen.queryByRole("button", { name: "Attach selected" })).toBeNull();
    expect(api.table).toHaveBeenLastCalledWith("table", "", "cursor", undefined);
  });

  it("recovers a wide table with a selected column projection through paging and attachment", async () => {
    const { api } = fixture();
    const table = {
      id: "table",
      title: "Wide table",
      url: "https://notes.example/?page=table",
      kind: "table" as const,
      spaceId: "space",
    };
    const column = { id: "status", name: "Status" };
    const identity = { id: table.id, revision: 1, contentEpoch: 1 };
    const snapshot = {
      ...table,
      ...identity,
      filter: "",
      totalRows: 2,
      complete: false,
      nextCursor: "rows-next",
      columns: [{ ...column, type: "text", position: 2, options: [] }],
      rows: [{ id: "first", position: 1, cells: { status: "Open" } }],
    };
    api.canAttach.mockReturnValue(true);
    api.table
      .mockRejectedValueOnce(new PluginToolError("Choose fewer column_ids", "table_schema_too_large", false))
      .mockResolvedValueOnce(snapshot)
      .mockResolvedValueOnce({
        ...snapshot,
        complete: true,
        nextCursor: null,
        rows: [{ id: "second", position: 2, cells: { status: "Closed" } }],
      })
      .mockResolvedValueOnce(snapshot);
    api.tableColumns
      .mockResolvedValueOnce({ ...identity, columns: [{ id: "notes", name: "Notes" }], nextCursor: "columns-next" })
      .mockResolvedValueOnce({ ...identity, columns: [column], nextCursor: null });
    render(<PluginApp api={api} target={table} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Choose fewer columns");
    fireEvent.click(await screen.findByRole("button", { name: "More columns" }));
    expect(api.tableColumns).toHaveBeenLastCalledWith(table.id, "columns-next");
    fireEvent.click(await screen.findByRole("checkbox", { name: "Status" }));
    fireEvent.click(screen.getByRole("button", { name: "Apply columns" }));
    expect(await screen.findByRole("cell", { name: "Open" })).toBeVisible();
    expect(api.table).toHaveBeenLastCalledWith(table.id, "", undefined, ["status"]);
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    expect(await screen.findByRole("cell", { name: "Closed" })).toBeVisible();
    expect(api.table).toHaveBeenLastCalledWith(table.id, "", "rows-next", ["status"]);
    fireEvent.click(screen.getByRole("checkbox", { name: "Select row 2" }));
    fireEvent.click(screen.getByRole("button", { name: "Attach selected" }));
    expect(await screen.findByText("Selection attached to the conversation.")).toBeVisible();
    expect(api.table).toHaveBeenLastCalledWith(table.id, "", undefined, ["status"]);
    expect(api.attach).toHaveBeenCalledWith([expect.objectContaining({ text: "Wide table\nStatus: Closed" })]);

    const pendingCatalog = deferred<Awaited<ReturnType<PluginApi["tableColumns"]>>>();
    api.tableColumns
      .mockReturnValueOnce(pendingCatalog.promise)
      .mockRejectedValueOnce(new Error("Column list offline"));
    fireEvent.click(screen.getByRole("button", { name: "Choose columns" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("button", { name: "Choose columns" })).toHaveFocus();
    await act(async () => pendingCatalog.reject(new Error("Canceled request")));
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Choose columns" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Column list offline");
    expect(screen.getByRole("button", { name: "Reload columns" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Refresh source" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("cell", { name: "Closed" })).toBeVisible();
    expect(screen.getByRole("checkbox", { name: "Select row 2" })).toBeChecked();
    api.table.mockResolvedValueOnce(snapshot);
    api.attach.mockResolvedValueOnce({ retained: 1, updated: 1 });
    fireEvent.click(screen.getByRole("button", { name: "Attach selected" }));
    expect(await screen.findByText("Updated 1 existing attachment.")).toBeVisible();
  });

  it.each(["empty catalog error", "interrupted request"])(
    "keeps the idle chooser recoverable after an %s",
    async (failure) => {
      const { api } = fixture();
      const table = { id: "table", kind: "table" as const, title: "Wide table", url: "https://notes.example/table" };
      api.table.mockRejectedValueOnce(new PluginToolError("Choose fewer column_ids", "table_schema_too_large", false));
      const catalog = deferred<Awaited<ReturnType<PluginApi["tableColumns"]>>>();
      api.tableColumns.mockReturnValueOnce(catalog.promise);
      const view = render(<SourcePreview source={table} api={api} openLink={vi.fn()} />);
      await waitFor(() => expect(api.tableColumns).toHaveBeenCalledTimes(1));
      expect(screen.queryByRole("button", { name: "Reload columns" })).toBeNull();
      const expectedError =
        failure === "empty catalog error" ? "The table columns could not be read." : "Table read offline";
      if (failure === "empty catalog error") {
        await act(async () => catalog.reject(new Error("")));
      } else {
        const replacement = { ...api, table: vi.fn().mockRejectedValue(new Error(expectedError)) };
        view.rerender(<SourcePreview source={table} api={replacement} openLink={vi.fn()} />);
        await act(async () => catalog.reject(new Error("Superseded column request")));
      }
      expect(await screen.findByText(expectedError)).toBeVisible();
      expect(screen.getByRole("button", { name: "Refresh source" })).toBeEnabled();
      api.tableColumns.mockResolvedValueOnce({
        id: table.id,
        revision: 1,
        contentEpoch: 1,
        nextCursor: null,
        columns: [{ id: "status", name: "Status" }],
      });
      fireEvent.click(screen.getByRole("button", { name: "Reload columns" }));
      expect(await screen.findByRole("checkbox", { name: "Status" })).toBeEnabled();
    },
  );

  it("opens source previews in their own spaces and resolves an older source result", async () => {
    const { api } = fixture();
    const workspace = { id: "wiki", name: "Test wiki" };
    api.spaces.mockResolvedValue({
      workspace,
      scopes: ["pages:read"],
      spaces: [
        { id: "space", name: "First space", canEdit: true },
        { id: "other", name: "Other space", canEdit: true },
      ],
    });
    const table = {
      id: "table",
      title: "Table",
      url: "https://notes.example/?page=table",
      kind: "table" as const,
      spaceId: "other",
    };
    const diagram = {
      id: "diagram",
      title: "Diagram",
      url: "https://notes.example/?page=diagram",
      kind: "diagram" as const,
    };
    api.resolve.mockResolvedValue({ workspace, initialPageId: null, linkedPage: { ...diagram, spaceId: "space" } });
    api.table.mockResolvedValue({
      ...table,
      filter: "",
      revision: 1,
      contentEpoch: 1,
      columns: [],
      rows: [],
      totalRows: 0,
      nextCursor: null,
      complete: true,
    });
    api.diagram.mockResolvedValue({
      ...diagram,
      revision: 1,
      contentEpoch: 1,
      sequence: 1,
      items: [],
      totalNodes: 0,
      totalEdges: 0,
      nextCursor: null,
      complete: true,
    });
    const view = render(<PluginApp api={api} target={table} />);
    expect(await screen.findByRole("heading", { name: /^Table$/ })).toBeVisible();
    expect(screen.getByLabelText("Space")).toHaveValue("other");
    expect(api.pages).toHaveBeenCalledExactlyOnceWith("other");
    api.pages.mockRejectedValueOnce(new Error("Pages unavailable"));
    fireEvent.click(screen.getByRole("button", { name: "Space roots" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Pages unavailable");
    expect(screen.getByRole("heading", { name: /^Table$/ })).toBeVisible();
    expect(api.context).toHaveBeenCalledTimes(2);
    expect(api.context).toHaveBeenLastCalledWith(table, "", expect.any(Function));
    fireEvent.change(screen.getByLabelText("Search wiki"), { target: { value: "Project" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(await screen.findByRole("button", { name: "Back to pages" })).toBeVisible();
    view.rerender(<PluginApp api={api} target={diagram} />);
    expect(await screen.findByRole("heading", { name: /^Diagram$/ })).toBeVisible();
    expect(api.resolve).toHaveBeenCalledExactlyOnceWith("diagram");
    expect(screen.getByLabelText("Space")).toHaveValue("space");
    expect(api.pages).toHaveBeenLastCalledWith("space");
    expect(screen.getByRole("button", { name: "Back to pages" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Project notes" })).toBeVisible();
  });

  it("browses and searches documents and shares page identity on open", async () => {
    const { api, page } = fixture();
    render(<PluginApp api={api} />);
    fireEvent.click(await screen.findByRole("button", { name: "Project notes" }));
    expect(await screen.findByRole("heading", { name: "Project notes" })).toBeVisible();
    expect(api.context).toHaveBeenCalledWith(page, "", expect.any(Function));
    fireEvent.change(screen.getByLabelText("Search wiki"), { target: { value: "Original" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(api.search).toHaveBeenCalledWith("Original", undefined));
  });

  it("saves with the fetched revision and epoch and reuses the operation ID after a failed response", async () => {
    const { api, page } = fixture();
    api.save.mockRejectedValueOnce(new PluginToolError("Try again", "document_busy", true));
    await edit(api);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Try again");
    expect(screen.getByLabelText("Markdown draft")).toHaveValue("My unsaved draft");
    api.document.mockResolvedValue({ ...page, revision: 5, markdown: "My unsaved draft" });
    fireEvent.click(screen.getByRole("button", { name: "Retry previous save" }));
    await screen.findByText("Document saved.");
    const input = api.save.mock.calls[0]![0];
    expect(input).toMatchObject({
      expected_revision: 4,
      expected_content_epoch: 2,
      command: { type: "replace_content", replace_content: { new_str: "My unsaved draft" } },
    });
    expect(api.save.mock.calls[1]![0]).toEqual(input);
  });

  it("preserves a stale draft until the user explicitly reconciles it with the current document", async () => {
    const { api, page } = fixture();
    api.save.mockRejectedValueOnce(new PluginToolError("The document changed", "page_changed", false));
    await edit(api);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText(/Your draft is preserved/);
    expect(screen.getByLabelText("Markdown draft")).toHaveValue("My unsaved draft");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(api.save).toHaveBeenCalledTimes(1);
    api.document.mockResolvedValue({ ...page, revision: 8, contentEpoch: 3, markdown: "Someone else’s edit" });
    fireEvent.click(screen.getByRole("button", { name: "Review current version" }));
    await screen.findByText("Someone else’s edit");
    fireEvent.click(screen.getByRole("button", { name: "I’ve reconciled my draft" }));
    expect(screen.getByLabelText("Markdown draft")).toHaveValue("My unsaved draft");
    api.document.mockResolvedValue({ ...page, revision: 9, contentEpoch: 3, markdown: "My unsaved draft" });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Document saved.");
    expect(api.save.mock.calls[1]![0]).toMatchObject({ expected_revision: 8, expected_content_epoch: 3 });
    expect(api.save.mock.calls[1]![0].operation_id).not.toBe(api.save.mock.calls[0]![0].operation_id);
  });

  it("guards navigation, can keep editing, and discards only on an explicit choice", async () => {
    const { api } = fixture();
    await edit(api);
    fireEvent.click(screen.getByRole("button", { name: "Space roots" }));
    expect(await screen.findByRole("dialog")).toBeVisible();
    expect(api.pages).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.getByLabelText("Markdown draft")).toHaveValue("My unsaved draft");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Discard and continue" }));
    await waitFor(() => expect(screen.queryByLabelText("Markdown draft")).not.toBeInTheDocument());
    expect(api.save).not.toHaveBeenCalled();
  });

  it("reloads a conflicted document only after the user chooses to discard the draft", async () => {
    const { api, page } = fixture();
    api.save.mockRejectedValue(new PluginToolError("Changed", "page_changed", false));
    await edit(api);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText(/Your draft is preserved/);
    api.document.mockResolvedValue({ ...page, revision: 8, markdown: "Current content" });
    fireEvent.click(screen.getByRole("button", { name: "Reload document" }));
    expect(screen.getByRole("button", { name: "Save and continue" })).toBeDisabled();
    expect(screen.getByLabelText("Markdown draft")).toHaveValue("My unsaved draft");
    fireEvent.click(screen.getByRole("button", { name: "Discard and continue" }));
    expect(await screen.findByText("Current content")).toBeVisible();
    expect(api.save).toHaveBeenCalledTimes(1);
  });

  it("saves before navigating and creates in the browsed parent", async () => {
    const { api } = fixture();
    await edit(api);
    fireEvent.click(screen.getByRole("button", { name: "Browse children of Project notes" }));
    fireEvent.click(await screen.findByRole("button", { name: "Save and continue" }));
    await waitFor(() => expect(api.pages).toHaveBeenCalledWith("space", "doc"));
    fireEvent.click(screen.getByRole("button", { name: "New document" }));
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "New notes" } });
    fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "New content" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(api.create).toHaveBeenCalledWith(
        expect.objectContaining({ space_id: "space", parent_id: "doc", title: "New notes", markdown: "New content" }),
      ),
    );
  });

  it.each([{ canEdit: false }, { truncated: true }, { markdown: "x".repeat(65_536) }])(
    "keeps protected or oversized documents readable without enabling edits: %j",
    async (overrides) => {
      const { api } = fixture(overrides, false);
      render(<PluginApp api={api} initialPageId="doc" />);
      expect(await screen.findByRole("button", { name: "Edit Markdown" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "New document" })).toBeDisabled();
      fireEvent.click(screen.getByRole("button", { name: /Open in NoteFlare/ }));
      expect(api.link).toHaveBeenCalledWith(document.url);
    },
  );

  it("explains rejected protected edits and preserves the draft", async () => {
    const { api } = fixture({ unknownBlockIds: ["attachment"] });
    api.save.mockRejectedValue(
      new PluginToolError("This edit would remove a protected comment anchor", "invalid_markdown", false),
    );
    await edit(api);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("protected comment anchor");
    expect(screen.getByLabelText("Markdown draft")).toHaveValue("My unsaved draft");
    expect(screen.getByRole("button", { name: /Open in NoteFlare/ })).toBeEnabled();
  });

  it("shares only selected draft text, retains it while editing, and clears it on discard", async () => {
    const { api, page } = fixture();
    await edit(api);
    expect(api.context).toHaveBeenCalledTimes(1);
    const draft = screen.getByLabelText<HTMLTextAreaElement>("Markdown draft");
    draft.setSelectionRange(3, 10);
    fireEvent.select(draft);
    await waitFor(() => expect(api.context).toHaveBeenLastCalledWith(page, "unsaved", expect.any(Function)));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(draft).toHaveValue("My unsaved draft");
    expect(api.context).toHaveBeenLastCalledWith(page, "unsaved", expect.any(Function));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Discard and continue" }));
    expect(screen.queryByLabelText("Markdown draft")).not.toBeInTheDocument();
    expect(screen.getByText("Original text")).toBeVisible();
    expect(api.context).toHaveBeenLastCalledWith(page, "", expect.any(Function));
  });

  it("reports a failed composer retry after cancelling a clean edit", async () => {
    const { api, page } = fixture();
    const updateModelContext = vi.fn<App["updateModelContext"]>().mockResolvedValue({});
    const context = pluginModelContext({
      getHostCapabilities: () => ({ updateModelContext: {} }),
      updateModelContext,
    });
    const removed = {
      type: "text",
      text: "x".repeat(5_000),
      _meta: { "noteflare/sourceItem": "removed", "openai/title": "Removed" },
    };
    const retained = {
      type: "text",
      text: "x".repeat(4_000),
      _meta: { "noteflare/sourceItem": "retained", "openai/title": "Retained" },
    };
    context.restore({ content: [removed, retained] });
    api.context.mockImplementation(context.update);
    render(<PluginApp api={api} initialPageId="doc" />);
    const budgetNotice = /Remove attachments in the composer/;
    await screen.findByText(budgetNotice);
    fireEvent.click(screen.getByRole("button", { name: "Edit Markdown" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByLabelText("Markdown draft")).not.toBeInTheDocument();
    expect(await screen.findByText(budgetNotice)).toBeVisible();
    expect(updateModelContext).not.toHaveBeenCalled();
    updateModelContext.mockRejectedValueOnce(new Error("Composer offline"));
    await act(async () => context.changed({ updateId: "user-removal", content: [retained] }));
    expect(await screen.findByText(/Chat context could not be updated/)).toBeVisible();
    expect(updateModelContext).toHaveBeenCalledExactlyOnceWith({
      content: [retained],
      structuredContent: { page: { id: page.id, title: page.title, url: page.url }, selectedText: "" },
    });
  });

  it("starts a fresh edit from the saved content after Cancel then Save and continue", async () => {
    const { api, page } = fixture();
    await edit(api);
    api.document.mockResolvedValue({ ...page, markdown: "My unsaved draft", revision: 5 });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Save and continue" }));
    await waitFor(() => expect(screen.queryByLabelText("Markdown draft")).not.toBeInTheDocument());
    expect(screen.getByText("My unsaved draft")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Edit Markdown" }));
    expect(screen.getByLabelText("Markdown draft")).toHaveValue("My unsaved draft");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("waits for a guarded write and confirmation before allowing the draft to be cancelled", async () => {
    const { api, page } = fixture();
    await edit(api);
    const write = deferred<void>();
    const refresh = deferred<PluginDocument>();
    const commit = api.save.getMockImplementation()!;
    api.save.mockImplementationOnce(async (input) => {
      await write.promise;
      return commit(input);
    });
    api.document.mockReturnValueOnce(refresh.promise);

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Save and continue" }));
    const discard = screen.getByRole("button", { name: "Discard and continue" });
    expect(discard).toBeDisabled();
    fireEvent.click(discard);
    expect(screen.getByRole("dialog")).toBeVisible();
    await act(async () => write.resolve());
    expect(api.document).toHaveBeenCalledTimes(2);
    expect(discard).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    expect(screen.getByLabelText("Markdown draft")).toHaveValue("My unsaved draft");
    await act(async () => refresh.resolve({ ...page, markdown: "My unsaved draft", revision: 5 }));

    fireEvent.click(screen.getByRole("button", { name: "Edit Markdown" }));
    fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Next edit" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(api.save).toHaveBeenLastCalledWith(expect.objectContaining({ expected_revision: 5 }));
    expect(await screen.findByText("Document saved.")).toBeVisible();
  });

  it.each(["sidebar", "host"] as const)(
    "guards a same-page request from the %s during a standalone save",
    async (entry) => {
      const { api } = fixture();
      const view = render(<PluginApp api={api} initialPageId="doc" />);
      fireEvent.click(await screen.findByRole("button", { name: "Edit Markdown" }));
      fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Submitted content" } });
      const write = deferred<void>();
      const commit = api.save.getMockImplementation()!;
      api.save.mockImplementationOnce(async (input) => {
        await write.promise;
        return commit(input);
      });

      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      if (entry === "sidebar") fireEvent.click(screen.getByRole("button", { name: "Project notes" }));
      else view.rerender(<PluginApp api={api} target={{ id: "doc", kind: "document" }} navigationRequest={1} />);
      const discard = await screen.findByRole("button", { name: "Discard and continue" });
      expect(discard).toBeDisabled();
      fireEvent.click(discard);
      expect(api.document).toHaveBeenCalledExactlyOnceWith("doc");

      await act(async () => write.resolve());
      expect(discard).toBeEnabled();
      fireEvent.click(discard);
      await waitFor(() => expect(screen.getByRole("button", { name: "Edit Markdown" })).toBeEnabled());
      expect(screen.getByText("Submitted content")).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Edit Markdown" }));
      fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Next edit" } });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      expect(api.save).toHaveBeenLastCalledWith(expect.objectContaining({ expected_revision: 5 }));
      expect(await screen.findByText("Document saved.")).toBeVisible();
    },
  );

  it.each(["return", "failed destination"] as const)(
    "waits for a detached write before reopening the page after %s",
    async (destination) => {
      const { api, page } = fixture();
      const other = { ...page, id: "other", title: "Other document", markdown: "Other content" };
      const read = api.document.getMockImplementation()!;
      api.document.mockImplementation((id) => {
        if (id === "doc") return read(id);
        return destination === "return" ? Promise.resolve(other) : Promise.reject(new Error("Page unavailable"));
      });
      const view = render(<PluginApp api={api} initialPageId="doc" />);
      fireEvent.click(await screen.findByRole("button", { name: "Edit Markdown" }));
      fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Submitted content" } });
      const write = deferred<void>();
      const commit = api.save.getMockImplementation()!;
      api.save.mockImplementationOnce(async (input) => {
        await write.promise;
        return commit(input);
      });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      view.rerender(<PluginApp api={api} initialPageId="other" />);
      const discard = await screen.findByRole("button", { name: "Discard and continue" });
      expect(discard).toBeEnabled();
      fireEvent.click(discard);
      if (destination === "return") {
        await screen.findByRole("heading", { name: "Other document" });
        view.rerender(<PluginApp api={api} initialPageId="doc" navigationRequest={1} />);
      } else {
        await screen.findByRole("alert");
      }
      expect(screen.queryByRole("alert")?.textContent ?? null).toBe(
        destination === "failed destination" ? "Page unavailable" : null,
      );
      expect(screen.getByRole("button", { name: "Edit Markdown" })).toBeDisabled();
      expect(api.document.mock.calls).toEqual([["doc"], ["other"]]);

      await act(async () => write.resolve());
      expect(await screen.findByText("Submitted content")).toBeVisible();
      expect(api.document.mock.calls).toEqual([["doc"], ["other"], ["doc"]]);
      expect(api.save).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole("button", { name: "Edit Markdown" }));
      fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Next edit" } });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      expect(api.save).toHaveBeenLastCalledWith(expect.objectContaining({ expected_revision: 5 }));
      await screen.findByText("Document saved.");
    },
  );

  it.each(["available", "failed read", "old revision"] as const)(
    "recovers an acknowledged save on discard when the next read returns %s",
    async (nextRead) => {
      const { api, page } = fixture();
      await edit(api);
      api.document.mockRejectedValueOnce(new Error("Refresh failed"));
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("Refresh failed");
      if (nextRead === "failed read") api.document.mockRejectedValueOnce(new Error("Still unavailable"));
      if (nextRead === "old revision") api.document.mockResolvedValueOnce(page);
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      fireEvent.click(screen.getByRole("button", { name: "Discard and continue" }));

      const failed = nextRead !== "available";
      if (failed) await screen.findByRole("alert");
      else await screen.findByText("My unsaved draft");
      expect(screen.queryByText(page.markdown) !== null).toBe(failed);
      expect(screen.getByRole("button", { name: "Edit Markdown" })).toHaveProperty("disabled", failed);
      if (failed) {
        fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
      }
      expect(await screen.findByText("My unsaved draft")).toBeVisible();
      expect(screen.queryByLabelText("Markdown draft")).not.toBeInTheDocument();
      expect(api.save).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole("button", { name: "Edit Markdown" }));
      fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Next edit" } });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      expect(api.save).toHaveBeenLastCalledWith(
        expect.objectContaining({ expected_revision: 5, expected_content_epoch: 2 }),
      );
      await screen.findByText("Document saved.");
    },
  );

  it("reports a rejected discarded update once on the affected document", async () => {
    const { api, page } = fixture();
    const other = { ...page, id: "other", title: "Other document" };
    const newest = { ...page, revision: 5, markdown: "Server update" };
    const view = render(<PluginApp api={api} initialPageId={page.id} />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit Markdown" }));
    fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Discard this" } });
    const write = deferred<Awaited<ReturnType<PluginApi["save"]>>>();
    api.save.mockReturnValueOnce(write.promise);
    api.document.mockImplementation(async (id) => (id === other.id ? other : newest));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    view.rerender(<PluginApp api={api} initialPageId={other.id} />);
    fireEvent.click(await screen.findByRole("button", { name: "Discard and continue" }));
    await screen.findByRole("heading", { name: other.title });
    await act(async () => write.reject(new PluginToolError("The document changed", "page_changed", false)));
    const notice = /A discarded save attempt was rejected/;
    expect(screen.queryByText(notice)).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: page.title }));
    expect(await screen.findByText(notice)).toBeVisible();
    expect(screen.getByText(newest.markdown)).toBeVisible();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Refresh" })));
    expect(screen.queryByText(notice)).not.toBeInTheDocument();
  });

  it.each(["same operation", "new operation"] as const)("scopes terminal save rejection to the %s", async (kind) => {
    const { api } = fixture();
    api.save
      .mockRejectedValueOnce(new Error("Save timed out"))
      .mockRejectedValueOnce(new PluginToolError("Invalid Markdown", "invalid_markdown", false));
    await edit(api);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Save timed out");
    const warning = /The submitted save may still complete/;
    if (kind === "new operation") {
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      fireEvent.click(screen.getByRole("button", { name: "Discard and continue" }));
      await screen.findByText(warning);
      fireEvent.click(screen.getByRole("button", { name: "Edit Markdown" }));
      fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Different input" } });
    }
    fireEvent.click(screen.getByRole("button", { name: kind === "same operation" ? "Retry previous save" : "Save" }));
    await screen.findByText("Invalid Markdown");
    const [first, second] = api.save.mock.calls;
    expect(first?.[0].operation_id === second?.[0].operation_id).toBe(kind === "same operation");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Discard and continue" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Edit Markdown" })).toBeEnabled());
    expect(screen.queryByText(warning) !== null).toBe(kind === "new operation");
  });

  it("checks the fresh version after a timed-out operation's retry conflicts", async () => {
    const { api, page } = fixture();
    api.save
      .mockRejectedValueOnce(new Error("Save timed out"))
      .mockRejectedValueOnce(new PluginToolError("The document changed", "page_changed", false));
    await edit(api);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Save timed out");
    fireEvent.click(screen.getByRole("button", { name: "Retry previous save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("The previous save could not be confirmed.");
    expect(screen.getByRole("button", { name: "Review current version" })).toBeVisible();
    expect(api.save.mock.calls[1]?.[0].operation_id).toBe(api.save.mock.calls[0]?.[0].operation_id);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Discard and continue" }));
    const warning = /The submitted save may still complete/;
    expect(await screen.findByText(warning)).toBeVisible();
    api.document.mockResolvedValueOnce({ ...page, revision: 5, markdown: "Current revision" });
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByText("Current revision")).toBeVisible();
    expect(screen.queryByText(warning)).not.toBeInTheDocument();
  });

  it.each(["unchanged first", "updated immediately"] as const)(
    "uses neutral feedback when a discarded retry conflicts and the document is %s",
    async (read) => {
      const { api, page } = fixture();
      const other = { ...page, id: "other", title: "Other document" };
      const retry = deferred<Awaited<ReturnType<PluginApi["save"]>>>();
      api.save.mockRejectedValueOnce(new Error("Save timed out")).mockReturnValueOnce(retry.promise);
      const view = render(<PluginApp api={api} initialPageId={page.id} />);
      fireEvent.click(await screen.findByRole("button", { name: "Edit Markdown" }));
      fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Original write's content" } });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await screen.findByText("Save timed out");
      fireEvent.click(screen.getByRole("button", { name: "Retry previous save" }));
      expect(api.save.mock.calls[1]?.[0]).toEqual(api.save.mock.calls[0]?.[0]);
      api.document.mockResolvedValueOnce(other);
      view.rerender(<PluginApp api={api} initialPageId={other.id} />);
      fireEvent.click(await screen.findByRole("button", { name: "Discard and continue" }));
      await screen.findByRole("heading", { name: other.title });
      await act(async () => retry.reject(new PluginToolError("The document changed", "page_changed", false)));

      const committed = { ...page, markdown: "Original write's content", revision: 5 };
      const notice = "The previous save could not be confirmed. Showing the current document.";
      const warning = /The submitted save may still complete/;
      api.document.mockResolvedValueOnce(read === "unchanged first" ? page : committed);
      fireEvent.click(screen.getByRole("button", { name: page.title }));
      await screen.findByText(read === "unchanged first" ? warning : notice);
      expect(screen.queryByText(/A discarded save attempt was rejected/)).not.toBeInTheDocument();
      expect(screen.queryByText(notice) !== null).toBe(read === "updated immediately");
      if (read === "unchanged first") {
        api.document.mockResolvedValueOnce(committed);
        fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
      }
      expect(await screen.findByText(notice)).toBeVisible();
      expect(screen.getByText(committed.markdown)).toBeVisible();
      expect(screen.queryByText(warning)).not.toBeInTheDocument();
      api.document.mockResolvedValueOnce(committed);
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Refresh" })));
      expect(screen.queryByText(notice)).not.toBeInTheDocument();
    },
  );

  it.each(["reconcile", "save"] as const)("does not resurrect a discarded save notice after %s", async (action) => {
    const { api, page } = fixture();
    const other = { ...page, id: "other", title: "Other document" };
    const retry = deferred<Awaited<ReturnType<PluginApi["save"]>>>();
    const changed = new PluginToolError("The document changed", "page_changed", false);
    api.save.mockRejectedValueOnce(new Error("Save timed out")).mockReturnValueOnce(retry.promise);
    const view = render(<PluginApp api={api} initialPageId={page.id} />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit Markdown" }));
    fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Previous draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Save timed out");
    fireEvent.click(screen.getByRole("button", { name: "Retry previous save" }));
    api.document.mockResolvedValueOnce(other);
    view.rerender(<PluginApp api={api} initialPageId={other.id} />);
    fireEvent.click(await screen.findByRole("button", { name: "Discard and continue" }));
    await screen.findByRole("heading", { name: other.title });
    await act(async () => retry.reject(changed));

    fireEvent.click(screen.getByRole("button", { name: page.title }));
    await screen.findByText(/The submitted save may still complete/);
    fireEvent.click(screen.getByRole("button", { name: "Edit Markdown" }));
    fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Successor draft" } });
    const newest = { ...page, revision: 5, markdown: action === "reconcile" ? "Newer version" : "Successor draft" };
    if (action === "reconcile") {
      api.save.mockRejectedValueOnce(changed);
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await screen.findByRole("alert");
      api.document.mockResolvedValueOnce(newest);
      fireEvent.click(screen.getByRole("button", { name: "Review current version" }));
      fireEvent.click(await screen.findByRole("button", { name: "I’ve reconciled my draft" }));
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      fireEvent.click(screen.getByRole("button", { name: "Discard and continue" }));
    } else {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await screen.findByText("Document saved.");
    }
    api.document.mockResolvedValueOnce(newest);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Refresh" })));
    expect(screen.getByText(newest.markdown)).toBeVisible();
    expect(screen.queryByText(/The previous save could not be confirmed/)).not.toBeInTheDocument();
  });

  it("unlocks navigation after a failed destination while the retained document recovers", async () => {
    const { api, page } = fixture();
    const view = render(<PluginApp api={api} initialPageId={page.id} />);
    api.save.mockRejectedValueOnce(new Error("Save timed out"));
    fireEvent.click(await screen.findByRole("button", { name: "Edit Markdown" }));
    fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "First save" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Save timed out");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Discard and continue" }));
    const warning = /The submitted save may still complete/;
    const refresh = /Refresh the document before editing/;
    await screen.findByText(warning);

    const write = deferred<Awaited<ReturnType<PluginApi["save"]>>>();
    const failed = deferred<PluginDocument>();
    const other = { ...page, id: "other", title: "New destination" };
    api.save.mockReturnValueOnce(write.promise);
    api.document.mockImplementation((id) => (id === "missing" ? failed.promise : Promise.resolve(other)));
    fireEvent.click(screen.getByRole("button", { name: "Edit Markdown" }));
    fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Second save" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    view.rerender(<PluginApp api={api} initialPageId="missing" />);
    fireEvent.click(await screen.findByRole("button", { name: "Discard and continue" }));
    expect(screen.queryByText(warning)).not.toBeInTheDocument();
    expect(screen.queryByText(refresh)).not.toBeInTheDocument();
    await act(async () => failed.reject(new Error("Destination failed")));
    expect(screen.getByRole("alert")).toHaveTextContent("Destination failed");
    expect(screen.getByText(warning)).toBeVisible();
    expect(screen.getByText(refresh)).toBeVisible();
    expect(screen.getByRole("button", { name: "Space roots" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Edit Markdown" })).toBeDisabled();

    view.rerender(<PluginApp api={api} initialPageId={other.id} />);
    await screen.findByRole("heading", { name: other.title });
    await act(async () => write.resolve({ ...page, revision: 5, operationId: "second" }));
    expect(screen.getByRole("heading", { name: other.title })).toBeVisible();
    expect(screen.queryByText(warning)).not.toBeInTheDocument();
    expect(api.document.mock.calls).toEqual([[page.id], [page.id], ["missing"], [other.id]]);
  });

  it.each(["unchanged", "committed", "read failed"] as const)(
    "checks a timed-out save on discard without replaying it (%s)",
    async (outcome) => {
      const { api } = fixture();
      await edit(api);
      const committed = outcome === "committed";
      const commit = api.save.getMockImplementation()!;
      api.save.mockImplementationOnce(async (input) => {
        if (committed) await commit(input);
        throw new Error("Save timed out");
      });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("Save timed out");
      if (outcome === "read failed") api.document.mockRejectedValueOnce(new Error("Cannot check the saved version"));
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      fireEvent.click(screen.getByRole("button", { name: "Discard and continue" }));
      const editButton = await screen.findByRole("button", { name: "Edit Markdown" });
      const warning = /The submitted save may still complete/;
      const failed = outcome === "read failed";
      if (failed) await screen.findByRole("alert");
      await waitFor(() => expect(editButton).toHaveProperty("disabled", failed));
      expect(screen.queryByRole("alert")?.textContent ?? null).toBe(failed ? "Cannot check the saved version" : null);
      expect(screen.queryByText(warning) !== null).toBe(!committed);
      if (failed) {
        fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
      }
      await waitFor(() => expect(editButton).toBeEnabled());
      expect(screen.queryByText(warning) !== null).toBe(!committed);
      expect(screen.getByText(committed ? "My unsaved draft" : "Original text")).toBeVisible();
      expect(api.save).toHaveBeenCalledTimes(1);
      fireEvent.click(editButton);
      fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Next edit" } });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      expect(api.save).toHaveBeenLastCalledWith(
        expect.objectContaining({ expected_revision: committed ? 5 : 4, expected_content_epoch: 2 }),
      );
      await screen.findByText("Document saved.");
      expect(screen.queryByText(warning)).not.toBeInTheDocument();
    },
  );

  it("can dismiss a timed-out creation warning even after a later successful create", async () => {
    const { api } = fixture();
    render(<PluginApp api={api} />);
    await beginCreate();
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "New notes" } });
    api.create.mockRejectedValueOnce(new Error("Creation timed out"));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Creation timed out");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Discard and continue" }));
    const warning = /The submitted creation may still complete/;
    expect(screen.getByText(warning)).toBeVisible();
    expect(screen.queryByLabelText("Title")).not.toBeInTheDocument();
    expect(api.create).toHaveBeenCalledTimes(1);
    await createDraft("Another document");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Document saved.");
    expect(screen.getByText(warning)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss creation warning" }));
    expect(screen.queryByText(warning)).not.toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Refresh" })));
    expect(screen.queryByText(warning)).not.toBeInTheDocument();
  });

  it("clears the discarded draft's save error when cancelling", async () => {
    const { api } = fixture();
    api.save.mockRejectedValueOnce(new PluginToolError("Invalid Markdown", "invalid_markdown", false));
    await edit(api);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Invalid Markdown");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Invalid Markdown");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Discard and continue" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByText("Original text")).toBeVisible();
  });

  it("avoids publishing unchanged context on Cancel and sending the same saved page twice", async () => {
    const { api } = fixture();
    const updateModelContext = vi.fn<App["updateModelContext"]>().mockResolvedValue({});
    const context = pluginModelContext({
      getHostCapabilities: () => ({ updateModelContext: {} }),
      updateModelContext,
    });
    context.restore({
      content: [
        { type: "text", text: "Attached row", _meta: { "noteflare/sourceItem": "row", "openai/title": "Row" } },
      ],
    });
    api.context.mockImplementation(context.update);
    render(<PluginApp api={api} initialPageId="doc" />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit Markdown" }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Cancel" })));
    expect(updateModelContext).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Edit Markdown" }));
    const draft = screen.getByLabelText<HTMLTextAreaElement>("Markdown draft");
    fireEvent.change(draft, { target: { value: "New draft" } });
    draft.setSelectionRange(0, 3);
    await act(async () => fireEvent.select(draft));
    expect(updateModelContext.mock.lastCall?.[0].structuredContent?.selectedText).toBe("New");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save and continue" })));
    expect(screen.getByText("Document saved.")).toBeVisible();
    expect(updateModelContext).toHaveBeenCalledTimes(3);
    expect(updateModelContext.mock.lastCall?.[0].structuredContent?.selectedText).toBe("");
  });

  it.each(["Discard and continue", "Save and continue"])(
    "shares the resulting page when cancelling a creation with %s",
    async (choice) => {
      const { api, page } = fixture();
      render(<PluginApp api={api} />);
      await beginCreate();
      fireEvent.change(screen.getByLabelText("Title"), { target: { value: "New notes" } });
      fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "New content" } });
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      api.context.mockClear();
      fireEvent.click(screen.getByRole("button", { name: choice }));
      await waitFor(() => expect(screen.queryByLabelText("Markdown draft")).not.toBeInTheDocument());
      const saved = choice === "Save and continue";
      expect(screen.getByRole("heading", { name: saved ? "New notes" : "Your wiki, beside your chat" })).toBeVisible();
      expect(api.context).toHaveBeenLastCalledWith(
        saved ? { ...page, title: "New notes", markdown: "New content", revision: 1, contentEpoch: 1 } : null,
        "",
        expect.any(Function),
      );
    },
  );

  it("ignores an older host response after the current page has an unsaved draft", async () => {
    const { api, page } = fixture();
    const view = render(<PluginApp api={api} initialPageId="doc" />);
    await screen.findByRole("button", { name: "Edit Markdown" });
    const earlier = deferred<PluginDocument>();
    const later = { ...page, id: "later", title: "Later document", markdown: "Later content" };
    api.document.mockImplementation((id: string) => (id === "earlier" ? earlier.promise : Promise.resolve(later)));
    view.rerender(<PluginApp api={api} initialPageId="earlier" />);
    await waitFor(() => expect(api.document).toHaveBeenCalledWith("earlier"));
    view.rerender(<PluginApp api={api} initialPageId="later" />);
    await screen.findByRole("heading", { name: "Later document" });
    fireEvent.click(screen.getByRole("button", { name: "Edit Markdown" }));
    fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Unsaved on Later" } });
    await act(async () => earlier.resolve({ ...page, id: "earlier", title: "Earlier document" }));
    expect(screen.getByLabelText("Markdown draft")).toHaveValue("Unsaved on Later");
    expect(screen.getByRole("heading", { name: "Later document" })).toBeVisible();
    expect(api.context).toHaveBeenLastCalledWith(later, "", expect.any(Function));
  });

  it.each(["success", "failure"])("keeps the latest host request busy after an older %s", async (outcome) => {
    const { api, page } = fixture();
    const view = render(<PluginApp api={api} initialPageId="doc" />);
    await screen.findByRole("button", { name: "Edit Markdown" });
    const earlier = deferred<PluginDocument>();
    const later = deferred<PluginDocument>();
    api.document.mockImplementation((id: string) => (id === "earlier" ? earlier.promise : later.promise));
    view.rerender(<PluginApp api={api} initialPageId="earlier" />);
    view.rerender(<PluginApp api={api} initialPageId="later" />);
    await act(async () => {
      if (outcome === "success") earlier.resolve({ ...page, id: "earlier", title: "Earlier document" });
      else earlier.reject(new Error("Old request failed"));
    });
    expect(screen.getByRole("button", { name: "Edit Markdown" })).toBeDisabled();
    expect(screen.getByText("Loading NoteFlare…")).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(api.context).toHaveBeenCalledTimes(1);
    await act(async () => later.resolve({ ...page, id: "later", title: "Latest document" }));
    expect(screen.getByRole("heading", { name: "Latest document" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Edit Markdown" })).toBeEnabled();
  });

  it("keeps the current context when a superseded page load fails", async () => {
    const { api, page } = fixture();
    const view = render(<PluginApp api={api} initialPageId="doc" />);
    await screen.findByRole("button", { name: "Edit Markdown" });
    const earlier = deferred<PluginDocument>();
    api.document.mockImplementation((id: string) =>
      id === "earlier" ? earlier.promise : Promise.resolve({ ...page, id: "later", title: "Latest document" }),
    );
    view.rerender(<PluginApp api={api} initialPageId="earlier" />);
    view.rerender(<PluginApp api={api} initialPageId="later" />);
    await screen.findByRole("heading", { name: "Latest document" });
    const currentContext = api.context.mock.lastCall;
    const contextCalls = api.context.mock.calls.length;
    await act(async () => earlier.reject(new Error("Old request failed")));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit Markdown" })).toBeEnabled();
    expect(api.context).toHaveBeenCalledTimes(contextCalls);
    expect(api.context.mock.lastCall).toBe(currentContext);
  });

  it("uses the latest host page when the spaces bootstrap finishes", async () => {
    const { api, page } = fixture();
    const spaces = deferred<PluginSpaces>();
    const available = await api.spaces();
    api.spaces.mockReturnValue(spaces.promise);
    api.document.mockResolvedValue({ ...page, id: "latest", title: "Latest document" });
    const view = render(<PluginApp api={api} initialPageId="earlier" />);
    view.rerender(<PluginApp api={api} initialPageId="latest" />);
    await act(async () => spaces.resolve(available));
    await screen.findByRole("heading", { name: "Latest document" });
    expect(api.document).toHaveBeenCalledExactlyOnceWith("latest");
    expect(api.context).toHaveBeenCalledExactlyOnceWith(
      { ...page, id: "latest", title: "Latest document" },
      "",
      expect.any(Function),
    );
  });

  it("supersedes a pending initial document with the latest host page", async () => {
    const { api, page } = fixture();
    const earlier = deferred<PluginDocument>();
    api.document.mockImplementation((id: string) =>
      id === "earlier" ? earlier.promise : Promise.resolve({ ...page, id: "latest", title: "Latest document" }),
    );
    const view = render(<PluginApp api={api} initialPageId="earlier" />);
    await waitFor(() => expect(api.document).toHaveBeenCalledWith("earlier"));
    view.rerender(<PluginApp api={api} initialPageId="latest" />);
    await screen.findByRole("heading", { name: "Latest document" });
    await act(async () => earlier.resolve({ ...page, id: "earlier", title: "Earlier document" }));
    expect(screen.getByRole("heading", { name: "Latest document" })).toBeVisible();
    expect(api.context).toHaveBeenCalledTimes(1);
  });

  it("supersedes the bootstrap listing without losing the latest document or navigation", async () => {
    const { api, page } = fixture();
    const earlier = deferred<Awaited<ReturnType<PluginApi["pages"]>>>();
    api.pages.mockReturnValueOnce(earlier.promise);
    const view = render(<PluginApp api={api} />);
    await waitFor(() => expect(api.pages).toHaveBeenCalledWith("space", undefined));
    api.document.mockResolvedValue({ ...page, id: "latest", title: "Latest document" });
    view.rerender(<PluginApp api={api} initialPageId="latest" />);
    await screen.findByRole("heading", { name: "Latest document" });
    await act(async () => earlier.resolve({ pages: [], nextCursor: null }));
    expect(screen.getByRole("heading", { name: "Latest document" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Project notes" })).toBeVisible();
    expect(api.context).toHaveBeenCalledTimes(1);
  });

  it("supersedes a pending local browse with host navigation", async () => {
    const { api, page } = fixture();
    const view = render(<PluginApp api={api} initialPageId="doc" />);
    await screen.findByRole("button", { name: "Edit Markdown" });
    const children = deferred<Awaited<ReturnType<PluginApi["pages"]>>>();
    api.pages.mockReturnValue(children.promise);
    fireEvent.click(screen.getByRole("button", { name: "Browse children of Project notes" }));
    api.document.mockResolvedValue({ ...page, id: "latest", title: "Latest document" });
    view.rerender(<PluginApp api={api} initialPageId="latest" />);
    await screen.findByRole("heading", { name: "Latest document" });
    fireEvent.click(screen.getByRole("button", { name: "Edit Markdown" }));
    fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Keep this draft" } });
    await act(async () => children.resolve({ pages: [], nextCursor: null }));
    expect(screen.getByLabelText("Markdown draft")).toHaveValue("Keep this draft");
    expect(api.context).toHaveBeenCalledTimes(2);
  });

  it("supersedes a pending local open with host navigation", async () => {
    const { api, page } = fixture();
    const view = render(<PluginApp api={api} />);
    const earlier = deferred<PluginDocument>();
    api.document.mockReturnValueOnce(earlier.promise);
    fireEvent.click(await screen.findByRole("button", { name: "Project notes" }));
    api.document.mockResolvedValue({ ...page, id: "latest", title: "Latest document" });
    view.rerender(<PluginApp api={api} initialPageId="latest" />);
    await screen.findByRole("heading", { name: "Latest document" });
    await act(async () => earlier.resolve(page));
    expect(screen.getByRole("heading", { name: "Latest document" })).toBeVisible();
    expect(api.context.mock.calls.some(([shared]) => shared?.id === "doc")).toBe(false);
  });

  it("retains the dirty draft when host navigation is declined", async () => {
    const { api } = fixture();
    const view = render(<PluginApp api={api} initialPageId="doc" />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit Markdown" }));
    fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Keep this draft" } });
    view.rerender(<PluginApp api={api} initialPageId="latest" />);
    fireEvent.click(await screen.findByRole("button", { name: "Keep editing" }));
    expect(screen.getByLabelText("Markdown draft")).toHaveValue("Keep this draft");
    expect(api.document).toHaveBeenCalledExactlyOnceWith("doc");
  });

  it("retains the operation ID when host navigation interrupts an uncertain save", async () => {
    const { api, page } = fixture();
    const view = render(<PluginApp api={api} initialPageId="doc" />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit Markdown" }));
    fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Keep this draft" } });
    const write = deferred<Awaited<ReturnType<PluginApi["save"]>>>();
    api.save.mockReturnValueOnce(write.promise);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    view.rerender(<PluginApp api={api} initialPageId="latest" />);
    await screen.findByRole("dialog");
    await act(async () => write.reject(new Error("The save outcome is unknown.")));
    expect(screen.getByLabelText("Markdown draft")).toHaveValue("Keep this draft");
    expect(api.document).toHaveBeenCalledExactlyOnceWith("doc");
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    api.document.mockResolvedValue({ ...page, markdown: "Keep this draft", revision: 5 });
    fireEvent.click(screen.getByRole("button", { name: "Retry previous save" }));
    await screen.findByText("Document saved.");
    expect(api.save.mock.calls[1]![0]).toEqual(api.save.mock.calls[0]![0]);
  });

  it("records an interrupted create, preserves newer typing, and updates the created page next", async () => {
    const { api, page } = fixture();
    const write = deferred<Awaited<ReturnType<PluginApi["create"]>>>();
    api.create.mockReturnValueOnce(write.promise);
    const view = render(<PluginApp api={api} />);
    await beginCreate();
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Created notes" } });
    fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Submitted text" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    view.rerender(<PluginApp api={api} initialPageId="latest" />);
    expect(await screen.findByText(/cannot undo a save/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Save and continue" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.getByLabelText("Title")).toBeDisabled();
    expect(screen.getByLabelText("Markdown draft")).toBeEnabled();
    fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Newer text" } });
    fireEvent.click(screen.getByRole("button", { name: "Retry previous save" }));
    expect(api.create).toHaveBeenCalledTimes(1);
    api.document.mockResolvedValue({
      ...page,
      id: "created",
      title: "Created notes",
      markdown: "Submitted text",
      revision: 1,
      contentEpoch: 1,
    });
    await act(async () =>
      write.resolve({ id: "created", title: "Created notes", url: page.url, revision: 1, operationId: "create" }),
    );
    await screen.findByText("Previous save confirmed. Your newer changes are still unsaved.");
    expect(screen.getByLabelText("Markdown draft")).toHaveValue("Newer text");
    expect(screen.queryByLabelText("Title")).not.toBeInTheDocument();
    api.document.mockResolvedValue({
      ...page,
      id: "created",
      title: "Created notes",
      markdown: "Newer text",
      revision: 2,
      contentEpoch: 1,
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Document saved.");
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.save).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ page_id: "created", expected_revision: 1, expected_content_epoch: 1 }),
    );
    expect(api.document.mock.calls.some(([id]) => id === "latest")).toBe(false);
  });

  it("keeps newer text and uses the acknowledged revision after host navigation interrupts an update", async () => {
    const { api, page } = fixture();
    const write = deferred<Awaited<ReturnType<PluginApi["save"]>>>();
    const view = render(<PluginApp api={api} initialPageId="doc" />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit Markdown" }));
    fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Submitted text" } });
    api.save.mockReturnValueOnce(write.promise);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    view.rerender(<PluginApp api={api} initialPageId="latest" />);
    fireEvent.click(await screen.findByRole("button", { name: "Keep editing" }));
    fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Newer text" } });
    api.document.mockResolvedValue({ ...page, markdown: "Submitted text", revision: 5 });
    await act(async () =>
      write.resolve({ id: page.id, title: page.title, url: page.url, revision: 5, operationId: "update" }),
    );
    await screen.findByText("Previous save confirmed. Your newer changes are still unsaved.");
    expect(screen.getByLabelText("Markdown draft")).toHaveValue("Newer text");
    api.document.mockResolvedValue({ ...page, markdown: "Newer text", revision: 6 });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Document saved.");
    expect(api.save.mock.calls[1]![0]).toMatchObject({
      expected_revision: 5,
      expected_content_epoch: 2,
      command: { replace_content: { new_str: "Newer text" } },
    });
  });

  it.each(["create", "update"] as const)(
    "retries an uncertain %s with the original input despite newer edits",
    async (kind) => {
      const { api, page } = fixture();
      if (kind === "create") {
        render(<PluginApp api={api} />);
        await beginCreate();
        fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Created notes" } });
        api.create.mockRejectedValueOnce(new PluginToolError("Outcome unknown", "page_create_unknown", false));
      } else {
        await edit(api);
        api.save.mockRejectedValueOnce(new PluginToolError("Outcome unknown", "mcp_access_denied", false));
      }
      fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Submitted text" } });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await screen.findByText("Outcome unknown");
      expect(screen.queryByLabelText("Title")?.hasAttribute("disabled") ?? false).toBe(kind === "create");
      fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Newer text" } });
      fireEvent.click(screen.getByRole("button", { name: "Retry previous save" }));
      await screen.findByText("Previous save confirmed. Your newer changes are still unsaved.");
      expect(screen.getByLabelText("Markdown draft")).toHaveValue("Newer text");
      const calls = kind === "create" ? api.create.mock.calls : api.save.mock.calls;
      expect(calls).toHaveLength(2);
      expect(calls[1]![0]).toEqual(calls[0]![0]);
      expect(kind === "create" ? api.save : api.create).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
      expect(api.context).toHaveBeenLastCalledWith(expect.objectContaining({ id: page.id }), "", expect.any(Function));
    },
  );

  it.each(["create", "update"] as const)("retries only the fetch after an acknowledged %s", async (kind) => {
    const { api } = fixture();
    if (kind === "create") {
      render(<PluginApp api={api} />);
      await beginCreate();
      fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Created notes" } });
      fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Submitted text" } });
    } else await edit(api);
    api.document.mockRejectedValueOnce(new Error("Refresh failed"));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Refresh failed");
    expect(screen.queryByLabelText("Title")?.hasAttribute("disabled") ?? false).toBe(kind === "create");
    fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Newer text" } });
    fireEvent.click(screen.getByRole("button", { name: "Refresh saved document" }));
    await screen.findByText("Previous save confirmed. Your newer changes are still unsaved.");
    expect(kind === "create" ? api.create : api.save).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText("Markdown draft")).toHaveValue("Newer text");
  });

  it("does not continue navigation after confirming an older save while newer text remains unsaved", async () => {
    const { api } = fixture();
    api.save.mockRejectedValueOnce(new Error("Unknown outcome"));
    await edit(api);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Unknown outcome");
    fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Newer text" } });
    fireEvent.click(screen.getByRole("button", { name: "Space roots" }));
    fireEvent.click(await screen.findByRole("button", { name: "Save and continue" }));
    await screen.findByText("Previous save confirmed. Your newer changes are still unsaved.");
    expect(screen.getByRole("dialog")).toBeVisible();
    expect(screen.getByLabelText("Markdown draft")).toHaveValue("Newer text");
    expect(api.pages).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Discard and continue" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Save and continue" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Save and continue" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(await screen.findByRole("button", { name: "Project notes" })).toBeVisible();
    expect(api.pages).toHaveBeenCalledTimes(2);
    expect(api.save).toHaveBeenCalledTimes(3);
    expect(api.save.mock.calls[2]![0]).toMatchObject({
      expected_revision: 5,
      command: { replace_content: { new_str: "Newer text" } },
    });
  });

  it.each([
    { revision: 6, contentEpoch: 2 },
    { revision: 5, contentEpoch: 3 },
  ])("requires reconciliation when a save refresh finds remote changes: %j", async (version) => {
    const { api, page } = fixture();
    await edit(api);
    api.document.mockResolvedValue({ ...page, ...version, markdown: "Remote text" });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText(/the document changed again/);
    expect(screen.getByLabelText("Markdown draft")).toHaveValue("My unsaved draft");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(screen.getByText("Remote text")).toBeVisible();
    expect(api.save).toHaveBeenCalledTimes(1);
  });

  it("requires reconciliation when a created page was reset before its acknowledged refresh", async () => {
    const { api, page } = fixture();
    render(<PluginApp api={api} />);
    await beginCreate();
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Created notes" } });
    fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "My new text" } });
    api.document.mockResolvedValue({ ...page, revision: 1, contentEpoch: 2, markdown: "Reset text" });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText(/the document changed again/);
    expect(screen.getByLabelText("Markdown draft")).toHaveValue("My new text");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(api.create).toHaveBeenCalledTimes(1);
  });

  it("adopts canonical saved Markdown when no newer edits were made", async () => {
    const { api, page } = fixture();
    await edit(api);
    api.document.mockResolvedValue({ ...page, revision: 5, markdown: "Canonical Markdown\n" });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Document saved.");
    fireEvent.click(screen.getByRole("button", { name: "Edit Markdown" }));
    expect(screen.getByLabelText("Markdown draft")).toHaveValue("Canonical Markdown\n");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it.each(["success", "rejection", "timeout"])("isolates an abandoned create after a late %s", async (outcome) => {
    const { api, page } = fixture();
    const write = deferred<Awaited<ReturnType<PluginApi["create"]>>>();
    api.create.mockReturnValueOnce(write.promise);
    const view = render(<PluginApp api={api} />);
    await beginCreate();
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Abandoned" } });
    fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Submitted text" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    api.document.mockResolvedValue({ ...page, id: "latest", title: "Latest document" });
    view.rerender(<PluginApp api={api} initialPageId="latest" />);
    fireEvent.click(await screen.findByRole("button", { name: "Discard and continue" }));
    await screen.findByRole("heading", { name: "Latest document" });
    const warning = /The submitted creation may still complete/;
    expect(screen.getByText(warning)).toBeVisible();
    const contexts = api.context.mock.calls.length;
    const listings = api.pages.mock.calls.length;
    await act(async () => {
      if (outcome === "success")
        write.resolve({ id: "abandoned", title: "Abandoned", url: page.url, revision: 1, operationId: "create" });
      else if (outcome === "rejection")
        write.reject(new PluginToolError("Invalid Markdown", "invalid_markdown", false));
      else write.reject(new Error("Abandoned error"));
    });
    expect(screen.getByRole("heading", { name: "Latest document" })).toBeVisible();
    expect(api.document).toHaveBeenCalledExactlyOnceWith("latest");
    expect(api.context).toHaveBeenCalledTimes(contexts);
    expect(api.pages).toHaveBeenCalledTimes(listings + Number(outcome === "success"));
    expect(screen.queryByText(warning) !== null).toBe(outcome === "timeout");
    expect(screen.queryByRole("button", { name: "Abandoned" }) !== null).toBe(outcome === "success");
    const confirmation = screen.queryByRole("button", { name: "Dismiss creation confirmation for Abandoned" });
    const rejection = screen.queryByRole("button", { name: "Dismiss creation failure for Abandoned" });
    expect(confirmation !== null).toBe(outcome === "success");
    expect(rejection !== null).toBe(outcome === "rejection");
    expect(screen.queryByText("Couldn’t create “Abandoned”.", { selector: "output span" }) !== null).toBe(
      outcome === "rejection",
    );
    if (rejection) fireEvent.click(rejection);
    expect(rejection).not.toBeInTheDocument();
    if (confirmation) fireEvent.click(confirmation);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText("Document saved.")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Open document Abandoned" })).not.toBeInTheDocument();
  });

  it("announces a late create after dismissal in another folder and opens it through the draft guard", async () => {
    const { api, page } = fixture();
    const other = { ...page, id: "other", spaceId: "elsewhere", title: "Other document" };
    const created = { ...page, id: "late", title: "Late-created notes", contentEpoch: 1, revision: 1 };
    api.spaces.mockResolvedValue({
      workspace: { id: "wiki", name: "Test wiki" },
      scopes: ["pages:read", "pages:write"],
      spaces: [
        { id: page.spaceId, name: "Private test", canEdit: true },
        { id: other.spaceId, name: "Elsewhere", canEdit: true },
      ],
    });
    api.pages.mockImplementation(async (space) => ({
      pages: [{ ...(space === other.spaceId ? other : page), kind: "document" }],
      nextCursor: null,
    }));
    api.document.mockImplementation(async (id) => (id === created.id ? created : other));
    const write = deferred<Awaited<ReturnType<PluginApi["create"]>>>();
    api.create.mockReturnValueOnce(write.promise);
    const view = render(<PluginApp api={api} />);
    await createDraft(created.title);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    view.rerender(<PluginApp api={api} initialPageId={other.id} />);
    fireEvent.click(await screen.findByRole("button", { name: "Discard and continue" }));
    await screen.findByRole("heading", { name: other.title });
    const warning = /The submitted creation may still complete/;
    expect(screen.getByText(warning)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss creation warning" }));
    expect(screen.queryByText(warning)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Edit Markdown" }));
    fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Active draft" } });
    await act(async () => write.resolve({ ...created, operationId: api.create.mock.calls[0]![0].operation_id }));
    const open = screen.getByRole("button", { name: `Open document ${created.title}` });
    expect(screen.queryByRole("navigation", { name: "Recently created" })).not.toBeInTheDocument();
    expect(screen.getByLabelText("Markdown draft")).toHaveValue("Active draft");
    expect(api.document).toHaveBeenCalledExactlyOnceWith(other.id);

    fireEvent.click(open);
    fireEvent.click(await screen.findByRole("button", { name: "Keep editing" }));
    expect(open).toBeVisible();
    expect(screen.getByLabelText("Markdown draft")).toHaveValue("Active draft");
    fireEvent.click(open);
    fireEvent.click(await screen.findByRole("button", { name: "Discard and continue" }));
    expect(await screen.findByRole("heading", { name: created.title })).toBeVisible();
    expect(open).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: created.title })).toBeVisible();
    expect(api.document).toHaveBeenLastCalledWith(created.id);
  });

  it("announces a late creation after the active draft dialog closes", async () => {
    const { api, page } = fixture();
    const created = { ...page, id: "late", title: "Late notes", contentEpoch: 1, revision: 1 };
    const write = deferred<Awaited<ReturnType<PluginApi["create"]>>>();
    api.create.mockReturnValueOnce(write.promise);
    render(<PluginApp api={api} />);
    await createDraft(created.title);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Discard and continue" }));

    await createDraft("Active draft");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await act(async () => write.resolve({ ...created, operationId: api.create.mock.calls[0]![0].operation_id }));
    expect(screen.queryByText("Created Late notes.", { selector: "output span" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.getByText("Created Late notes.", { selector: "output span" })).toBeInTheDocument();
    expect(screen.getByLabelText("Title")).toHaveValue("Active draft");
  });

  it("ignores the saved-page refresh when its draft session was discarded", async () => {
    const { api, page } = fixture();
    await edit(api);
    const refresh = deferred<PluginDocument>();
    api.document.mockReturnValueOnce(refresh.promise);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.document).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Space roots" }));
    const discard = await screen.findByRole("button", { name: "Discard and continue" });
    expect(discard).toBeEnabled();
    fireEvent.click(discard);
    await screen.findByRole("heading", { name: "Your wiki, beside your chat" });
    const contexts = api.context.mock.calls.length;
    await act(async () => refresh.resolve({ ...page, revision: 5, markdown: "My unsaved draft" }));
    expect(screen.getByRole("heading", { name: "Your wiki, beside your chat" })).toBeVisible();
    expect(api.context).toHaveBeenCalledTimes(contexts);
    expect(screen.queryByText("Document saved.")).not.toBeInTheDocument();
  });

  it("invalidates an old save session when the API is replaced", async () => {
    const { api, page } = fixture();
    const replacement = fixture({ id: "replacement", title: "Replacement document" }).api;
    const view = render(<PluginApp api={api} initialPageId="doc" />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit Markdown" }));
    fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Old draft" } });
    const write = deferred<Awaited<ReturnType<PluginApi["save"]>>>();
    api.save.mockReturnValueOnce(write.promise);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    view.rerender(<PluginApp api={replacement} initialPageId="replacement" />);
    await screen.findByRole("heading", { name: "Replacement document" });
    await act(async () =>
      write.resolve({ id: page.id, title: page.title, url: page.url, revision: 5, operationId: "old" }),
    );
    expect(screen.getByRole("heading", { name: "Replacement document" })).toBeVisible();
    expect(api.document).toHaveBeenCalledExactlyOnceWith("doc");
    expect(api.context).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Document saved.")).not.toBeInTheDocument();
  });

  it("releases a definitely rejected create so its title and content can be corrected", async () => {
    const { api } = fixture();
    api.create.mockRejectedValueOnce(new PluginToolError("Invalid content", "invalid_markdown", false));
    render(<PluginApp api={api} />);
    await beginCreate();
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "First title" } });
    fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Invalid draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Invalid content");
    expect(screen.getByLabelText("Title")).toBeEnabled();
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Corrected title" } });
    fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Corrected draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Document saved.");
    expect(api.create.mock.calls[1]![0].operation_id).not.toBe(api.create.mock.calls[0]![0].operation_id);
    expect(api.create.mock.calls[1]![0]).toMatchObject({ title: "Corrected title", markdown: "Corrected draft" });
  });

  it.each([false, true])("starts a fresh create after staging expires, with newer edits: %s", async (edited) => {
    const { api, page } = fixture();
    const expiry = deferred<Awaited<ReturnType<PluginApi["create"]>>>();
    api.pages.mockResolvedValue({
      pages: [{ ...page, id: "parent", title: "Parent notes", kind: "document" }],
      nextCursor: null,
    });
    api.create
      .mockRejectedValueOnce(new Error("Network interrupted after staging"))
      .mockReturnValueOnce(expiry.promise);
    render(<PluginApp api={api} />);
    fireEvent.click(await screen.findByRole("button", { name: "Browse children of Parent notes" }));
    await beginCreate();
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Recovered notes" } });
    fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Submitted text" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Network interrupted after staging");
    expect(screen.getByLabelText("Title")).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Retry previous save" }));
    expect(api.create.mock.calls[1]![0]).toEqual(api.create.mock.calls[0]![0]);
    if (edited) fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Typed during retry" } });
    await act(async () =>
      expiry.reject(
        new PluginToolError("Staged page creation expired. Start a new operation.", "page_creation_expired", false),
      ),
    );
    await screen.findByText("Staged page creation expired. Start a new operation.");
    expect(screen.getByLabelText("Title")).toBeEnabled();
    expect(screen.getByLabelText("Title")).toHaveValue("Recovered notes");
    expect(screen.getByLabelText("Markdown draft")).toHaveValue(edited ? "Typed during retry" : "Submitted text");
    if (edited) {
      fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Revised notes" } });
      fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Revised text" } });
    }
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Document saved.");
    expect(api.create).toHaveBeenCalledTimes(3);
    expect(api.create.mock.calls[2]![0]).toEqual({
      space_id: "space",
      parent_id: "parent",
      title: edited ? "Revised notes" : "Recovered notes",
      markdown: edited ? "Revised text" : "Submitted text",
      operation_id: expect.any(String),
    });
    expect(api.create.mock.calls[2]![0].operation_id).not.toBe(api.create.mock.calls[0]![0].operation_id);
    expect(screen.queryByLabelText("Title")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Edit Markdown" }));
    fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Follow-up edit" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Document saved.");
    expect(api.create).toHaveBeenCalledTimes(3);
    expect(api.save).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        page_id: page.id,
        expected_revision: 1,
        expected_content_epoch: 1,
        command: { type: "replace_content", replace_content: { new_str: "Follow-up edit" } },
      }),
    );
  });

  it("does not release a successor create when an abandoned create expires", async () => {
    const { api } = fixture();
    const expiry = deferred<Awaited<ReturnType<PluginApi["create"]>>>();
    api.create.mockReturnValueOnce(expiry.promise).mockRejectedValueOnce(new Error("Successor outcome unknown"));
    render(<PluginApp api={api} />);
    await beginCreate();
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Abandoned notes" } });
    fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Abandoned text" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    fireEvent.click(screen.getByRole("button", { name: "New document" }));
    fireEvent.click(await screen.findByRole("button", { name: "Discard and continue" }));
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Successor notes" } });
    fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Successor text" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Successor outcome unknown");
    await act(async () =>
      expiry.reject(new PluginToolError("Abandoned create expired", "page_creation_expired", false)),
    );
    expect(screen.getByRole("alert")).toHaveTextContent("Successor outcome unknown");
    expect(screen.getByLabelText("Title")).toHaveValue("Successor notes");
    expect(screen.getByLabelText("Title")).toBeDisabled();
    expect(screen.getByLabelText("Markdown draft")).toHaveValue("Successor text");
    fireEvent.click(screen.getByRole("button", { name: "Retry previous save" }));
    await screen.findByText("Document saved.");
    expect(api.create.mock.calls[2]![0]).toEqual(api.create.mock.calls[1]![0]);
  });

  it("retains an acknowledged create when its refresh reports staging expiry", async () => {
    const { api } = fixture();
    render(<PluginApp api={api} />);
    await beginCreate();
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Acknowledged notes" } });
    fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Submitted text" } });
    api.document.mockRejectedValueOnce(new PluginToolError("Refresh reported expiry", "page_creation_expired", false));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Refresh reported expiry");
    expect(screen.getByLabelText("Title")).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Newer text" } });
    fireEvent.click(screen.getByRole("button", { name: "Refresh saved document" }));
    await screen.findByText("Previous save confirmed. Your newer changes are still unsaved.");
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.document).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText("Markdown draft")).toHaveValue("Newer text");
  });

  it("does not treat staging expiry as a definite update rejection", async () => {
    const { api } = fixture();
    api.save.mockRejectedValueOnce(new PluginToolError("Update reported expiry", "page_creation_expired", false));
    await edit(api);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Update reported expiry");
    fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Newer text" } });
    fireEvent.click(screen.getByRole("button", { name: "Retry previous save" }));
    await screen.findByText("Previous save confirmed. Your newer changes are still unsaved.");
    expect(api.save.mock.calls[1]![0]).toEqual(api.save.mock.calls[0]![0]);
    expect(screen.getByLabelText("Markdown draft")).toHaveValue("Newer text");
    expect(api.create).not.toHaveBeenCalled();
  });

  it.each(["create", "update"] as const)(
    "allows correcting a rejected %s after a document limit failure",
    async (kind) => {
      const { api, page } = fixture();
      const rejected = new PluginToolError("The mutation exceeds document limits.", "document_limit", false);
      if (kind === "create") {
        api.create.mockRejectedValueOnce(rejected);
        render(<PluginApp api={api} />);
        await beginCreate();
        fireEvent.change(screen.getByLabelText("Title"), { target: { value: "First title" } });
      } else {
        api.save.mockRejectedValueOnce(rejected);
        await edit(api);
      }
      fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Rejected draft" } });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("The mutation exceeds document limits.");
      expect(screen.getByLabelText("Markdown draft")).toHaveValue("Rejected draft");
      expect(screen.getByLabelText("Markdown draft")).toBeEnabled();
      expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
      expect(screen.getByLabelText(kind === "create" ? "Title" : "Markdown draft")).toBeEnabled();
      if (kind === "create") {
        fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Corrected title" } });
      }
      fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Corrected draft" } });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await screen.findByText("Document saved.");
      const calls = kind === "create" ? api.create.mock.calls : api.save.mock.calls;
      expect(calls).toHaveLength(2);
      expect(calls[1]![0].operation_id).not.toBe(calls[0]![0].operation_id);
      expect(calls[1]![0]).toMatchObject(
        kind === "create"
          ? { space_id: "space", title: "Corrected title", markdown: "Corrected draft" }
          : {
              page_id: page.id,
              expected_revision: page.revision,
              expected_content_epoch: page.contentEpoch,
              command: { type: "replace_content", replace_content: { new_str: "Corrected draft" } },
            },
      );
      expect(kind === "create" ? api.save : api.create).not.toHaveBeenCalled();
    },
  );

  it.each([
    { kind: "create", protectedPage: {} },
    { kind: "update", protectedPage: {} },
    { kind: "update", protectedPage: { canEdit: false } },
    { kind: "create", protectedPage: { truncated: true } },
  ] as const)(
    "keeps typing during a delayed $kind refresh and respects refreshed permissions: $protectedPage",
    async ({ kind, protectedPage }) => {
      const { api, page } = fixture();
      const view = render(<PluginApp api={api} initialPageId={kind === "update" ? "doc" : undefined} />);
      if (kind === "create") {
        await beginCreate();
        fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Created notes" } });
      } else fireEvent.click(await screen.findByRole("button", { name: "Edit Markdown" }));
      fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Submitted text" } });
      const refresh = deferred<PluginDocument>();
      api.document.mockReturnValueOnce(refresh.promise);
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await waitFor(() => expect(api.document).toHaveBeenCalledTimes(kind === "create" ? 1 : 2));
      view.rerender(<PluginApp api={api} initialPageId="earlier" />);
      view.rerender(<PluginApp api={api} initialPageId="latest" />);
      fireEvent.click(await screen.findByRole("button", { name: "Keep editing" }));
      expect(screen.getByLabelText("Markdown draft")).toBeEnabled();
      fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Typed during refresh" } });
      expect(screen.getByRole("button", { name: "Refresh saved document" })).toBeDisabled();
      fireEvent.click(screen.getByRole("button", { name: "Refresh saved document" }));
      expect(kind === "create" ? api.create : api.save).toHaveBeenCalledTimes(1);
      await act(async () =>
        refresh.resolve({
          ...page,
          ...protectedPage,
          markdown: "Submitted text",
          revision: kind === "create" ? 1 : 5,
          contentEpoch: kind === "create" ? 1 : 2,
        }),
      );
      await screen.findByText("Previous save confirmed. Your newer changes are still unsaved.");
      expect(screen.getByLabelText("Markdown draft")).toHaveValue("Typed during refresh");
      expect(api.document.mock.calls.some(([id]) => id === "earlier" || id === "latest")).toBe(false);
      expect(screen.getByRole("button", { name: "Save" })).toHaveProperty(
        "disabled",
        "canEdit" in protectedPage || "truncated" in protectedPage,
      );
    },
  );

  it("a discarded session's late completion cannot unlock a successor session's pending save", async () => {
    const { api, page } = fixture();
    const first = deferred<Awaited<ReturnType<PluginApi["create"]>>>();
    const second = deferred<Awaited<ReturnType<PluginApi["save"]>>>();
    api.create.mockReturnValueOnce(first.promise);
    const view = render(<PluginApp api={api} />);
    await beginCreate();
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Abandoned" } });
    fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "First draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    api.document.mockResolvedValue({ ...page, id: "latest", title: "Latest document" });
    view.rerender(<PluginApp api={api} initialPageId="latest" />);
    fireEvent.click(await screen.findByRole("button", { name: "Discard and continue" }));
    fireEvent.click(await screen.findByRole("button", { name: "Edit Markdown" }));
    fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Successor draft" } });
    api.save.mockReturnValueOnce(second.promise);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await act(async () =>
      first.resolve({ id: "abandoned", title: "Abandoned", url: page.url, revision: 1, operationId: "first" }),
    );
    expect(screen.getByLabelText("Markdown draft")).toHaveValue("Successor draft");
    expect(screen.getByRole("button", { name: "Retry previous save" })).toBeDisabled();
    expect(api.document).toHaveBeenCalledExactlyOnceWith("latest");
    api.document.mockResolvedValue({
      ...page,
      id: "latest",
      title: "Latest document",
      revision: 5,
      markdown: "Successor draft",
    });
    await act(async () =>
      second.resolve({ id: "latest", title: "Latest document", url: page.url, revision: 5, operationId: "second" }),
    );
    await screen.findByText("Document saved.");
    expect(screen.getByRole("heading", { name: "Latest document" })).toBeVisible();
  });

  it.each(["write", "refresh"])("invalidates the save session after unmount during its %s", async (phase) => {
    const { api, page } = fixture();
    const view = render(<PluginApp api={api} initialPageId="doc" />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit Markdown" }));
    fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Submitted text" } });
    const write = deferred<Awaited<ReturnType<PluginApi["save"]>>>();
    const refresh = deferred<PluginDocument>();
    if (phase === "write") api.save.mockReturnValueOnce(write.promise);
    else api.document.mockReturnValueOnce(refresh.promise);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.document).toHaveBeenCalledTimes(phase === "refresh" ? 2 : 1));
    view.unmount();
    const documents = api.document.mock.calls.length;
    const contexts = api.context.mock.calls.length;
    const listings = api.pages.mock.calls.length;
    await act(async () => {
      if (phase === "write")
        write.resolve({ id: page.id, title: page.title, url: page.url, revision: 5, operationId: "write" });
      else refresh.resolve({ ...page, revision: 5, markdown: "Submitted text" });
    });
    expect(api.document).toHaveBeenCalledTimes(documents);
    expect(api.context).toHaveBeenCalledTimes(contexts);
    expect(api.pages).toHaveBeenCalledTimes(listings);
  });

  it.each(["rich block", "attachment", "comment anchor"])(
    "allows correcting a definite protected %s rejection",
    async (protectedItem) => {
      const { api } = fixture({ unknownBlockIds: ["protected"] });
      api.save.mockRejectedValueOnce(
        new PluginToolError(`This edit would remove a protected ${protectedItem}`, "invalid_markdown", false),
      );
      await edit(api);
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await screen.findByRole("alert");
      expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
      fireEvent.change(screen.getByLabelText("Markdown draft"), {
        target: { value: "Corrected draft retaining protected content" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await screen.findByText("Document saved.");
      expect(api.save.mock.calls[1]![0].operation_id).not.toBe(api.save.mock.calls[0]![0].operation_id);
      expect(api.save.mock.calls[1]![0].command.replace_content.new_str).toBe(
        "Corrected draft retaining protected content",
      );
    },
  );

  it.each(["operation_receipt_unverifiable", "operation_id_reused"])(
    "requires explicit reconciliation before replacing an update with %s",
    async (code) => {
      const { api, page } = fixture();
      api.save.mockRejectedValueOnce(new PluginToolError("Read and reconcile the current document.", code, false));
      await edit(api);
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await screen.findByRole("alert");
      expect(screen.getByRole("button", { name: "Retry previous save" })).toBeDisabled();
      expect(api.document).toHaveBeenCalledExactlyOnceWith("doc");
      api.document.mockResolvedValue({ ...page, revision: 8, contentEpoch: 3, markdown: "External baseline text" });
      fireEvent.click(screen.getByRole("button", { name: "Review current version" }));
      await screen.findByText("External baseline text");
      expect(screen.getByLabelText("Markdown draft")).toHaveValue("My unsaved draft");
      fireEvent.click(screen.getByRole("button", { name: "I’ve reconciled my draft" }));
      api.document.mockResolvedValue({ ...page, revision: 9, contentEpoch: 3, markdown: "My unsaved draft" });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await screen.findByText("Document saved.");
      expect(api.save.mock.calls[1]![0]).toMatchObject({ expected_revision: 8, expected_content_epoch: 3 });
      expect(api.save.mock.calls[1]![0].operation_id).not.toBe(api.save.mock.calls[0]![0].operation_id);
    },
  );

  it("does not publish a pending document after unmount", async () => {
    const { api, page } = fixture();
    const documentRequest = deferred<PluginDocument>();
    api.document.mockReturnValue(documentRequest.promise);
    const view = render(<PluginApp api={api} initialPageId="doc" />);
    await waitFor(() => expect(api.document).toHaveBeenCalledWith("doc"));
    view.unmount();
    await act(async () => documentRequest.resolve(page));
    expect(api.context).not.toHaveBeenCalled();
    expect(api.pages).not.toHaveBeenCalled();
  });

  it("does not start page navigation after the spaces request resolves following unmount", async () => {
    const { api } = fixture();
    const available = await api.spaces();
    const spaces = deferred<PluginSpaces>();
    api.spaces.mockReturnValue(spaces.promise);
    const view = render(<PluginApp api={api} initialPageId="doc" />);
    view.unmount();
    await act(async () => spaces.resolve(available));
    expect(api.document).not.toHaveBeenCalled();
    expect(api.pages).not.toHaveBeenCalled();
    expect(api.context).not.toHaveBeenCalled();
  });

  it("ignores context failures from a superseded page", async () => {
    const { api, page } = fixture();
    const context = deferred<void>();
    api.context.mockReturnValueOnce(context.promise);
    const view = render(<PluginApp api={api} initialPageId="doc" />);
    await screen.findByRole("button", { name: "Edit Markdown" });
    api.document.mockResolvedValue({ ...page, id: "latest", title: "Latest document" });
    view.rerender(<PluginApp api={api} initialPageId="latest" />);
    await screen.findByRole("heading", { name: "Latest document" });
    await act(async () => context.reject(new Error("Old context failed")));
    expect(screen.queryByText(/Chat context could not be updated/)).not.toBeInTheDocument();
  });

  it("republishes the saved page and reports fresh context failures when guarded navigation fails", async () => {
    const { api, page } = fixture();
    const view = render(<PluginApp api={api} initialPageId="doc" />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit Markdown" }));
    const draft = screen.getByLabelText<HTMLTextAreaElement>("Markdown draft");
    fireEvent.change(draft, { target: { value: "Keep this draft" } });
    draft.setSelectionRange(0, 4);
    fireEvent.select(draft);
    await waitFor(() => expect(api.context).toHaveBeenLastCalledWith(page, "Keep", expect.any(Function)));
    const reportStatus = api.context.mock.lastCall![2];
    await act(async () => reportStatus("failed"));
    const contextWarning = /Chat context could not be updated/;
    expect(screen.getByText(contextWarning)).toBeVisible();
    view.rerender(<PluginApp api={api} initialPageId="other" />);
    fireEvent.click(await screen.findByRole("button", { name: "Keep editing" }));
    expect(screen.getByText(contextWarning)).toBeVisible();
    expect(screen.getByLabelText("Markdown draft")).toHaveValue("Keep this draft");

    const destination = deferred<PluginDocument>();
    api.document.mockReturnValueOnce(destination.promise);
    view.rerender(<PluginApp api={api} initialPageId="other" navigationRequest={1} />);
    fireEvent.click(await screen.findByRole("button", { name: "Discard and continue" }));
    expect(screen.queryByLabelText("Markdown draft")).not.toBeInTheDocument();
    expect(screen.getByText(page.markdown)).toBeVisible();
    expect(api.context).toHaveBeenLastCalledWith(page, "", expect.any(Function));
    await act(async () => destination.reject(new Error("The destination could not be loaded.")));
    expect(await screen.findByRole("alert")).toHaveTextContent("The destination could not be loaded.");
    expect(api.context).toHaveBeenLastCalledWith(page, "", expect.any(Function));
    expect(screen.queryByText(contextWarning)).not.toBeInTheDocument();
    await act(async () => reportStatus("failed"));
    expect(screen.queryByText(contextWarning)).not.toBeInTheDocument();
    await act(async () => api.context.mock.lastCall![2]("failed"));
    expect(screen.getByText(contextWarning)).toBeVisible();
  });

  it("clears the composer when the initial page fails to load", async () => {
    const { api } = fixture();
    api.document.mockRejectedValueOnce(new Error("Page unavailable"));
    render(<PluginApp api={api} initialPageId="doc" />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Page unavailable");
    expect(screen.getByRole("heading", { name: "Your wiki, beside your chat" })).toBeVisible();
    expect(api.context).toHaveBeenCalledExactlyOnceWith(null, "", expect.any(Function));
  });

  it("keeps a just-created page in context if Save and continue cannot open the destination", async () => {
    const { api, page } = fixture();
    const read = api.document.getMockImplementation()!;
    api.document.mockImplementation((id) =>
      id === "other" ? Promise.reject(new Error("Page unavailable")) : read(id),
    );
    const view = render(<PluginApp api={api} />);
    await beginCreate();
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Created notes" } });
    fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Saved content" } });
    view.rerender(<PluginApp api={api} initialPageId="other" />);
    fireEvent.click(await screen.findByRole("button", { name: "Save and continue" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Page unavailable");
    expect(screen.getByText("Document saved.")).toBeVisible();
    expect(screen.getByRole("heading", { name: "Created notes" })).toBeVisible();
    expect(screen.getByText("Saved content")).toBeVisible();
    expect(api.context).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: page.id, title: "Created notes" }),
      "",
      expect.any(Function),
    );
  });

  it.each(["late success", "late failure", "early failure"] as const)(
    "continues before a source list refresh and keeps the destination list on %s",
    async (outcome) => {
      const { api, page } = fixture();
      const other = { ...page, id: "other", spaceId: "other-space", title: "Other document" };
      const spaces = await api.spaces();
      api.spaces.mockResolvedValue({
        ...spaces,
        spaces: [...spaces.spaces, { id: other.spaceId, name: "Other space", canEdit: true }],
      });
      const view = render(<PluginApp api={api} />);
      await beginCreate();
      fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Created notes" } });
      fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Saved text" } });
      const read = api.document.getMockImplementation()!;
      api.document.mockImplementation((id) => (id === other.id ? Promise.resolve(other) : read(id)));
      const sourceList = deferred<Awaited<ReturnType<PluginApi["pages"]>>>();
      const targetList = deferred<Awaited<ReturnType<PluginApi["pages"]>>>();
      api.pages
        .mockImplementationOnce(() =>
          outcome === "early failure" ? Promise.reject(new Error("List unavailable")) : sourceList.promise,
        )
        .mockReturnValueOnce(targetList.promise);
      view.rerender(<PluginApp api={api} initialPageId={other.id} />);
      fireEvent.click(await screen.findByRole("button", { name: "Save and continue" }));
      await waitFor(() => expect(api.pages).toHaveBeenLastCalledWith(other.spaceId));
      const warning = "Refresh navigation to see the updated list.";
      expect(screen.queryByText(warning) !== null).toBe(outcome === "early failure");
      await act(async () => targetList.resolve({ pages: [{ ...other, kind: "document" }], nextCursor: null }));
      expect(screen.getByRole("heading", { name: other.title })).toBeVisible();
      expect(screen.getByRole("button", { name: other.title })).toBeVisible();

      await act(async () => {
        if (outcome === "late success")
          sourceList.resolve({ pages: [{ ...page, kind: "document" }], nextCursor: null });
        if (outcome === "late failure") sourceList.reject(new Error("List unavailable"));
      });
      expect(screen.getByRole("button", { name: other.title })).toBeVisible();
      expect(screen.queryByRole("button", { name: page.title })).not.toBeInTheDocument();
      expect(screen.queryByText(warning)).not.toBeInTheDocument();
      expect(screen.getByText("Document saved.")).toBeVisible();
    },
  );

  it("keeps one pager through duplicate rows and ignores activations after the last batch", async () => {
    const { api, page } = fixture();
    const first = { ...page, kind: "document" as const };
    const next = { ...first, id: "next", title: "Next page" };
    api.pages
      .mockResolvedValueOnce({ pages: [first], nextCursor: "more" })
      .mockResolvedValueOnce({ pages: [first, next], nextCursor: "last" })
      .mockResolvedValueOnce({ pages: [next], nextCursor: null });
    render(<PluginApp api={api} initialPageId={page.id} />);
    const pager = await screen.findByRole("button", { name: "More pages" });
    await act(async () => fireEvent.click(pager));
    expect(screen.getByText("2 pages loaded.")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Jump to new pages" }));
    expect(screen.getByRole("button", { name: next.title })).toHaveFocus();
    await act(async () => fireEvent.click(pager));
    expect(screen.getByRole("button", { name: "All pages loaded" })).toBe(pager);
    expect(screen.queryByRole("button", { name: "Jump to new pages" })).toBeNull();
    fireEvent.click(pager);
    expect(api.pages).toHaveBeenCalledTimes(3);
  });

  it("keeps the loaded page and continuation after saving Markdown", async () => {
    const { api, page } = fixture();
    const later = { ...page, id: "later", title: "Later page" };
    const read = api.document.getMockImplementation()!;
    api.document.mockImplementation((id) => (id === later.id ? Promise.resolve(later) : read(id)));
    api.pages
      .mockResolvedValueOnce({ pages: [{ ...page, kind: "document" }], nextCursor: "second" })
      .mockResolvedValueOnce({ pages: [{ ...later, kind: "document" }], nextCursor: "third" });
    render(<PluginApp api={api} initialPageId={page.id} />);
    fireEvent.click(await screen.findByRole("button", { name: "More pages" }));
    fireEvent.click(await screen.findByRole("button", { name: later.title }));
    await screen.findByRole("heading", { name: later.title });
    fireEvent.click(await screen.findByRole("button", { name: "Edit Markdown" }));
    fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Updated text" } });
    api.document.mockResolvedValueOnce({ ...later, revision: 5, markdown: "Updated text" });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Document saved.");
    expect(screen.getByRole("button", { name: later.title })).toHaveAttribute("aria-current", "page");
    expect(api.pages).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: "More pages" }));
    expect(api.pages).toHaveBeenLastCalledWith(page.spaceId, undefined, "third");
  });

  it.each(["during the second write", "after the second refresh"] as const)(
    "keeps both confirmed creations when the first refresh finishes %s",
    async (completion) => {
      const { api, page } = fixture();
      const first = { ...page, id: "first", title: "First new page", contentEpoch: 1, revision: 1 };
      const second = { ...first, id: "second", title: "Second new page" };
      const earlier = deferred<Awaited<ReturnType<PluginApi["pages"]>>>();
      const later = deferred<Awaited<ReturnType<PluginApi["pages"]>>>();
      const write = deferred<Awaited<ReturnType<PluginApi["create"]>>>();
      render(<PluginApp api={api} />);
      await createDraft(first.title);
      api.create.mockResolvedValueOnce({ ...first, operationId: "first" }).mockReturnValueOnce(write.promise);
      api.document.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
      api.pages.mockReturnValueOnce(earlier.promise).mockReturnValueOnce(later.promise);
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await screen.findByRole("heading", { name: first.title });
      expect(screen.getByRole("navigation", { name: "Recently created" })).toBeVisible();
      await createDraft(second.title);
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      const earlierListing = {
        pages: [page, first].map((item) => ({ ...item, kind: "document" as const })),
        nextCursor: null,
      };
      if (completion === "during the second write") await act(async () => earlier.resolve(earlierListing));
      await act(async () => write.resolve({ ...second, operationId: "second" }));
      expect(await screen.findByRole("button", { name: second.title })).toBeVisible();
      expect(api.pages).toHaveBeenCalledTimes(3);
      await act(async () =>
        later.resolve({
          pages: [page, first, second].map((item) => ({ ...item, kind: "document" })),
          nextCursor: null,
        }),
      );
      if (completion === "after the second refresh") await act(async () => earlier.resolve(earlierListing));
      expect(screen.queryByRole("navigation", { name: "Recently created" })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: first.title })).toBeVisible();
      expect(screen.getByRole("button", { name: second.title })).toBeVisible();
    },
  );

  it("keeps the current folder's creation refresh through failed navigation", async () => {
    const { api, page } = fixture();
    const original = { ...page, kind: "document" as const };
    const created = { ...original, id: "created", title: "Created notes", contentEpoch: 1, revision: 1 };
    const refresh = deferred<Awaited<ReturnType<PluginApi["pages"]>>>();
    api.pages.mockResolvedValueOnce({ pages: [original], nextCursor: "second" });
    render(<PluginApp api={api} />);
    await createDraft(created.title);
    api.create.mockResolvedValueOnce({ ...created, operationId: "created" });
    api.document.mockResolvedValueOnce(created);
    api.pages.mockReturnValueOnce(refresh.promise);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Document saved.");
    expect(screen.getByRole("navigation", { name: "Recently created" })).toBeVisible();

    api.pages.mockRejectedValueOnce(new Error("Destination list failed"));
    fireEvent.click(screen.getByRole("button", { name: "Browse children of Project notes" }));
    await screen.findByText("Destination list failed");
    await act(async () => refresh.reject(new Error("Refresh failed")));
    expect(screen.getByText("Refresh navigation to see the updated list.")).toBeVisible();
    expect(screen.getByRole("button", { name: created.title })).toBeVisible();
    expect(screen.getByRole("button", { name: page.title })).toBeVisible();

    api.pages
      .mockResolvedValueOnce({ pages: [original], nextCursor: "fresh-second" })
      .mockResolvedValueOnce({ pages: [created], nextCursor: null });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "More pages" })));
    expect(screen.queryByText("Destination list failed")).not.toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "Recently created" })).not.toBeInTheDocument();
    expect(screen.queryByText("Refresh navigation to see the updated list.")).not.toBeInTheDocument();
    expect(api.pages.mock.calls.slice(3).map(([, , cursor]) => cursor)).toEqual([undefined, "fresh-second"]);
  });

  it.each(["changed cursor", "exhausted cursor", "moved page", "failed check", "changed folder", "search"] as const)(
    "checks the previous last batch when creation settles during pagination: %s",
    async (outcome) => {
      const { api, page } = fixture();
      const original = { ...page, kind: "document" as const };
      const moved = { ...original, id: "moved", title: "Moved page" };
      const stale = { ...original, id: "stale", title: "Stale continuation" };
      const created = { ...original, id: "created", title: "Created page", contentEpoch: 1, revision: 1 };
      const oldTail = { pages: [moved], nextCursor: "old-more" };
      const write = deferred<Awaited<ReturnType<PluginApi["create"]>>>();
      const pagination = deferred<Awaited<ReturnType<PluginApi["pages"]>>>();
      const check = deferred<Awaited<ReturnType<PluginApi["pages"]>>>();
      api.create.mockReturnValueOnce(write.promise);
      api.pages
        .mockResolvedValueOnce({ pages: [original], nextCursor: "old-tail" })
        .mockResolvedValueOnce(oldTail)
        .mockReturnValueOnce(pagination.promise)
        .mockReturnValueOnce(check.promise);
      const { rerender } = render(<PluginApp api={api} />);
      fireEvent.click(await screen.findByRole("button", { name: "More pages" }));
      await screen.findByRole("button", { name: moved.title });
      await createDraft(created.title);
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      fireEvent.click(screen.getByRole("button", { name: "Discard and continue" }));
      fireEvent.click(screen.getByRole("button", { name: "More pages" }));
      await act(async () => write.resolve({ ...created, operationId: api.create.mock.calls[0]![0].operation_id }));
      expect(api.pages).toHaveBeenCalledTimes(3);
      expect(screen.getByText("Refreshing navigation…")).toBeVisible();
      expect(screen.getByRole("navigation", { name: "Recently created" })).toBeVisible();

      await act(async () => pagination.resolve({ pages: [stale], nextCursor: null }));
      expect(api.pages.mock.calls.slice(2).map(([, , cursor]) => cursor)).toEqual(["old-more", "old-tail"]);
      expect(screen.queryByRole("button", { name: stale.title })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: moved.title })).toBeVisible();

      const tail = { pages: [moved], nextCursor: "fresh-more" };
      const last = { pages: [created], nextCursor: null };
      const other = { ...original, id: "other", title: "Another folder", spaceId: "other" };
      let failedCheck = null;
      if (outcome === "changed folder") {
        api.document.mockResolvedValueOnce(other);
        api.pages.mockResolvedValueOnce({ pages: [other], nextCursor: null });
        rerender(<PluginApp api={api} initialPageId={other.id} />);
        await screen.findByRole("heading", { name: other.title });
        await act(async () => check.resolve(tail));
      } else if (outcome === "search") {
        fireEvent.change(screen.getByRole("searchbox", { name: "Search wiki" }), { target: { value: "Original" } });
        fireEvent.click(screen.getByRole("button", { name: /^Search$/ }));
        fireEvent.click(await screen.findByRole("button", { name: "Back to pages" }));
        await act(async () => check.resolve(tail));
      } else if (outcome === "failed check") {
        await act(async () => check.reject(new Error("Refresh failed")));
        failedCheck = {
          notice: screen.queryByText("Refresh navigation to see the updated list.") !== null,
          recent: screen.queryByRole("navigation", { name: "Recently created" }) !== null,
          disabled: screen.getByRole("button", { name: "More pages" }).getAttribute("aria-disabled"),
          reads: api.pages.mock.calls.length,
        };
        api.pages.mockResolvedValueOnce(tail).mockResolvedValueOnce(last);
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "More pages" })));
      } else if (outcome === "moved page") {
        api.pages
          .mockResolvedValueOnce({ pages: [moved], nextCursor: "fresh-tail" })
          .mockResolvedValueOnce({ pages: [original], nextCursor: "fresh-more" })
          .mockResolvedValueOnce(last);
        await act(async () => check.resolve(last));
      } else if (outcome === "exhausted cursor") {
        await act(async () => check.resolve({ pages: [moved, created], nextCursor: null }));
      } else {
        api.pages.mockResolvedValueOnce(last);
        await act(async () => check.resolve(tail));
      }

      expect(failedCheck).toEqual(
        outcome === "failed check" ? { notice: true, recent: true, disabled: "false", reads: 4 } : null,
      );
      const cursors = {
        "changed cursor": ["fresh-more"],
        "exhausted cursor": [],
        "moved page": [undefined, "fresh-tail", "fresh-more"],
        "failed check": ["old-tail", "fresh-more"],
        "changed folder": [undefined],
        search: [],
      };
      const expectedSpace = outcome === "changed folder" ? other.spaceId : page.spaceId;
      expect(api.pages.mock.calls.slice(4).map(([space, , cursor]) => [space, cursor])).toEqual(
        cursors[outcome].map((cursor) => [expectedSpace, cursor]),
      );
      const navigation = screen.getByRole("complementary", { name: "Wiki navigation" });
      const order = Array.from(
        navigation.querySelectorAll(":scope > .page-list li > button:first-child"),
        (row) => row.textContent,
      );
      const defaultOrder = [page.title, moved.title, created.title];
      const orders = {
        "changed cursor": defaultOrder,
        "exhausted cursor": defaultOrder,
        "moved page": [moved.title, page.title, created.title],
        "failed check": defaultOrder,
        "changed folder": [other.title],
        search: [page.title, moved.title],
      };
      expect(order).toEqual(orders[outcome]);
      expect(screen.queryByRole("button", { name: "More pages" })?.getAttribute("aria-disabled")).toBe(
        outcome === "search" ? "false" : undefined,
      );
      expect(screen.queryByText("Refreshing navigation…")).not.toBeInTheDocument();
      expect(screen.queryByText("Refresh navigation to see the updated list.")).not.toBeInTheDocument();
      expect(screen.queryByRole("navigation", { name: "Recently created" }) !== null).toBe(outcome === "search");
    },
  );

  it.each(["open a page", "keep editing"] as const)(
    "keeps pagination in the same folder when users %s",
    async (action) => {
      const { api, page } = fixture();
      const destination = { ...page, id: "other", title: "Another page", kind: "document" as const };
      const next = { ...destination, id: "next", title: "Next batch" };
      const pagination = deferred<Awaited<ReturnType<PluginApi["pages"]>>>();
      api.pages
        .mockResolvedValueOnce({ pages: [destination], nextCursor: "next" })
        .mockReturnValueOnce(pagination.promise);
      render(<PluginApp api={api} initialPageId={page.id} />);
      await screen.findByRole("heading", { name: page.title });
      if (action === "keep editing") {
        fireEvent.click(screen.getByRole("button", { name: "Edit Markdown" }));
        fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Preserved draft" } });
      }
      api.document.mockResolvedValueOnce(destination);
      fireEvent.click(screen.getByRole("button", { name: "More pages" }));
      fireEvent.click(screen.getByRole("button", { name: destination.title }));
      if (action === "keep editing") fireEvent.click(await screen.findByRole("button", { name: "Keep editing" }));
      else await screen.findByRole("heading", { name: destination.title });

      expect(screen.getByText("Loading more pages…")).toBeVisible();
      await act(async () => pagination.resolve({ pages: [next], nextCursor: null }));
      expect(screen.getByRole("button", { name: next.title })).toBeVisible();
      const draft = screen.queryByLabelText<HTMLTextAreaElement>("Markdown draft");
      expect(draft?.value).toBe(action === "keep editing" ? "Preserved draft" : undefined);
      expect(api.pages.mock.calls.map(([, , cursor]) => cursor)).toEqual([undefined, "next"]);
    },
  );

  it.each(["editing", "a new draft"] as const)("pages through a ten-batch rebuild with %s", async (mode) => {
    const { api, page } = fixture();
    const original = { ...page, kind: "document" as const };
    const created = { ...original, id: "created", title: "Created notes", contentEpoch: 1, revision: 1 };
    const batches = [
      original,
      ...Array.from({ length: 9 }, (_, index) => ({
        ...original,
        id: `batch-${index + 1}`,
        title: `Batch ${index + 1}`,
      })),
    ];
    const write = deferred<Awaited<ReturnType<PluginApi["create"]>>>();
    const pagination = deferred<Awaited<ReturnType<PluginApi["pages"]>>>();
    const rebuild = deferred<Awaited<ReturnType<PluginApi["pages"]>>>();
    api.create.mockReturnValueOnce(write.promise);
    api.pages.mockImplementation(async (_space, _parent, cursor) => {
      const index = Number(cursor ?? 0);
      return { pages: [batches[index]!], nextCursor: String(index + 1) };
    });
    render(<PluginApp api={api} initialPageId={page.id} />);
    for (const batch of batches.slice(1)) {
      fireEvent.click(await screen.findByRole("button", { name: "More pages" }));
      await screen.findByRole("button", { name: batch.title });
    }
    await createDraft(created.title);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    fireEvent.click(screen.getByRole("button", { name: page.title }));
    fireEvent.click(await screen.findByRole("button", { name: "Discard and continue" }));
    await screen.findByRole("heading", { name: page.title });

    api.pages
      .mockReturnValueOnce(pagination.promise)
      .mockResolvedValueOnce({ pages: [created], nextCursor: null })
      .mockReturnValueOnce(rebuild.promise);
    const more = screen.getByRole("button", { name: "More pages" });
    fireEvent.click(more);
    expect(screen.getByText("Loading more pages…")).toBeVisible();
    await act(async () => write.resolve({ ...created, operationId: api.create.mock.calls[0]![0].operation_id }));
    await act(async () => pagination.resolve({ pages: [], nextCursor: null }));
    expect(api.pages.mock.calls.slice(10).map(([, , cursor]) => cursor)).toEqual(["10", "9", undefined]);
    expect(screen.getByText("Refreshing navigation…")).toBeVisible();
    expect(screen.queryByText("Loading NoteFlare…")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "New document" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Space roots" })).toBeEnabled();
    expect(screen.getByRole("button", { name: page.title })).toBeEnabled();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search wiki" }), { target: { value: "Original" } });
    expect(screen.getByRole("button", { name: /^Search$/ })).toBeEnabled();
    if (mode === "a new draft") await createDraft("New draft during rebuild");
    else fireEvent.click(screen.getByRole("button", { name: "Edit Markdown" }));
    fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Draft during rebuild" } });
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    expect(more).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(more);
    expect(api.pages).toHaveBeenCalledTimes(13);

    const reordered = [batches[9]!, ...batches.slice(0, 9)];
    api.pages.mockImplementation(async (_space, _parent, cursor) => {
      const index = Number(String(cursor).replace("fresh-", ""));
      return index === 10
        ? { pages: [created], nextCursor: null }
        : { pages: [reordered[index]!], nextCursor: `fresh-${index + 1}` };
    });
    await act(async () => rebuild.resolve({ pages: [reordered[0]!], nextCursor: "fresh-1" }));
    expect(api.pages.mock.calls.slice(13).map(([, , cursor]) => cursor)).toEqual(
      Array.from({ length: 10 }, (_, index) => `fresh-${index + 1}`),
    );
    expect(screen.getByLabelText("Markdown draft")).toHaveValue("Draft during rebuild");
    expect(screen.getByRole("button", { name: created.title })).toBeVisible();
    expect(screen.queryByRole("button", { name: "More pages" })).not.toBeInTheDocument();
  });

  it("keeps the paging error announcement stable through a refresh and updates it on a failed retry", async () => {
    const { api, page } = fixture();
    const original = { ...page, kind: "document" as const };
    const next = { ...original, id: "next", title: "Next batch" };
    const refresh = deferred<Awaited<ReturnType<PluginApi["pages"]>>>();
    const retry = deferred<Awaited<ReturnType<PluginApi["pages"]>>>();
    const failure = "Could not load the next batch.";
    api.pages
      .mockResolvedValueOnce({ pages: [original], nextCursor: "next" })
      .mockRejectedValueOnce(new Error(failure))
      .mockReturnValueOnce(refresh.promise)
      .mockReturnValueOnce(retry.promise)
      .mockResolvedValueOnce({ pages: [next], nextCursor: null });
    render(<PluginApp api={api} initialPageId={page.id} />);
    const more = await screen.findByRole("button", { name: "More pages" });
    fireEvent.click(more);
    const error = await screen.findByText(failure);
    expect(screen.getByRole("complementary", { name: "Wiki navigation" })).toContainElement(error);
    expect(screen.getAllByRole("status")).toContain(error);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit Markdown" })).toBeEnabled();
    const onErrorMutation = vi.fn();
    const observer = new MutationObserver(onErrorMutation);
    observer.observe(error, { characterData: true, childList: true, subtree: true });
    fireEvent.click(screen.getByRole("button", { name: "Refresh navigation" }));
    expect(screen.getByText("Refreshing navigation…")).toBeVisible();
    expect(error).toHaveTextContent(failure);
    await act(async () => refresh.resolve({ pages: [original], nextCursor: "next" }));
    expect(screen.getByText(failure)).toBe(error);
    expect(onErrorMutation).not.toHaveBeenCalled();
    observer.disconnect();

    fireEvent.click(more);
    expect(error).toBeEmptyDOMElement();
    await act(async () => retry.reject(new Error(failure)));
    expect(screen.getByText(failure)).toBe(error);
    fireEvent.click(more);
    expect(await screen.findByRole("button", { name: next.title })).toBeVisible();
    expect(error).toBeEmptyDOMElement();
    expect(api.pages.mock.calls.slice(1).map(([, , cursor]) => cursor)).toEqual(["next", undefined, "next", "next"]);
  });

  it.each(["old", "fresh", null])(
    "keeps a paging error only while its cursor survives a background refresh (%s)",
    async (cursor) => {
      const { api, page } = fixture();
      const original = { ...page, kind: "document" as const };
      const created = { ...original, id: "created", title: "Created notes", contentEpoch: 1, revision: 1 };
      const failure = "Could not load the next batch.";
      api.pages
        .mockResolvedValueOnce({ pages: [original], nextCursor: "old" })
        .mockRejectedValueOnce(new Error(failure))
        .mockResolvedValueOnce({ pages: [original, created], nextCursor: cursor });
      render(<PluginApp api={api} />);
      fireEvent.click(await screen.findByRole("button", { name: "More pages" }));
      await screen.findByText(failure);
      await createDraft(created.title);
      api.create.mockResolvedValueOnce({ ...created, operationId: "created" });
      api.document.mockResolvedValueOnce(created);
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await screen.findByRole("heading", { name: created.title });

      expect(screen.queryByText(failure) !== null).toBe(cursor === "old");
      expect(screen.queryByRole("button", { name: "More pages" }) !== null).toBe(cursor !== null);
    },
  );

  it.each(["failed save", "newer draft"] as const)(
    "preserves the document message for a %s when paging starts",
    async (outcome) => {
      const { api, page } = fixture();
      const write = deferred<Awaited<ReturnType<PluginApi["save"]>>>();
      const pagination = deferred<Awaited<ReturnType<PluginApi["pages"]>>>();
      api.pages
        .mockResolvedValueOnce({ pages: [{ ...page, kind: "document" }], nextCursor: "next" })
        .mockReturnValueOnce(pagination.promise);
      api.save.mockReturnValueOnce(write.promise);
      await edit(api);
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      const message =
        outcome === "failed save"
          ? "The save outcome is unknown."
          : "Previous save confirmed. Your newer changes are still unsaved.";
      if (outcome === "failed save") {
        await act(async () => write.reject(new Error(message)));
      } else {
        fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Newer text" } });
        api.document.mockResolvedValueOnce({ ...page, markdown: "My unsaved draft", revision: 5 });
        await act(async () => write.resolve({ ...page, revision: 5, operationId: "saved" }));
      }
      await screen.findByText(message);
      fireEvent.click(screen.getByRole("button", { name: "More pages" }));
      expect(screen.getByText(message)).toBeVisible();
      await act(async () => pagination.resolve({ pages: [], nextCursor: null }));
      expect(screen.getByText(message)).toBeVisible();
    },
  );

  it("coalesces rebuild clicks and scopes refresh feedback to the folder view", async () => {
    const { api, page } = fixture();
    const refresh = deferred<Awaited<ReturnType<PluginApi["pages"]>>>();
    api.pages.mockResolvedValueOnce({ pages: [{ ...page, kind: "document" }], nextCursor: "next" });
    render(<PluginApp api={api} />);
    const action = await screen.findByRole("button", { name: "Refresh navigation" });
    api.pages.mockReturnValueOnce(refresh.promise);
    action.focus();
    fireEvent.click(action);
    expect(action).toHaveAttribute("aria-disabled", "true");
    expect(action).toHaveFocus();
    expect(screen.getByText("Refreshing navigation…")).toBeVisible();
    fireEvent.click(action);
    expect(api.pages).toHaveBeenCalledTimes(2);
    const more = screen.getByRole("button", { name: "More pages" });
    more.focus();
    expect(more).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(more);
    fireEvent.click(more);
    expect(api.pages).toHaveBeenCalledTimes(2);
    expect(more).toHaveFocus();

    fireEvent.change(screen.getByRole("searchbox", { name: "Search wiki" }), { target: { value: "Original" } });
    fireEvent.click(screen.getByRole("button", { name: /^Search$/ }));
    await screen.findByRole("button", { name: "Back to pages" });
    expect(screen.queryByText("Refreshing navigation…")).not.toBeInTheDocument();
    expect(action).not.toBeInTheDocument();
    await act(async () => refresh.reject(new Error("Rebuild failed")));
    const failure = "Refresh navigation to see the updated list.";
    expect(screen.queryByText(failure)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Back to pages" }));
    expect(screen.getByText(failure)).toBeVisible();
    expect(screen.getByRole("button", { name: "Refresh navigation" })).toHaveAttribute("aria-disabled", "false");
    expect(screen.getByRole("button", { name: "More pages" })).toHaveAttribute("aria-disabled", "false");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Refresh navigation" })));
    expect(screen.queryByText(failure)).not.toBeInTheDocument();
  });

  it("refreshes one batch per create while keeping eleven loaded batches and their continuation", async () => {
    const { api, page } = fixture();
    const batches = Array.from({ length: 11 }, (_, index) => ({
      ...page,
      id: `page-${index}`,
      title: `Batch ${index}`,
      kind: "document" as const,
    }));
    api.pages.mockImplementation(async (_space, _parent, cursor) => {
      const index = Number(cursor ?? "0");
      return { pages: [batches[index]!], nextCursor: String(index + 1) };
    });
    render(<PluginApp api={api} />);
    for (const batch of batches.slice(1)) {
      fireEvent.click(await screen.findByRole("button", { name: "More pages" }));
      await screen.findByRole("button", { name: batch.title });
    }
    expect(api.pages).toHaveBeenCalledTimes(11);

    const first = { ...page, id: "first", title: "First creation", contentEpoch: 1, revision: 1 };
    const second = { ...first, id: "second", title: "Second creation" };
    const refresh = deferred<Awaited<ReturnType<PluginApi["pages"]>>>();
    await createDraft(first.title);
    api.create.mockResolvedValueOnce({ ...first, operationId: "first" });
    api.document.mockResolvedValueOnce(first);
    api.pages.mockReturnValueOnce(refresh.promise);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("heading", { name: first.title });
    expect(screen.getByRole("navigation", { name: "Recently created" })).toBeVisible();
    expect(api.pages).toHaveBeenCalledTimes(12);
    expect(api.pages).toHaveBeenLastCalledWith(page.spaceId, undefined, "10");
    const more = screen.getByRole("button", { name: "More pages" });
    more.focus();
    expect(more).toHaveAttribute("aria-disabled", "true");
    expect(more).toHaveAccessibleDescription("Checking for new pages…");
    const explanation = screen.getByText("Checking for new pages…");
    expect(explanation).toBeVisible();
    expect(explanation.closest("output, [role=status], [aria-live]")).toBeNull();
    expect(screen.queryByText("Refreshing navigation…")).not.toBeInTheDocument();
    fireEvent.click(more);
    expect(more).toHaveFocus();
    expect(api.pages).toHaveBeenCalledTimes(12);
    const tail = {
      pages: [batches[0]!, batches[10]!, { ...first, kind: "document" as const }],
      nextCursor: "following",
    };
    await act(async () => refresh.resolve(tail));
    expect(screen.queryByRole("navigation", { name: "Recently created" })).not.toBeInTheDocument();
    expect(more).toHaveAttribute("aria-disabled", "false");
    expect(more).not.toHaveAttribute("aria-describedby");
    expect(more).toHaveFocus();

    await createDraft(second.title);
    api.create.mockResolvedValueOnce({ ...second, operationId: "second" });
    api.document.mockResolvedValueOnce(second);
    api.pages.mockResolvedValueOnce(tail);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("heading", { name: second.title });
    expect(api.pages).toHaveBeenCalledTimes(13);
    expect(api.pages).toHaveBeenLastCalledWith(page.spaceId, undefined, "10");
    for (const batch of batches) await screen.findByRole("button", { name: batch.title });

    expect(screen.getByRole("navigation", { name: "Recently created" })).toBeVisible();
    api.pages.mockResolvedValueOnce({ pages: [{ ...second, kind: "document" }], nextCursor: null });
    fireEvent.click(screen.getByRole("button", { name: "More pages" }));
    expect(screen.queryByText("Document saved.")).not.toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("navigation", { name: "Recently created" })).not.toBeInTheDocument());
    expect(api.pages).toHaveBeenLastCalledWith(page.spaceId, undefined, "following");
    expect(screen.getByRole("button", { name: second.title })).toBeVisible();
  });

  it.each(["automatic", "manual after failure"] as const)(
    "repairs the loaded folder with fresh cursors: %s",
    async (mode) => {
      const { api, page } = fixture();
      const kind = "document" as const;
      const old = { ...page, kind };
      const moved = { ...old, id: "moved", title: "Moved page" };
      const renamed = { ...moved, title: "Earlier and renamed" };
      const following = { ...old, id: "following", title: "Following page" };
      const created = { ...old, id: "created", title: "New page", contentEpoch: 1, revision: 1 };
      const repair = deferred<Awaited<ReturnType<PluginApi["pages"]>>>();
      api.pages
        .mockResolvedValueOnce({ pages: [old], nextCursor: "old-tail" })
        .mockResolvedValueOnce({ pages: [moved], nextCursor: "old-more" });
      render(<PluginApp api={api} />);
      fireEvent.click(await screen.findByRole("button", { name: "More pages" }));
      await screen.findByRole("button", { name: moved.title });

      api.pages.mockResolvedValueOnce({ pages: [created], nextCursor: null }).mockReturnValueOnce(repair.promise);
      api.create.mockResolvedValueOnce({ ...created, operationId: "created" });
      api.document.mockResolvedValueOnce(created);
      await createDraft(created.title);
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await screen.findByText("Document saved.");
      expect(api.pages.mock.calls.slice(2)).toEqual([
        [page.spaceId, undefined, "old-tail"],
        [page.spaceId, undefined],
      ]);
      expect(screen.getByRole("button", { name: old.title })).toBeVisible();
      expect(screen.getByRole("button", { name: moved.title })).toBeVisible();
      expect(screen.getByRole("navigation", { name: "Recently created" })).toBeVisible();

      const first = { pages: [renamed], nextCursor: "fresh-tail" };
      const second = { pages: [created], nextCursor: "fresh-more" };
      let failedRepair: { notice: boolean; original: boolean; renamed: boolean } | null = null;
      if (mode === "automatic") {
        api.pages.mockResolvedValueOnce(second);
        await act(async () => repair.resolve(first));
      } else {
        api.pages.mockRejectedValueOnce(new Error("Repair failed"));
        await act(async () => repair.resolve(first));
        failedRepair = {
          notice: screen.queryByText("Refresh navigation to see the updated list.") !== null,
          original: screen.queryByRole("button", { name: moved.title }) !== null,
          renamed: screen.queryByRole("button", { name: renamed.title }) !== null,
        };
        fireEvent.click(screen.getByRole("button", { name: "Edit Markdown" }));
        fireEvent.change(screen.getByLabelText("Markdown draft"), { target: { value: "Keep this draft" } });
        api.pages.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
        fireEvent.click(screen.getByRole("button", { name: "Refresh navigation" }));
        await screen.findByRole("button", { name: renamed.title });
      }
      const cursors = {
        automatic: ["fresh-tail"],
        "manual after failure": ["fresh-tail", undefined, "fresh-tail"],
      };
      expect(api.pages.mock.calls.slice(4).map(([, , cursor]) => cursor)).toEqual(cursors[mode]);
      expect(failedRepair).toEqual(
        mode === "manual after failure" ? { notice: true, original: true, renamed: false } : null,
      );
      expect(screen.queryByLabelText<HTMLTextAreaElement>("Markdown draft")?.value).toBe(
        mode === "manual after failure" ? "Keep this draft" : undefined,
      );
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: renamed.title })).toBeVisible();
      expect(screen.queryByRole("button", { name: moved.title })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: old.title })).not.toBeInTheDocument();
      expect(screen.queryByRole("navigation", { name: "Recently created" })).not.toBeInTheDocument();
      expect(screen.queryByText("Refresh navigation to see the updated list.")).not.toBeInTheDocument();
      api.pages.mockResolvedValueOnce({ pages: [following], nextCursor: null });
      fireEvent.click(screen.getByRole("button", { name: "More pages" }));
      expect(api.pages).toHaveBeenLastCalledWith(page.spaceId, undefined, "fresh-more");
      await screen.findByRole("button", { name: following.title });
      await waitFor(() => expect(screen.queryByRole("button", { name: "More pages" })).not.toBeInTheDocument());
    },
  );
});

it("renders unsafe Markdown as inert text and never loads external images or executes HTML", () => {
  const openLink = vi.fn();
  const { container } = render(
    <MarkdownPreview
      markdown={
        '<script>alert(1)</script>\n\n<img src="https://evil.example/tracker">\n\n![remote](https://evil.example/image)\n\n[bad](javascript:alert%281%29) [safe](https://notes.example)'
      }
      openLink={openLink}
    />,
  );
  expect(container.querySelector("script, img, iframe")).toBeNull();
  expect(screen.getByText("<script>alert(1)</script>")).toBeVisible();
  expect(screen.queryByRole("button", { name: "bad" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "safe" }));
  expect(openLink).toHaveBeenCalledWith("https://notes.example");
});
