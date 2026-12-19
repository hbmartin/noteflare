import { describe, expect, it, vi } from "vitest";
import type { App } from "@modelcontextprotocol/ext-apps";
import { pluginApi, requestFits } from "./api";

function bridge(initialHostContext: Record<string, unknown> = {}) {
  const host = {
    addEventListener: vi.fn(),
    getHostContext: vi.fn().mockReturnValue(initialHostContext),
    getHostCapabilities: vi
      .fn()
      .mockReturnValue({ updateModelContext: {}, experimental: { "openai/modelContext": {} } }),
    callServerTool: vi.fn().mockResolvedValue({
      content: [],
      structuredContent: { workspace: { id: "wiki", name: "Wiki" }, scopes: ["pages:read"], spaces: [] },
    }),
    updateModelContext: vi.fn().mockResolvedValue({}),
    openLink: vi.fn().mockResolvedValue({}),
  };
  return { host, api: pluginApi(host as unknown as App) };
}

function attachmentBlock(id: string, length: number) {
  return { type: "text", text: id.repeat(length), _meta: { "noteflare/sourceItem": id, "openai/title": id } };
}
describe("MCP Apps data bridge", () => {
  it("assembles only a consistent complete snapshot before enabling edits", async () => {
    const { host, api } = bridge();
    const base = {
      id: "doc",
      title: "Notes",
      url: "https://notes.example/?page=doc",
      revision: 4,
      contentEpoch: 1,
      sequence: 4,
      spaceId: "space",
      parentId: null,
      canEdit: true,
      unknownBlockIds: [],
      textLength: 6,
      truncated: true,
    };
    host.callServerTool
      .mockResolvedValueOnce({
        content: [],
        structuredContent: {
          ...base,
          markdown: "abc",
          offset: 0,
          nextOffset: 3,
          complete: false,
          nextCursor: "sealed",
        },
      })
      .mockResolvedValueOnce({
        content: [],
        structuredContent: {
          ...base,
          markdown: "def",
          offset: 3,
          nextOffset: null,
          complete: true,
          nextCursor: null,
        },
      });
    expect(await api.document("doc")).toMatchObject({
      markdown: "abcdef",
      complete: true,
      truncated: false,
      canEdit: true,
    });
    expect(host.callServerTool).toHaveBeenLastCalledWith({
      name: "fetch_page",
      arguments: { page_id: "doc", cursor: "sealed" },
    });
    host.callServerTool.mockResolvedValueOnce({
      content: [],
      structuredContent: {
        ...base,
        markdown: "abc",
        offset: 0,
        nextOffset: 3,
        complete: false,
        nextCursor: null,
      },
    });
    expect(await api.document("doc")).toMatchObject({ complete: false, truncated: true, canEdit: false });
  });

  it("rejects mixed snapshots even if the host supplies a continuation", async () => {
    const { host, api } = bridge();
    const base = {
      id: "doc",
      title: "Notes",
      url: "https://notes.example/",
      revision: 4,
      contentEpoch: 1,
      sequence: 4,
      spaceId: "space",
      parentId: null,
      canEdit: true,
      unknownBlockIds: [],
      textLength: 6,
      truncated: true,
    };
    host.callServerTool
      .mockResolvedValueOnce({
        content: [],
        structuredContent: {
          ...base,
          markdown: "abc",
          offset: 0,
          nextOffset: 3,
          complete: false,
          nextCursor: "sealed",
        },
      })
      .mockResolvedValueOnce({
        content: [],
        structuredContent: {
          ...base,
          revision: 5,
          markdown: "def",
          offset: 3,
          complete: true,
        },
      });
    await expect(api.document("doc")).rejects.toMatchObject({ code: "source_changed" });
  });
  it("retains review links from grant-scoped app metadata and accepts earlier entries without a link", async () => {
    const { host, api } = bridge();
    const id = "5c654a17-8513-4aa9-bdd9-665b2662ca47";
    const reviews = [
      { id, pageId: "doc", epoch: 1, reviewUrl: "https://notes.example/oauth/sidebar-saves/" + id },
      { id: "aa266cc6-4a93-4dba-b90b-9cc5c913b424", pageId: null, epoch: null },
    ];
    host.callServerTool.mockResolvedValueOnce({
      content: [],
      structuredContent: { workspace: { id: "wiki", name: "Wiki" }, scopes: ["pages:read"], spaces: [] },
      _meta: { "noteflare/openReviews": reviews },
    });
    expect((await api.spaces()).openReviews).toEqual(reviews);
  });

  it("validates structured results and exposes tool errors", async () => {
    const { host, api } = bridge();
    expect((await api.spaces()).workspace.name).toBe("Wiki");
    expect(host.callServerTool).toHaveBeenCalledWith({ name: "list_spaces", arguments: {} });
    host.callServerTool.mockResolvedValueOnce({
      content: [{ type: "text", text: "Draft is stale" }],
      isError: true,
      structuredContent: { error: { code: "page_changed", retryable: false } },
    });
    await expect(api.document("doc")).rejects.toMatchObject({
      code: "page_changed",
      retryable: false,
      message: "Draft is stale",
    });
    host.callServerTool.mockResolvedValueOnce({ content: [], structuredContent: {} });
    await expect(api.spaces()).rejects.toThrow(/Invalid input/);
    host.callServerTool.mockResolvedValueOnce({
      content: [{ type: "text", text: "Try again" }],
      isError: true,
      structuredContent: { error: { code: "sync_pending", retryable: true } },
    });
    await expect(api.document("doc")).rejects.toMatchObject({ code: "sync_pending", retryable: true });
  });
  it("shares only identity and selected text even if passed a whole draft document", async () => {
    const { host, api } = bridge();
    const page = {
      id: "doc",
      title: "Notes",
      url: "https://notes.example/?page=doc",
      markdown: "Secret unsaved draft",
    };
    await api.context(page, "explicit selection");
    expect(host.updateModelContext).toHaveBeenCalledWith({
      structuredContent: {
        page: { id: page.id, title: page.title, url: page.url },
        selectedText: "explicit selection",
      },
    });
    expect(JSON.stringify(host.updateModelContext.mock.calls)).not.toContain(page.markdown);
    await api.context(null);
    expect(host.updateModelContext).toHaveBeenLastCalledWith({ structuredContent: { page: null, selectedText: "" } });
  });
  it("measures UTF-8 requests and rejects oversized writes before calling the host", async () => {
    const { host, api } = bridge();
    expect(requestFits("create_page", { markdown: "📝".repeat(17_000) })).toBe(false);
    await expect(
      api.create({ space_id: "space", title: "Huge", markdown: "x".repeat(65_536), operation_id: "op" }),
    ).rejects.toMatchObject({ code: "request_too_large" });
    expect(host.callServerTool).not.toHaveBeenCalled();
    await api.link("javascript:alert(1)");
    expect(host.openLink).not.toHaveBeenCalled();
  });

  it("preserves staged source attachments on navigation and honors composer removals", async () => {
    const { host, api } = bridge();
    const removed = { id: "row-one", title: "Row 1", text: "Decision: Ship" };
    const kept = { id: "row-two", title: "Row 2", text: "Decision: Defer" };
    await api.attach([removed, kept]);
    await api.context({ id: "next-page", title: "Next page", url: "https://notes.example/" });
    const content = host.updateModelContext.mock.calls.at(-1)![0].content;
    expect(content).toHaveLength(2);
    const onHostContext = host.addEventListener.mock.calls[0]![1];
    onHostContext({ "openai/modelContext": { updateId: "host-removal", content: [content[1]] } });
    await api.context(null);
    expect(host.updateModelContext).toHaveBeenLastCalledWith({
      content: [expect.objectContaining({ text: kept.text })],
      structuredContent: { page: null, selectedText: "" },
    });
    await expect(api.attach([{ id: "oversized", title: "Oversized", text: "x".repeat(8_001) }])).rejects.toThrow(
      "8,000",
    );
    expect(host.updateModelContext).toHaveBeenCalledTimes(3);
  });

  it("reconciles a host removal received during an in-flight context update", async () => {
    const { host, api } = bridge();
    const onHostContext = host.addEventListener.mock.calls[0]![1];
    await api.attach([{ id: "row", title: "Row", text: "Status: Open" }]);
    host.updateModelContext.mockImplementationOnce(async () => {
      onHostContext({ "openai/modelContext": null });
      return { _meta: { "openai/modelContext": { updateId: "late-update" } } };
    });
    await api.context({ id: "table", title: "Table", url: "https://notes.example/" });
    expect(host.updateModelContext).toHaveBeenLastCalledWith({
      content: [],
      structuredContent: { page: { id: "table", title: "Table", url: "https://notes.example/" }, selectedText: "" },
    });
  });

  it.each([false, true])("preserves a new attachment through an earlier removal, with echo %s", async (echo) => {
    const { host, api } = bridge();
    await api.attach([
      { id: "a", title: "A", text: "First entry" },
      { id: "c", title: "C", text: "Kept entry" },
    ]);
    const [removed, kept] = host.updateModelContext.mock.lastCall![0].content;
    const notify = host.addEventListener.mock.lastCall![1];
    host.updateModelContext.mockImplementationOnce(async (update) => {
      notify({ "openai/modelContext": { updateId: "host-removed-a", content: [kept] } });
      if (echo) notify({ "openai/modelContext": { updateId: "attach-b", content: update.content } });
      return { _meta: { "openai/modelContext": { updateId: "attach-b" } } };
    });
    await expect(api.attach([{ id: "b", title: "B", text: "New entry" }])).resolves.toEqual({
      retained: 1,
      updated: 0,
    });
    const finalContent = host.updateModelContext.mock.lastCall![0].content;
    expect(finalContent.map((entry: { text: string }) => entry.text)).toEqual(["Kept entry", "New entry"]);
    await api.context(null);
    expect(host.updateModelContext.mock.lastCall![0].content).toEqual(finalContent);
    expect(finalContent).not.toContainEqual(removed);
  });

  it("honors removal of a new item after the host echoes the publish", async () => {
    const { host, api } = bridge();
    const notify = host.addEventListener.mock.lastCall![1];
    host.updateModelContext.mockImplementationOnce(async (update) => {
      notify({ "openai/modelContext": { updateId: "attach", content: update.content } });
      notify({ "openai/modelContext": null });
      return { _meta: { "openai/modelContext": { updateId: "attach" } } };
    });
    await expect(api.attach([{ id: "row", title: "Row", text: "Status: Open" }])).resolves.toEqual({
      retained: 0,
      updated: 0,
    });
    expect(host.updateModelContext.mock.lastCall![0].content).toEqual([]);
  });

  it("reuses accepted context, transfers status ownership, and resends after a host context change", async () => {
    const kept = attachmentBlock("a", 6_000);
    const { host, api } = bridge({ "openai/modelContext": { updateId: "restored", content: [kept] } });
    host.updateModelContext.mockResolvedValueOnce({ _meta: { "openai/modelContext": { updateId: "publish-1" } } });
    const notify = host.addEventListener.mock.lastCall![1];
    const page = { id: "doc", title: "Notes", url: "https://notes.example/doc" };
    const first = vi.fn();
    const replacement = vi.fn();
    const selection = "x".repeat(2_000);
    await api.context(page, selection, first);
    notify({ "openai/modelContext": { updateId: "publish-1", content: [kept] } });
    await api.context({ ...page }, selection + "outside budget", replacement);
    expect(host.updateModelContext).toHaveBeenCalledExactlyOnceWith({
      content: [kept],
      structuredContent: { page, selectedText: selection },
    });
    expect(first).toHaveBeenCalledExactlyOnceWith("synced");
    expect(replacement).toHaveBeenCalledExactlyOnceWith("synced");

    notify({ "openai/modelContext": { updateId: "external", content: [kept] } });
    await api.context(page, selection);
    expect(host.updateModelContext).toHaveBeenCalledTimes(2);
    await api.context({ ...page, title: "Renamed" }, selection);
    expect(host.updateModelContext).toHaveBeenCalledTimes(3);
  });

  it("sends a real update after failure even if the desired context matches an earlier success", async () => {
    const { host, api } = bridge();
    const page = { id: "doc", title: "Notes", url: "https://notes.example/doc" };
    await api.context(page);
    host.updateModelContext.mockRejectedValueOnce(new Error("Host temporarily unavailable"));
    const first = vi.fn();
    await expect(api.context(page, "selected", first)).rejects.toThrow("Host temporarily unavailable");
    expect(first).toHaveBeenCalledExactlyOnceWith("failed");

    const replacement = vi.fn();
    await api.context(page, "", replacement);
    expect(host.updateModelContext).toHaveBeenCalledTimes(3);
    expect(host.updateModelContext).toHaveBeenLastCalledWith({ structuredContent: { page, selectedText: "" } });
    expect(replacement).toHaveBeenCalledExactlyOnceWith("synced");
  });

  it("preserves restored attachments above budget until the user removes some", async () => {
    const kept = attachmentBlock("a", 4000);
    const { host, api } = bridge({
      "openai/modelContext": { updateId: "restored", content: [kept, attachmentBlock("b", 4001)] },
    });
    const listen = vi.fn();
    await api.context(null, "previous selection");
    const page = { id: "latest", title: "Latest page", url: "https://notes.example/" };
    await api.context(page, "latest selection", listen);
    expect(listen).toHaveBeenLastCalledWith("over-budget");
    await expect(api.attach([{ id: "c", title: "C", text: "Do not add yet" }])).rejects.toThrow(
      "Remove attachments in the composer",
    );
    expect(host.updateModelContext).not.toHaveBeenCalled();
    host.addEventListener.mock.lastCall![1]({ "openai/modelContext": { updateId: "removed-b", content: [kept] } });
    await vi.waitFor(() => expect(listen).toHaveBeenLastCalledWith("synced"));
    expect(host.updateModelContext).toHaveBeenCalledTimes(1);
    expect(host.updateModelContext.mock.lastCall![0]).toEqual({
      content: [kept],
      structuredContent: { page, selectedText: "latest selection" },
    });
  });

  it.each([false, true])(
    "retries failed composer recovery after a distinct removal, during publish %s",
    async (during) => {
      const first = attachmentBlock("a", 4000);
      const second = attachmentBlock("b", 4001);
      const kept = attachmentBlock("c", 1);
      const { host, api } = bridge({
        "openai/modelContext": { updateId: "restored", content: [first, second, kept] },
      });
      const notify = host.addEventListener.mock.lastCall![1];
      const firstRemoval = { "openai/modelContext": { updateId: "removed-b", content: [first, kept] } };
      const secondRemoval = { "openai/modelContext": { updateId: "removed-a", content: [kept] } };
      host.updateModelContext.mockImplementationOnce(async () => {
        if (during) notify(secondRemoval);
        throw new Error("Host temporarily unavailable");
      });
      const listen = vi.fn();
      const page = { id: "current", title: "Current page", url: "https://notes.example/" };
      await api.context(page, "latest selection", listen);
      notify(firstRemoval);
      await vi.waitFor(() => expect(listen).toHaveBeenCalledWith("failed"));
      if (!during) {
        notify(firstRemoval);
        await Promise.resolve();
        notify(secondRemoval);
        notify(secondRemoval);
      }
      await vi.waitFor(() => expect(listen).toHaveBeenLastCalledWith("synced"));
      expect(host.updateModelContext).toHaveBeenCalledTimes(2);
      expect(host.updateModelContext).toHaveBeenLastCalledWith({
        content: [kept],
        structuredContent: { page, selectedText: "latest selection" },
      });
    },
  );

  it("reports which existing attachments were updated and retained", async () => {
    const { host, api } = bridge();
    await api.attach([{ id: "row", title: "Row", text: "Status: Open" }]);
    const result = await api.attach([{ id: "row", title: "Row", text: "Owner: Lee" }]);
    expect(result).toEqual({ retained: 1, updated: 1 });
    expect(host.updateModelContext.mock.lastCall![0].content).toEqual([
      expect.objectContaining({ text: "Owner: Lee" }),
    ]);
  });
});

it("reads spaces before, during and after an approval metadata rollout", async () => {
  const { api, host } = bridge();
  const previous = await api.spaces();
  const review = { id: "5c654a17-8513-4aa9-bdd9-665b2662ca47", pageId: "p", epoch: 1 };
  host.callServerTool.mockResolvedValueOnce({
    content: [],
    structuredContent: previous,
    _meta: { "noteflare/openReviews": [review] },
  });
  expect(await api.spaces()).toEqual({ ...previous, openReviews: [review] });
  expect(await api.spaces()).toEqual(previous);
  expect(host.callServerTool.mock.calls.map(([request]) => request.name)).toEqual([
    "list_spaces",
    "list_spaces",
    "list_spaces",
  ]);
});
