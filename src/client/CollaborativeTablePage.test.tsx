// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Activity, Suspense, useLayoutEffect, useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClientMemberContext } from "../shared/types";
import type { CollaborativeColumn, TableCommand, TableQueryResult, TableView } from "../shared/table-protocol";
import { api, ApiClientError } from "./api";
import { CollaborativeTablePage } from "./CollaborativeTablePage";
import { purgeCellDrafts, CellDraftMap, cellDraftKey } from "./cell-drafts";
import { taskColumns } from "../shared/tasks";

vi.mock("./api", async (original) => ({ ...(await original<typeof import("./api")>()), api: vi.fn() }));
const member = {
  role: "editor",
  user: { id: "owner" },
  features: { expandedEmbeds: false, tableBoard: true, tableCalendar: true },
} as ClientMemberContext;
const column = (id: string, type: CollaborativeColumn["type"]): CollaborativeColumn => ({
  id,
  name: id,
  type,
  position: 0,
  revision: 1,
  generation: 1,
  options: [],
});
const originalRandom = Math.random;
const grid: TableView = {
  id: "grid",
  name: "Grid",
  kind: "grid",
  revision: 1,
  ownerId: null,
  columnId: null,
  filters: null,
  sorts: [],
  visibleColumnIds: [],
};
const board: TableView = { ...grid, id: "board", name: "Board", kind: "board", columnId: "State" };
const calendar: TableView = { ...grid, id: "calendar", name: "Calendar", kind: "calendar", columnId: "Due" };
class AuthorizedTableSocket extends EventTarget {
  static OPEN = 1;
  static instances: AuthorizedTableSocket[] = [];
  static autoReady = true;
  readyState = 1;
  constructor() {
    super();
    AuthorizedTableSocket.instances.push(this);
    queueMicrotask(() => {
      if (this.readyState === 1 && AuthorizedTableSocket.autoReady)
        this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "table-ready", revision: 1 }) }));
    });
  }
  send() {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "table-ready", revision: 1 }) }));
  }
  close() {
    this.readyState = 3;
  }
}
let data: TableQueryResult;
let failure: Error | null;
let deniedRead: boolean;
let writes: TableCommand[];
let commandDelay: Promise<void> | null;
let commandResults: Partial<Record<TableCommand["kind"], Record<string, unknown>>>;
beforeEach(() => {
  commandResults = {};
  purgeCellDrafts("owner\0workspace");
  AuthorizedTableSocket.instances = [];
  AuthorizedTableSocket.autoReady = true;
  vi.stubGlobal("WebSocket", AuthorizedTableSocket);
  writes = [];
  failure = null;
  deniedRead = false;
  commandDelay = null;
  data = {
    protocolVersion: 1,
    pageId: "table",
    generation: 1,
    revision: 1,
    projectedRevision: 1,
    view: null,
    columns: [
      column("Title", "text"),
      {
        ...column("State", "select"),
        options: [
          { id: "todo", label: "Todo", position: 0 },
          { id: "done", label: "Done", position: 1 },
        ],
      },
      column("Amount", "number"),
      column("People", "person"),
      column("Due", "date"),
      column("Check", "checkbox"),
      column("Link", "url"),
      { ...column("Twice", "formula"), config: { resultType: "number", source: 'prop("Amount") * 2' } },
    ],
    views: [grid, board, calendar],
    people: [
      { id: "owner", name: "Alex", active: true },
      { id: "former", name: "Pat", active: false },
    ],
    rows: [
      {
        id: "row",
        position: 0,
        cells: { Title: "Alpha", State: "todo", Amount: 2, People: ["former"], Due: null, Check: false, Link: null },
        cellRevisions: { Title: 1, State: 1, Amount: 1 },
        detailPageId: "detail",
        createdAt: 1,
        createdBy: "owner",
        editedAt: 1,
        editedBy: "owner",
        computedCells: {
          Twice: {
            version: 1,
            value: 4,
            source: {
              version: 1,
              tableId: "table",
              tableRevision: 1,
              schemaRevision: 1,
              rowId: "row",
              rowRevision: 1,
              dependencies: [],
            },
          },
        },
      },
    ],
    rowCount: 1,
    groupCounts: { todo: 1 },
    nextCursor: null,
    invalidView: false,
  };
  vi.mocked(api)
    .mockReset()
    .mockImplementation(async (path, init) => {
      if (path.endsWith("/commands")) {
        const command = JSON.parse(String(init?.body)) as TableCommand;
        writes.push(command);
        if (commandDelay) {
          const pending = commandDelay;
          commandDelay = null;
          await pending;
        }
        if (failure) {
          const problem = failure;
          failure = null;
          throw problem;
        }
        if (command.kind === "update_cells") Object.assign(data.rows[0]!.cells, command.payload.values);
        if (command.kind === "save_view") {
          if (
            (command.payload.visibleColumnIds as string[]).some(
              (id) => !data.columns.some((property) => property.id === id),
            )
          )
            throw new ApiClientError(400, "invalid_input", "Invalid visible properties.");
          const previous = data.views.find((view) => view.id === command.payload.id);
          if (previous && previous.revision !== command.payload.revision)
            throw new ApiClientError(409, "table_revision_conflict", "View changed.");
          const saved = {
            ...grid,
            ...previous,
            ...command.payload,
            id: previous?.id ?? "saved-view",
            revision: (previous?.revision ?? 0) + 1,
          } as TableView;
          data.views = [...data.views.filter((view) => view.id !== saved.id), saved];
        }
        if (command.kind === "update_column") {
          const previous = data.columns.find((property) => property.id === command.payload.columnId)!;
          if (previous.revision !== command.payload.revision)
            throw new ApiClientError(409, "table_revision_conflict", "Property changed.");
          data.columns = data.columns.map((property) =>
            property.id === previous.id
              ? {
                  ...property,
                  name: String(command.payload.name ?? property.name),
                  revision: property.revision + 1,
                  config:
                    command.payload.source === undefined
                      ? property.config
                      : { ...property.config, source: command.payload.source },
                }
              : property,
          );
        }
        if (command.kind === "prepare_type")
          data.columns.find((property) => property.id === command.payload.columnId)!.conversion = {
            id: "conversion",
            type: command.payload.type as CollaborativeColumn["type"],
            failures: 1,
            revision: data.revision,
            generation: 2,
            schemaRevision: 1,
            converted: 0,
            empty: 0,
            total: 1,
          };
        if (command.kind === "commit_type" || command.kind === "cancel_type")
          delete data.columns.find((property) => property.id === command.payload.columnId)!.conversion;
        if (command.kind === "delete_view")
          data.views = data.views.filter((view) => view.id !== command.payload.viewId);
        data = { ...data, revision: data.revision + 1 };
        return {
          generation: data.generation,
          revision: data.revision,
          result: commandResults[command.kind] ?? {},
          projectionPending: false,
        };
      }
      if (deniedRead) throw new ApiClientError(403, "forbidden", "Table access was removed.");
      const selected = new URL(path, "https://test").searchParams.get("viewId");
      return { ...data, view: data.views.find((view) => view.id === selected) ?? null };
    });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
function delayNextCommand() {
  let release!: () => void;
  commandDelay = new Promise<void>((resolve) => {
    release = resolve;
  });
  return release;
}
function show(initialViewId = "", context = member, onSelectPage = vi.fn(), taskList = false, onViewChanged = vi.fn()) {
  render(
    <CollaborativeTablePage
      page={{ id: "table", title: "Roadmap", taskList }}
      member={context}
      queryBase={taskList ? undefined : "/linked"}
      initialViewId={initialViewId}
      onSelectPage={onSelectPage}
      onViewChanged={onViewChanged}
    />,
  );
}
function remoteTitleChange() {
  data = {
    ...data,
    revision: 2,
    rows: [
      {
        ...data.rows[0]!,
        cells: { ...data.rows[0]!.cells, Title: "Remote value" },
        cellRevisions: { ...data.rows[0]!.cellRevisions, Title: 2 },
      },
    ],
  };
  return act(async () => {
    window.dispatchEvent(new Event("notes:workspace-event"));
  });
}
function taskDrafts() {
  return new CellDraftMap({ account: "owner\0workspace", host: "table", tableId: "table", generation: 1 });
}
function taskColumnFixture() {
  const titleId = taskColumns("table").title;
  data.columns = [{ ...column(titleId, "text"), name: "Task" }];
  data.rows[0]!.cells = { [titleId]: "Original" };
  data.rows[0]!.cellRevisions = { [titleId]: 1 };
  return titleId;
}
describe("collaborative table UI", () => {
  it.each(["ordinary", "failed-refresh", "same-cell", "ambiguous", "newer-edit"] as const)(
    "recovers task submission identity after %s",
    async (mode) => {
      const titleId = taskColumnFixture();
      const read = vi.mocked(api).getMockImplementation()!;
      const submissions: { operationId: string; expectedRevision: number; title: string }[] = [];
      let readsFail = false,
        rejectFirst!: () => void;
      const first = new Promise<void>((resolve) => {
        rejectFirst = resolve;
      });
      vi.mocked(api).mockImplementation(async (path, init) => {
        if (path === "/api/task-lists/table/tasks/row") {
          const body = JSON.parse(String(init?.body));
          submissions.push(body);
          if (submissions.length === 1) {
            if (mode === "newer-edit") await first;
            if (mode === "ambiguous") throw new TypeError("Response interrupted");
            data = { ...data, revision: 2 };
            readsFail = mode === "failed-refresh";
            if (mode === "same-cell") {
              data.rows[0]!.cellRevisions[titleId] = 2;
              data.rows[0]!.cells[titleId] = "Remote value";
            }
            throw new ApiClientError(409, "table_revision_conflict", "The task list changed.");
          }
          data.rows[0]!.cells[titleId] = body.title;
          return {};
        }
        if (readsFail && path.startsWith("/api/tables/table/query")) throw new TypeError("Refresh unavailable");
        return read(path, init);
      });
      show("", member, vi.fn(), true);
      const input = await screen.findByLabelText("Task");
      await waitFor(() => expect(input).toBeEnabled());
      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: "Preserved edit" } });
      fireEvent.blur(input);
      await waitFor(() => expect(submissions).toHaveLength(1));
      if (mode === "newer-edit") {
        const drafts = taskDrafts();
        const key = cellDraftKey("row", titleId);
        act(() => {
          drafts.set(key, { ...drafts.get(key)!, text: "Newer edit" });
          rejectFirst();
        });
      }
      let refreshBlocked: boolean | undefined, blockedAttemptCount: number | undefined;
      if (mode === "failed-refresh") {
        await screen.findByText("The table could not be loaded.");
        refreshBlocked = (input as HTMLInputElement).disabled;
        fireEvent.blur(input);
        blockedAttemptCount = submissions.length;
        readsFail = false;
        fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
      }
      expect(refreshBlocked).toBe(mode === "failed-refresh" ? true : undefined);
      expect(blockedAttemptCount).toBe(mode === "failed-refresh" ? 1 : undefined);
      await waitFor(() => expect(input).toBeEnabled());
      expect(screen.queryByText("The server value changed: Remote value. Your edit is preserved.") !== null).toBe(
        mode === "same-cell",
      );
      if (mode === "same-cell") {
        fireEvent.click(screen.getByRole("button", { name: "Keep my edit" }));
      } else {
        fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
      }
      await waitFor(() => expect(submissions).toHaveLength(2));
      expect(submissions[1]!.title).toBe(mode === "newer-edit" ? "Newer edit" : "Preserved edit");
      expect(submissions[1]!.expectedRevision).toBe(mode === "ambiguous" ? 1 : 2);
      expect(submissions[1]!.operationId === submissions[0]!.operationId).toBe(mode === "ambiguous");
      await waitFor(() => expect(screen.queryByLabelText("Pending cell edits")).toBeNull());
    },
  );
  it("keeps authorization when a view query supersedes a pending socket query", async () => {
    await act(async () => {
      render(
        <CollaborativeTablePage page={{ id: "table", title: "Roadmap" }} member={member} onSelectPage={vi.fn()} />,
      );
    });
    const socket = AuthorizedTableSocket.instances[0]!;
    const title = screen.getByLabelText("Title");
    let release!: (value: TableQueryResult) => void;
    vi.mocked(api).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    await act(async () => {
      socket.dispatchEvent(new MessageEvent("message", { data: '{"type":"table-ready"}' }));
    });
    await act(async () => {
      fireEvent.change(screen.getByLabelText("Search table"), { target: { value: "Alpha" } });
    });
    await act(async () => {
      release(data);
    });
    await waitFor(() => expect(title).not.toBeDisabled());
    expect(socket.readyState).toBe(WebSocket.OPEN);
    expect(AuthorizedTableSocket.instances).toHaveLength(1);
    expect(writes).toHaveLength(0);
  });
  it("preserves focused input and caret through proactive canonical renewal without submitting text", async () => {
    vi.useFakeTimers();
    AuthorizedTableSocket.autoReady = false;
    await act(async () => {
      render(
        <CollaborativeTablePage page={{ id: "table", title: "Roadmap" }} member={member} onSelectPage={vi.fn()} />,
      );
    });
    const ready = (socket: AuthorizedTableSocket) =>
      socket.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({
            type: "table-ready",
            generation: 1,
            authorizationRemainingMs: 300_000,
            renewalDelayMs: 270_000,
          }),
        }),
      );
    await act(async () => {
      ready(AuthorizedTableSocket.instances[0]!);
    });
    const title = screen.getByLabelText<HTMLInputElement>("Title");
    title.focus();
    fireEvent.change(title, { target: { value: "Still typing" } });
    title.setSelectionRange(3, 5);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(270_001);
    });
    expect(title).not.toBeDisabled();
    expect(AuthorizedTableSocket.instances).toHaveLength(2);
    await act(async () => {
      ready(AuthorizedTableSocket.instances[1]!);
    });
    expect(document.activeElement).toBe(title);
    expect(title.selectionStart).toBe(3);
    expect(title.selectionEnd).toBe(5);
    expect(title).toHaveValue("Still typing");
    expect(writes).toHaveLength(0);
  });
  it("restores drafts after navigation and explicitly saves rows outside the loaded view", async () => {
    show();
    const title = await screen.findByLabelText("Title");
    fireEvent.focus(title);
    fireEvent.change(title, { target: { value: "Hidden pending edit" } });
    cleanup();
    const hidden = structuredClone(data.rows[0]!);
    data = { ...data, rows: [] };
    const previous = vi.mocked(api).getMockImplementation()!;
    vi.mocked(api).mockImplementation(async (path, init) => {
      if (path.endsWith("/draft-rows")) return { ...data, rows: [hidden], missingRowIds: [] };
      if (path.endsWith("/commands")) {
        const command = JSON.parse(String(init?.body));
        writes.push(command);
        return { revision: 2, operationId: command.operationId, result: {}, projectionPending: false };
      }
      return previous(path, init);
    });
    show();
    expect(await screen.findByText("Outside the loaded view")).toBeInTheDocument();
    expect(screen.getByLabelText("Recovered cell draft")).toHaveValue("Hidden pending edit");
    const request = vi.mocked(api).mock.calls.find(([path]) => path.endsWith("/draft-rows"));
    expect(request?.[1]).toMatchObject({ method: "POST", readOnly: true });
    fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
    await waitFor(() => expect(screen.queryByLabelText("Recovered cell draft")).toBeNull());
    expect(writes).toHaveLength(1);
    expect(writes[0]!.payload).toMatchObject({
      rowId: "row",
      values: { Title: "Hidden pending edit" },
      expectedCellRevisions: { Title: 1 },
    });
  });
  it("does not call an unverified hidden row deleted", async () => {
    show();
    const title = await screen.findByLabelText("Title");
    fireEvent.focus(title);
    fireEvent.change(title, { target: { value: "Recover me" } });
    const previous = vi.mocked(api).getMockImplementation()!;
    vi.mocked(api).mockImplementation((path, init) =>
      path.endsWith("/draft-rows") ? Promise.reject(new TypeError("offline")) : previous(path, init),
    );
    data = { ...data, rows: [] };
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByText(/Verification unavailable/)).toBeInTheDocument();
    expect(screen.queryByText(/Confirmed deleted/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Save draft" })).toBeNull();
  });
  it("restores canonical socket readiness without dropping a focused draft or saving on disconnect blur", async () => {
    vi.useFakeTimers();
    await act(async () => {
      render(
        <CollaborativeTablePage page={{ id: "table", title: "Roadmap" }} member={member} onSelectPage={vi.fn()} />,
      );
    });
    const title = screen.getByLabelText("Title");
    expect(title).not.toBeDisabled();
    fireEvent.focus(title);
    fireEvent.change(title, { target: { value: "Preserved draft" } });
    AuthorizedTableSocket.autoReady = false;
    await act(async () => {
      const socket = AuthorizedTableSocket.instances.at(-1)!;
      socket.readyState = 3;
      socket.dispatchEvent(new CloseEvent("close", { code: 4403 }));
    });
    expect(title).toBeDisabled();
    fireEvent.blur(title);
    expect(writes).toHaveLength(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
      AuthorizedTableSocket.instances
        .at(-1)!
        .dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "table-ready", revision: 1 }) }));
    });
    expect(title).not.toBeDisabled();
    expect(title).toHaveValue("Preserved draft");
    fireEvent.focus(title);
    fireEvent.blur(title);
    await act(async () => {
      await Promise.resolve();
    });
    expect(writes).toHaveLength(1);
    expect(writes[0]!.payload).toMatchObject({
      values: { Title: "Preserved draft" },
      expectedCellRevisions: { Title: 1 },
    });
  });
  it("does not turn mere focus into an edit when a remote value changes", async () => {
    show();
    const title = await screen.findByLabelText("Title");
    fireEvent.focus(title);
    await remoteTitleChange();
    fireEvent.blur(title);
    expect(writes).toHaveLength(0);
    expect(title).toHaveValue("Remote value");
  });
  it("requires review before replacing a remotely changed cell with its preserved draft", async () => {
    show();
    const title = await screen.findByLabelText("Title");
    fireEvent.focus(title);
    fireEvent.change(title, { target: { value: "My draft" } });
    await remoteTitleChange();
    fireEvent.blur(title);
    expect(writes).toHaveLength(0);
    expect(title).toHaveValue("My draft");
    fireEvent.click(screen.getByRole("button", { name: "Keep my edit" }));
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]!.payload).toMatchObject({ values: { Title: "My draft" }, expectedCellRevisions: { Title: 2 } });
  });
  it("waits for fresh socket authorization after an offline transition without a close event", async () => {
    render(<CollaborativeTablePage page={{ id: "table", title: "Roadmap" }} member={member} onSelectPage={vi.fn()} />);
    const title = await screen.findByLabelText("Title");
    await waitFor(() => expect(title).not.toBeDisabled());
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    fireEvent(window, new Event("offline"));
    expect(title).toBeDisabled();
    AuthorizedTableSocket.autoReady = false;
    online.mockReturnValue(true);
    fireEvent(window, new Event("online"));
    expect(title).toBeDisabled();
    await act(async () => {
      AuthorizedTableSocket.instances
        .at(-1)!
        .dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "table-ready", revision: 1 }) }));
    });
    expect(title).not.toBeDisabled();
    online.mockRestore();
  });
  it("rechecks linked source access while a draft is dirty and removes cached rows on denial", async () => {
    vi.useFakeTimers();
    await act(async () => {
      show();
    });
    const title = screen.getByLabelText("Title");
    fireEvent.focus(title);
    fireEvent.change(title, { target: { value: "Unsaved draft" } });
    deniedRead = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    vi.useRealTimers();
    await waitFor(() => expect(screen.queryByLabelText("Title")).toBeNull());
    expect(screen.getByRole("status")).toHaveTextContent("Table access was removed");
    expect(screen.getByLabelText("Recovered cell draft")).toHaveValue("Unsaved draft");
    expect(screen.queryByRole("button", { name: "Save draft" })).toBeNull();
    expect(screen.queryByText("Alpha")).toBeNull();
  });
  it("clears cached rows and pending controls when a command loses source permission", async () => {
    show();
    await screen.findByLabelText("Title");
    failure = new ApiClientError(403, "forbidden", "Table access was removed.");
    fireEvent.change(screen.getByLabelText("New row title"), { target: { value: "Denied" } });
    fireEvent.click(screen.getByRole("button", { name: "Add row" }));
    await waitFor(() => expect(screen.queryByLabelText("Title")).toBeNull());
    expect(screen.queryByRole("button", { name: "Retry saved operation" })).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("Table access was removed");
  });
  it("assigns and clears a task through its scalar adapter and keeps fixed properties immutable", async () => {
    const ids = taskColumns("table");
    data.columns = [
      { ...column(ids.title, "text"), name: "Task" },
      { ...column(ids.assignee, "text"), name: "Assignee" },
      { ...column(ids.status, "select"), name: "Status" },
      { ...column(ids.due, "date"), name: "Due" },
    ];
    data.rows[0]!.cells = { [ids.title]: "Task", [ids.assignee]: "former" };
    show("", member, vi.fn(), true);
    const picker = await screen.findByLabelText("Assignee");
    expect(picker).not.toHaveAttribute("multiple");
    fireEvent.change(picker, { target: { value: "owner" } });
    await waitFor(() =>
      expect(vi.mocked(api).mock.calls.find(([path]) => path.includes("/tasks/row"))?.[1]?.body).toContain(
        '"assigneeId":"owner"',
      ),
    );
    await waitFor(() => expect(picker).toBeEnabled());
    fireEvent.change(picker, { target: { value: "" } });
    await waitFor(() =>
      expect(vi.mocked(api).mock.calls.filter(([path]) => path.includes("/tasks/row"))[1]?.[1]?.body).toContain(
        '"assigneeId":null',
      ),
    );
    await waitFor(() => expect(screen.getByRole("button", { name: "Properties" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Properties" }));
    expect(screen.getByText("Assignee · Fixed task property")).toBeInTheDocument();
    expect(screen.queryByLabelText("Type for Status")).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete property" })).toBeNull();
  });
  it("edits typed Grid cells with their source revision and displays authoritative formula values", async () => {
    show();
    const title = await screen.findByLabelText("Title");
    fireEvent.focus(title);
    fireEvent.change(title, { target: { value: "Updated" } });
    fireEvent.blur(title);
    await waitFor(() =>
      expect(writes[0]).toMatchObject({
        kind: "update_cells",
        payload: { rowId: "row", values: { Title: "Updated" }, expectedCellRevisions: { Title: 1 } },
      }),
    );
    await waitFor(() => expect(screen.getByLabelText("Amount")).toBeEnabled());
    const amount = screen.getByLabelText("Amount");
    fireEvent.change(amount, { target: { value: "3" } });
    fireEvent.blur(amount);
    await waitFor(() => expect(writes[1]?.payload.values).toEqual({ Amount: 3 }));
    expect(screen.getByText("4", { selector: "output" })).toBeInTheDocument();
  });
  it("uses member names and retains a former collaborator without offering raw IDs", async () => {
    show();
    const picker = await screen.findByLabelText("People");
    expect((within(picker).getByRole("option", { name: "Pat (former member)" }) as HTMLOptionElement).selected).toBe(
      true,
    );
    expect(within(picker).getByRole("option", { name: "Alex" })).toBeEnabled();
    if (!(picker instanceof HTMLSelectElement)) throw new Error("Expected the people picker.");
    const options = [...picker.options];
    options[0]!.selected = true;
    fireEvent.change(picker);
    await waitFor(() => expect(writes[0]?.payload.values).toEqual({ People: ["owner", "former"] }));
  });
  it("adds a Board row to the explicit group in one command and opens its detail page", async () => {
    const select = vi.fn();
    show("board", member, select);
    fireEvent.change(await screen.findByLabelText("New row title"), { target: { value: "Grouped" } });
    fireEvent.click(screen.getByRole("button", { name: "Add in Done" }));
    await waitFor(() =>
      expect(writes[0]).toMatchObject({
        kind: "create_row",
        payload: { viewId: "board", groupId: "done", values: { Title: "Grouped" } },
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Alpha" }));
    expect(select).toHaveBeenCalledWith("detail");
  });
  it("shows Calendar unscheduled rows and binds month reads to the viewer timezone", async () => {
    show("calendar");
    await screen.findByRole("heading", { name: "Unscheduled" });
    expect(vi.mocked(api).mock.calls[0]![0]).toContain("month=");
    expect(vi.mocked(api).mock.calls[0]![0]).toContain("timeZone=");
    fireEvent.change(screen.getByLabelText("Calendar month"), { target: { value: "2026-10" } });
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() =>
      expect(
        vi.mocked(api).mock.calls.some(([path]) => path.includes("month=2026-10") && path.includes("timeZone=")),
      ).toBe(true),
    );
    fireEvent.click(screen.getByRole("button", { name: "Add unscheduled" }));
    await waitFor(() => expect(writes[0]?.payload.viewId).toBe("calendar"));
  });
  it("clears a linked saved-view pointer only after successful deletion", async () => {
    data.views[0] = { ...grid, visibleColumnIds: data.columns.map((property) => property.id) };
    const changed = vi.fn();
    show("grid", member, vi.fn(), false, changed);
    await screen.findByLabelText("Title");
    fireEvent.click(screen.getByRole("button", { name: "Views" }));
    failure = new ApiClientError(409, "table_revision_conflict", "View changed.");
    fireEvent.click(screen.getByRole("button", { name: "Delete view" }));
    await waitFor(() => expect(writes).toHaveLength(1));
    await waitFor(() => expect(screen.getByRole("button", { name: "Delete view" })).toBeEnabled());
    expect(screen.getByLabelText("Saved table view")).toHaveValue("grid");
    expect(changed).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Delete view" }));
    await waitFor(() => expect(changed).toHaveBeenCalledWith(""));
    expect(screen.getByLabelText("Saved table view")).toHaveValue("");
  });
  it("previews conversion and requires explicit approval before clearing invalid values", async () => {
    show();
    await screen.findByLabelText("Title");
    fireEvent.click(screen.getByRole("button", { name: "Properties" }));
    fireEvent.change(screen.getByLabelText("Type for Title"), { target: { value: "number" } });
    const commit = await screen.findByRole("button", { name: "Commit type change" });
    expect(commit).toBeDisabled();
    fireEvent.click(screen.getByLabelText("Clear these values"));
    fireEvent.click(commit);
    await waitFor(() =>
      expect(writes[1]).toMatchObject({
        kind: "commit_type",
        payload: { columnId: "Title", conversionId: "conversion", clearInvalid: true },
      }),
    );
  });
  it("saves a shared view definition and keeps gated creation choices out of the editor", async () => {
    show("", { ...member, features: { expandedEmbeds: false, tableBoard: false, tableCalendar: false } });
    await screen.findByLabelText("Title");
    fireEvent.click(screen.getByRole("button", { name: "Views" }));
    expect(within(screen.getByLabelText("Layout")).queryByRole("option", { name: "board" })).toBeNull();
    fireEvent.change(screen.getByLabelText("View name"), { target: { value: "Team view" } });
    fireEvent.click(screen.getByRole("button", { name: "Save view" }));
    await waitFor(() =>
      expect(writes[0]).toMatchObject({
        kind: "save_view",
        payload: { name: "Team view", kind: "grid", personal: false },
      }),
    );
  });
  it("saves a gallery without a grouping column", async () => {
    show("", { ...member, features: { expandedEmbeds: false, tableGallery: true } });
    fireEvent.click(await screen.findByRole("button", { name: "Views" }));
    fireEvent.change(screen.getByLabelText("View name"), { target: { value: "Cards" } });
    fireEvent.change(screen.getByLabelText("Layout"), { target: { value: "gallery" } });
    fireEvent.click(screen.getByRole("button", { name: "Save view" }));
    await waitFor(() =>
      expect(writes[0]).toMatchObject({
        kind: "save_view",
        payload: { name: "Cards", kind: "gallery", columnId: null },
      }),
    );
  });
  it("keeps a view draft's revision through refresh and conflict until explicitly reloaded", async () => {
    show("grid");
    fireEvent.click(await screen.findByRole("button", { name: "Views" }));
    fireEvent.change(screen.getByLabelText("View name"), { target: { value: "My draft" } });
    data.views = data.views.map((view) => (view.id === "grid" ? { ...view, name: "Remote view", revision: 2 } : view));
    await act(async () => window.dispatchEvent(new Event("notes:workspace-event")));
    expect(screen.getByLabelText("View name")).toHaveValue("My draft");
    fireEvent.click(screen.getByRole("button", { name: "Save view" }));
    await waitFor(() => expect(writes[0]?.payload).toMatchObject({ name: "My draft", revision: 1 }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Reload latest settings" })).toBeEnabled());
    expect(screen.getByLabelText("View name")).toHaveValue("My draft");
    fireEvent.click(screen.getByRole("button", { name: "Reload latest settings" }));
    expect(screen.getByLabelText("View name")).toHaveValue("Remote view");
    fireEvent.change(screen.getByLabelText("View name"), { target: { value: "Reviewed view" } });
    fireEvent.click(screen.getByRole("button", { name: "Save view" }));
    await waitFor(() => expect(screen.queryByLabelText("View name")).toBeNull());
    expect(writes[1]?.payload).toMatchObject({ name: "Reviewed view", revision: 2 });
    fireEvent.click(screen.getByRole("button", { name: "Views" }));
    expect(screen.getByLabelText("View name")).toHaveValue("Reviewed view");
  });
  it("updates pristine view settings when a collaborator changes them", async () => {
    show("grid");
    fireEvent.click(await screen.findByRole("button", { name: "Views" }));
    data.views = data.views.map((view) => (view.id === "grid" ? { ...view, name: "Remote view", revision: 2 } : view));
    await act(async () => window.dispatchEvent(new Event("notes:workspace-event")));
    expect(screen.getByLabelText("View name")).toHaveValue("Remote view");
    fireEvent.click(screen.getByRole("button", { name: "Save view" }));
    await waitFor(() => expect(writes[0]?.payload).toMatchObject({ name: "Remote view", revision: 2 }));
  });
  it("copies an edited view after a collaborator removes a visible property without discarding the draft", async () => {
    data.views[0] = { ...grid, visibleColumnIds: ["Title", "Amount"] };
    show("grid");
    fireEvent.click(await screen.findByRole("button", { name: "Views" }));
    fireEvent.change(screen.getByLabelText("View name"), { target: { value: "My draft" } });
    data.columns = data.columns.filter((property) => property.id !== "Amount");
    data.views[0] = { ...data.views[0]!, visibleColumnIds: ["Title"], revision: 2 };
    await act(async () => window.dispatchEvent(new Event("notes:workspace-event")));
    expect(screen.getByLabelText("View name")).toHaveValue("My draft");
    fireEvent.click(screen.getByRole("button", { name: "Save as new view" }));
    await waitFor(() => expect(screen.queryByLabelText("View name")).toBeNull());
    expect(writes[0]?.payload).toMatchObject({ name: "My draft copy", visibleColumnIds: ["Title"] });
    expect(writes[0]?.payload).not.toHaveProperty("id");
    expect(writes[0]?.payload).not.toHaveProperty("revision");
  });
  it("disables every view authoring control until the submitted settings finish saving", async () => {
    const user = userEvent.setup();
    show("board");
    fireEvent.click(await screen.findByRole("button", { name: "Views" }));
    const name = screen.getByLabelText("View name");
    fireEvent.change(name, { target: { value: "Submitted view" } });
    fireEvent.change(screen.getByLabelText("Filter property"), { target: { value: "Title" } });
    fireEvent.change(screen.getByLabelText("Filter value"), { target: { value: "Alpha" } });
    fireEvent.click(screen.getByRole("button", { name: "Add filter" }));
    fireEvent.change(screen.getByLabelText("Add sort property"), { target: { value: "Title" } });
    const release = delayNextCommand();
    fireEvent.click(screen.getByRole("button", { name: "Save view" }));
    for (const control of name.closest("form")!.querySelectorAll("input,select,button")) expect(control).toBeDisabled();
    await user.type(name, " later edit");
    await user.click(screen.getAllByRole("button", { name: "Remove" })[0]!);
    expect(name).toHaveValue("Submitted view");
    expect(writes[0]?.payload).toMatchObject({
      name: "Submitted view",
      filters: { filters: [{ columnId: "Title", value: "Alpha" }] },
      sorts: [{ columnId: "Title", direction: "asc" }],
    });
    await act(async () => release());
    await waitFor(() => expect(screen.queryByLabelText("View name")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Views" }));
    expect(screen.getByLabelText("View name")).toHaveValue("Submitted view");
  });
  it("protects new property fields while creation is pending and clears only the submitted draft", async () => {
    const user = userEvent.setup();
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Properties" }));
    const name = screen.getByLabelText("New property name"),
      type = screen.getByLabelText("New property type");
    fireEvent.change(name, { target: { value: "Submitted property" } });
    fireEvent.change(type, { target: { value: "formula" } });
    const source = screen.getByLabelText("New formula");
    fireEvent.change(source, { target: { value: "1" } });
    const release = delayNextCommand();
    fireEvent.click(screen.getByRole("button", { name: "Add property" }));
    for (const control of [name, type, source]) expect(control).toBeDisabled();
    await user.type(name, " later edit");
    await user.type(source, " + 2");
    expect(name).toHaveValue("Submitted property");
    expect(source).toHaveValue("1");
    expect(writes[0]?.payload).toEqual({ name: "Submitted property", type: "formula", source: "1" });
    await act(async () => release());
    await waitFor(() => expect(name).toBeEnabled());
    expect(name).toHaveValue("");
    expect(source).toHaveValue("");
    await user.type(name, "Next property");
    expect(name).toHaveValue("Next property");
  });
  it("protects the option draft while adding an option and re-enables it after success", async () => {
    const user = userEvent.setup();
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Properties" }));
    const input = screen.getByLabelText("New option for State");
    fireEvent.change(input, { target: { value: "Submitted option" } });
    const release = delayNextCommand();
    fireEvent.click(within(input.parentElement!).getByRole("button", { name: "Add option" }));
    expect(input).toBeDisabled();
    await user.type(input, " later edit");
    expect(input).toHaveValue("Submitted option");
    expect(writes[0]?.payload).toEqual({ columnId: "State", label: "Submitted option" });
    await act(async () => release());
    await waitFor(() => expect(input).toBeEnabled());
    expect(input).toHaveValue("");
    await user.type(input, "Next option");
    expect(input).toHaveValue("Next option");
  });
  it("keeps property names and their base revision together across conflicts and successful edits", async () => {
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Properties" }));
    fireEvent.change(screen.getByLabelText("Name for Title"), { target: { value: "My name" } });
    data.columns = data.columns.map((property) =>
      property.id === "Title" ? { ...property, name: "Remote name", revision: 2 } : property,
    );
    await act(async () => window.dispatchEvent(new Event("notes:workspace-event")));
    const input = screen.getByLabelText("Name for Remote name");
    expect(input).toHaveValue("My name");
    fireEvent.blur(input);
    await waitFor(() => expect(writes[0]?.payload).toMatchObject({ name: "My name", revision: 1 }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Reload latest settings" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Reload latest settings" }));
    expect(input).toHaveValue("Remote name");
    fireEvent.blur(input);
    expect(writes).toHaveLength(1);
    fireEvent.change(input, { target: { value: "Reviewed name" } });
    fireEvent.blur(input);
    const renamed = await screen.findByLabelText("Name for Reviewed name");
    await waitFor(() => expect(renamed).toBeEnabled());
    fireEvent.change(renamed, { target: { value: "Second name" } });
    fireEvent.blur(renamed);
    await screen.findByLabelText("Name for Second name");
    expect(writes[1]?.payload).toMatchObject({ name: "Reviewed name", revision: 2 });
    expect(writes[2]?.payload).toMatchObject({ name: "Second name", revision: 3 });
  });
  it("syncs pristine property fields without writing and retains unsaved formula fields", async () => {
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Properties" }));
    data.columns = data.columns.map((property) =>
      property.id === "Title" ? { ...property, name: "Remote name", revision: 2 } : property,
    );
    await act(async () => window.dispatchEvent(new Event("notes:workspace-event")));
    const pristine = screen.getByLabelText("Name for Remote name");
    expect(pristine).toHaveValue("Remote name");
    fireEvent.blur(pristine);
    expect(writes).toHaveLength(0);
    fireEvent.change(screen.getByLabelText("Formula for Twice"), { target: { value: "8" } });
    data.columns = data.columns.map((property) =>
      property.id === "Twice" ? { ...property, config: { ...property.config, source: "6" }, revision: 2 } : property,
    );
    await act(async () => window.dispatchEvent(new Event("notes:workspace-event")));
    expect(screen.getByLabelText("Formula for Twice")).toHaveValue("8");
    fireEvent.click(screen.getByRole("button", { name: "Update formula" }));
    await waitFor(() => expect(writes[0]?.payload).toMatchObject({ source: "8", revision: 1 }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Reload latest settings" })).toBeEnabled());
    expect(screen.getByLabelText("Formula for Twice")).toHaveValue("8");
    fireEvent.click(screen.getByRole("button", { name: "Reload latest settings" }));
    expect(screen.getByLabelText("Formula for Twice")).toHaveValue("6");
    fireEvent.change(screen.getByLabelText("Formula for Twice"), { target: { value: "10" } });
    fireEvent.click(screen.getByRole("button", { name: "Update formula" }));
    await waitFor(() => expect(writes[1]?.payload).toMatchObject({ source: "10", revision: 2 }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Update formula" })).toBeEnabled());
    fireEvent.change(screen.getByLabelText("Formula for Twice"), { target: { value: "12" } });
    fireEvent.click(screen.getByRole("button", { name: "Update formula" }));
    await waitFor(() => expect(writes[2]?.payload).toMatchObject({ source: "12", revision: 3 }));
  });
  it("treats reverted names and formulas as pristine before remote settings arrive", async () => {
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Properties" }));
    for (const [label, temporary, original] of [
      ["Name for Title", "Temporary", "Title"],
      ["Formula for Twice", "8", 'prop("Amount") * 2'],
    ]) {
      const input = screen.getByLabelText(label!);
      fireEvent.change(input, { target: { value: temporary } });
      fireEvent.change(input, { target: { value: original } });
    }
    data.columns = data.columns.map((property) =>
      property.id === "Title"
        ? { ...property, name: "Remote title", revision: 2 }
        : property.id === "Twice"
          ? { ...property, config: { ...property.config, source: "6" }, revision: 2 }
          : property,
    );
    await act(async () => window.dispatchEvent(new Event("notes:workspace-event")));
    expect(screen.getByLabelText("Name for Remote title")).toHaveValue("Remote title");
    expect(screen.getByLabelText("Formula for Twice")).toHaveValue("6");
    expect(screen.queryByRole("button", { name: "Reload latest settings" })).toBeNull();
    fireEvent.blur(screen.getByLabelText("Name for Remote title"));
    expect(writes).toHaveLength(0);
    fireEvent.change(screen.getByLabelText("Formula for Twice"), { target: { value: "10" } });
    fireEvent.click(screen.getByRole("button", { name: "Update formula" }));
    await waitFor(() => expect(writes[0]?.payload).toMatchObject({ source: "10", revision: 2 }));
  });
  it("clears a field matching current authority without discarding a dirty sibling's revision", async () => {
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Properties" }));
    fireEvent.change(screen.getByLabelText("Name for Twice"), { target: { value: "Remote name" } });
    fireEvent.change(screen.getByLabelText("Formula for Twice"), { target: { value: "8" } });
    data.columns = data.columns.map((property) =>
      property.id === "Twice"
        ? { ...property, name: "Remote name", config: { ...property.config, source: "6" }, revision: 2 }
        : property,
    );
    await act(async () => window.dispatchEvent(new Event("notes:workspace-event")));
    fireEvent.blur(screen.getByLabelText("Name for Remote name"));
    expect(writes).toHaveLength(0);
    expect(screen.getByLabelText("Formula for Remote name")).toHaveValue("8");
    fireEvent.click(screen.getByRole("button", { name: "Update formula" }));
    await waitFor(() => expect(writes[0]?.payload).toMatchObject({ source: "8", revision: 1 }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Reload latest settings" })).toBeEnabled());
    // Reverting to the original source still differs from the current authority and retains the conflict.
    fireEvent.change(screen.getByLabelText("Formula for Remote name"), { target: { value: 'prop("Amount") * 2' } });
    expect(screen.getByRole("button", { name: "Reload latest settings" })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Formula for Remote name"), { target: { value: "6" } });
    expect(screen.queryByRole("button", { name: "Reload latest settings" })).toBeNull();
    fireEvent.change(screen.getByLabelText("Formula for Remote name"), { target: { value: "12" } });
    fireEvent.click(screen.getByRole("button", { name: "Update formula" }));
    await waitFor(() => expect(writes[1]?.payload).toMatchObject({ source: "12", revision: 2 }));
  });
  it.each([
    ["Twice", "number", "gt", "4", 4],
    ["Twice", "boolean", "eq", "true", true],
    ["Check", "checkbox", "neq", "false", false],
    ["Due", "date", "gte", "2026-10-13", "2026-10-13"],
    ["Created", "created_time", "lt", "2026-10-13T02:00:00Z", Date.parse("2026-10-13T02:00:00Z")],
  ] as const)("serializes %s %s filters with their effective type", async (id, type, operator, input, value) => {
    if (id === "Created") data.columns.push(column(id, type));
    if (id === "Twice")
      data.columns = data.columns.map((property) =>
        property.id === id ? { ...property, config: { ...property.config, resultType: type } } : property,
      );
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Views" }));
    fireEvent.change(screen.getByLabelText("Filter property"), { target: { value: id } });
    fireEvent.change(screen.getByLabelText("Filter operator"), { target: { value: operator } });
    fireEvent.change(screen.getByLabelText("Filter value"), { target: { value: input } });
    fireEvent.click(screen.getByRole("button", { name: "Add filter" }));
    fireEvent.click(screen.getByRole("button", { name: "Save view" }));
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]?.payload.filters).toEqual({
      kind: "group",
      operator: "and",
      filters: [{ kind: "condition", columnId: id, operator, value }],
    });
  });
  it.each(["People", "Tags"])("uses labeled collection arrays for %s equality and scalar membership", async (id) => {
    if (id === "Tags")
      data.columns.push({
        ...column(id, "multi_select"),
        options: [
          { id: "red", label: "Red", position: 0 },
          { id: "blue", label: "Blue", position: 1 },
        ],
      });
    const ids = id === "People" ? ["owner", "former"] : ["red", "blue"];
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Views" }));
    fireEvent.change(screen.getByLabelText("Filter property"), { target: { value: id } });
    expect(within(screen.getByLabelText("Filter operator")).queryByRole("option", { name: "gt" })).toBeNull();
    for (const operator of ["eq", "neq", "contains"]) {
      fireEvent.change(screen.getByLabelText("Filter operator"), { target: { value: operator } });
      const picker = screen.getByLabelText("Filter value");
      expect(
        within(picker).getByRole("option", { name: id === "People" ? "Pat (former member)" : "Red" }),
      ).toBeInTheDocument();
      if (!(picker instanceof HTMLSelectElement)) throw new Error("Expected the filter picker.");
      expect(picker.multiple).toBe(operator !== "contains");
      if (operator === "contains") {
        fireEvent.change(picker, { target: { value: ids[0] } });
      } else {
        for (const option of picker.options) option.selected = ids.includes(option.value);
        fireEvent.change(picker);
      }
      fireEvent.click(screen.getByRole("button", { name: "Add filter" }));
    }
    fireEvent.click(screen.getByRole("button", { name: "Save view" }));
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]?.payload.filters).toEqual({
      kind: "group",
      operator: "and",
      filters: [
        { kind: "condition", columnId: id, operator: "eq", value: [...ids].sort() },
        { kind: "condition", columnId: id, operator: "neq", value: [...ids].sort() },
        { kind: "condition", columnId: id, operator: "contains", value: ids[0] },
      ],
    });
  });
  it("rejects invalid filter input locally and omits values for empty conditions", async () => {
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Views" }));
    fireEvent.change(screen.getByLabelText("Filter property"), { target: { value: "Twice" } });
    expect(within(screen.getByLabelText("Filter operator")).queryByRole("option", { name: "contains" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add filter" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Enter a finite number");
    fireEvent.change(screen.getByLabelText("Filter property"), { target: { value: "Due" } });
    fireEvent.change(screen.getByLabelText("Filter value"), { target: { value: "not a date" } });
    fireEvent.click(screen.getByRole("button", { name: "Add filter" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Enter an ISO date");
    fireEvent.change(screen.getByLabelText("Filter operator"), { target: { value: "empty" } });
    expect(screen.queryByLabelText("Filter value")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add filter" }));
    fireEvent.click(screen.getByRole("button", { name: "Save view" }));
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]?.payload.filters).toEqual({
      kind: "group",
      operator: "and",
      filters: [{ kind: "condition", columnId: "Due", operator: "empty" }],
    });
  });
  it("sends the viewer timezone with calendar drops", async () => {
    data.rows[0]!.cells.Due = "2026-10-13";
    data.rows[0]!.cellRevisions.Due = 7;
    show("calendar");
    fireEvent.change(await screen.findByLabelText("Calendar month"), { target: { value: "2026-10" } });
    await screen.findByRole("button", { name: "Alpha" });
    const target = screen.getByRole("heading", { name: "14" }).parentElement!;
    fireEvent.drop(target, { dataTransfer: { getData: () => "row" } });
    await waitFor(() =>
      expect(writes[0]).toMatchObject({
        kind: "move_row",
        payload: {
          rowId: "row",
          viewId: "calendar",
          expectedCellRevision: 7,
          targetDate: "2026-10-14",
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        },
      }),
    );
  });
  it("loads timelines around an anchor day and moves both dates with their revisions", async () => {
    data.columns.push(column("Ends", "date"));
    data.views.push({
      ...grid,
      id: "timeline",
      name: "Timeline",
      kind: "timeline",
      columnId: "Due",
      timeline: { endColumnId: "Ends", zoom: "week" },
    });
    Object.assign(data.rows[0]!.cells, { Due: "2026-10-13", Ends: "2026-10-15" });
    Object.assign(data.rows[0]!.cellRevisions, { Due: 7, Ends: 3 });
    show("timeline", {
      ...member,
      features: { expandedEmbeds: false, tableBoard: true, tableCalendar: true, tableTimeline: true },
    });
    const bar = await screen.findByRole("button", { name: /^Alpha:/ });
    const reads = vi.mocked(api).mock.calls.map(([path]) => new URL(path, "https://test").searchParams);
    expect(reads.some((params) => params.get("viewId") === "timeline" && params.get("anchor") === "today")).toBe(true);
    fireEvent.keyDown(bar, { key: "ArrowRight" });
    await waitFor(() =>
      expect(writes[0]).toMatchObject({
        kind: "reschedule_rows",
        payload: {
          viewId: "timeline",
          expectedViewRevision: grid.revision,
          rowId: "row",
          values: { Due: "2026-10-14", Ends: "2026-10-16" },
          expectedCellRevisions: { Due: 7, Ends: 3 },
        },
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Views" }));
    expect(within(screen.getByLabelText("Layout")).getByRole("option", { name: "timeline" })).toBeInTheDocument();
    expect(screen.getByLabelText("End date property")).toHaveValue("Ends");
  });
  it("pages a timeline from the day it shows after the date changes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    // Loaded just before midnight: the server resolved "today" to the 7th, and the clock has since moved on.
    vi.setSystemTime(new Date("2026-12-08T00:10:00Z"));
    data.columns.push(column("Ends", "date"));
    data.views.push({
      ...grid,
      id: "timeline",
      name: "Timeline",
      kind: "timeline",
      columnId: "Due",
      timeline: { endColumnId: "Ends", zoom: "week" },
    });
    data.timelineAnchor = "2026-12-07";
    show("timeline", {
      ...member,
      features: { expandedEmbeds: false, tableBoard: true, tableCalendar: true, tableTimeline: true },
    });
    const anchors = () =>
      vi.mocked(api).mock.calls.map(([path]) => new URL(path, "https://test").searchParams.get("anchor"));
    fireEvent.click(await screen.findByRole("button", { name: "Later" }));
    // The week zoom pages by half of its 56 days.
    await waitFor(() => expect(anchors()).toContain("2027-01-04"));
    expect(anchors()).not.toContain("2027-01-05");
  });
  it("blocks paging from the previous timeline while a selected view loads", async () => {
    const first: TableView = { ...grid, id: "first", name: "First", kind: "timeline", columnId: "Due" };
    data.views.push(first, { ...first, id: "second", name: "Second" });
    data.timelineAnchor = "2026-11-10";
    let release!: () => void;
    const pending = new Promise<void>((resolve) => (release = resolve));
    const read = vi.mocked(api).getMockImplementation()!;
    vi.mocked(api).mockImplementation(async (path, init) => {
      const params = new URL(path, "https://test").searchParams;
      if (params.get("viewId") !== "second") return read(path, init);
      await pending;
      const result = (await read(path, init)) as TableQueryResult;
      return { ...result, timelineAnchor: "2026-12-08" };
    });
    const secondAnchors = () =>
      vi.mocked(api).mock.calls.flatMap(([path]) => {
        const params = new URL(path, "https://test").searchParams;
        return params.get("viewId") === "second" ? [params.get("anchor")] : [];
      });

    show("first");
    const later = await screen.findByRole("button", { name: "Later" });
    fireEvent.change(screen.getByLabelText("Saved table view"), { target: { value: "second" } });
    await waitFor(() => expect(secondAnchors()).toContain("today"));
    for (const name of ["Earlier", "Today", "Later"]) {
      const button = screen.getByRole("button", { name });
      expect(button).toHaveAttribute("aria-disabled", "true");
      fireEvent.click(button);
    }
    expect(new Set(secondAnchors())).toEqual(new Set(["today"]));
    await act(async () => release());
    await waitFor(() => expect(later).toHaveAttribute("aria-disabled", "false"));
    fireEvent.click(later);
    await waitFor(() => expect(secondAnchors()).toContain("2027-01-05"));
  });
  it("reschedules waiting rows through the dependency relation and undoes the move", async () => {
    data.columns.push(column("Ends", "date"));
    data.views.push({
      ...grid,
      id: "timeline",
      name: "Timeline",
      kind: "timeline",
      columnId: "Due",
      timeline: { endColumnId: "Ends", zoom: "week", dependencyRelationId: "blocked", dependencyShift: "keepGap" },
    });
    data.relations = {
      definitions: [
        { version: 1, id: "blocked", name: "Blocked by", targetPageId: "table", multiple: true, revision: 1 },
      ],
      cells: [],
    };
    Object.assign(data.rows[0]!.cells, { Due: "2026-10-13", Ends: "2026-10-15" });
    Object.assign(data.rows[0]!.cellRevisions, { Due: 7, Ends: 3 });
    commandResults.reschedule_rows = {
      rowId: "row",
      revision: 9,
      changes: [
        { rowId: "row", before: { Due: "2026-10-13", Ends: "2026-10-15" }, expectedCellRevisions: { Due: 9, Ends: 9 } },
        { rowId: "next", before: { Due: "2026-10-20" }, expectedCellRevisions: { Due: 9, Ends: 0 } },
      ],
    };
    show("timeline", {
      ...member,
      features: { expandedEmbeds: false, tableTimeline: true, tableRelations: true },
    });
    fireEvent.keyDown(await screen.findByRole("button", { name: /^Alpha:/ }), { key: "ArrowRight" });
    await waitFor(() =>
      expect(writes[0]).toMatchObject({
        kind: "reschedule_rows",
        payload: {
          viewId: "timeline",
          expectedViewRevision: grid.revision,
          rowId: "row",
          values: { Due: "2026-10-14", Ends: "2026-10-16" },
          expectedCellRevisions: { Due: 7, Ends: 3 },
        },
      }),
    );
    expect(await screen.findByText("Moved 1 waiting row too.")).toBeInTheDocument();
    failure = new ApiClientError(409, "table_revision_conflict", "Timeline settings changed.");
    commandResults.reschedule_rows = { restored: 1, skipped: 1 };
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(writes[1]).toMatchObject({
        kind: "reschedule_rows",
        payload: {
          viewId: "timeline",
          expectedDateColumns: { start: "Due", end: "Ends" },
          undo: [
            {
              rowId: "row",
              values: { Due: "2026-10-13", Ends: "2026-10-15" },
              expectedCellRevisions: { Due: 9, Ends: 9 },
            },
            { rowId: "next", values: { Due: "2026-10-20" }, expectedCellRevisions: { Due: 9, Ends: 0 } },
          ],
        },
      }),
    );
    await waitFor(() => expect(screen.getByRole("button", { name: "Undo" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(writes[2]).toEqual(writes[1]));
    expect(
      await screen.findByText("Put back 1 row. Skipped 1 row that changed or could not be restored."),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Views" }));
    expect(screen.getByLabelText("Dependencies")).toHaveValue("blocked");
    expect(screen.getByLabelText("When a row moves")).toHaveValue("keepGap");
  });
  it("retries a lost response with the identical operation ID and lets viewers read without editing", async () => {
    failure = new ApiClientError(503, "busy", "Retry shortly.");
    show();
    fireEvent.change(await screen.findByLabelText("New row title"), { target: { value: "Once" } });
    fireEvent.click(screen.getByRole("button", { name: "Add row" }));
    await screen.findByRole("button", { name: "Retry saved operation" });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Refresh" })));
    expect(screen.getByRole("alert")).toHaveTextContent("The table update could not be confirmed.");
    expect(writes).toHaveLength(1);
    fireEvent.click(await screen.findByRole("button", { name: "Retry saved operation" }));
    await waitFor(() => expect(writes).toHaveLength(2));
    expect(writes[1]).toEqual(writes[0]);
  });
  it("renders viewers read-only and displays invalid view repair without retargeting", async () => {
    data.invalidView = true;
    show("board", { ...member, role: "viewer" });
    await screen.findByLabelText("Title");
    expect(screen.getByLabelText("Title")).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Add row" })).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("Showing all rows in Grid");
  });
});

it("isolates colon-containing cell draft pairs across remounts", async () => {
  data.columns = [column("c", "text"), column("b:c", "text")];
  const row = data.rows[0]!;
  data.rows = [{ ...row, id: "a:b", cells: { c: "First" }, cellRevisions: { c: 1 } }];
  show();
  const first = await screen.findByLabelText("c");
  fireEvent.focus(first);
  fireEvent.change(first, { target: { value: "First draft" } });
  data = { ...data, rows: [] };
  await act(async () => window.dispatchEvent(new Event("notes:workspace-event")));
  data = { ...data, rows: [{ ...row, id: "a", cells: { "b:c": "Second" }, cellRevisions: { "b:c": 1 } }] };
  await act(async () => window.dispatchEvent(new Event("notes:workspace-event")));
  const second = screen.getByLabelText("b:c");
  expect(second).toHaveValue("Second");
  fireEvent.focus(second);
  fireEvent.change(second, { target: { value: "Second draft" } });
  fireEvent.blur(second);
  await waitFor(() => expect(writes).toHaveLength(1));
  expect(writes[0]!.payload).toMatchObject({
    rowId: "a",
    values: { "b:c": "Second draft" },
    expectedCellRevisions: { "b:c": 1 },
  });
  data = { ...data, rows: [{ ...row, id: "a:b", cells: { c: "First" }, cellRevisions: { c: 1 } }] };
  await act(async () => window.dispatchEvent(new Event("notes:workspace-event")));
  expect(screen.getByLabelText("c")).toHaveValue("First draft");
});
it("drops focus-only snapshots when a filtered cell unmounts", async () => {
  show();
  fireEvent.focus(await screen.findByLabelText("Title"));
  const row = data.rows[0]!;
  data = { ...data, rows: [] };
  await act(async () => window.dispatchEvent(new Event("notes:workspace-event")));
  data = {
    ...data,
    revision: 2,
    rows: [{ ...row, cells: { ...row.cells, Title: "Remote" }, cellRevisions: { ...row.cellRevisions, Title: 2 } }],
  };
  await act(async () => window.dispatchEvent(new Event("notes:workspace-event")));
  expect(screen.getByLabelText("Title")).toHaveValue("Remote");
  expect(screen.queryByText(/Your edit is preserved/)).toBeNull();
  expect(writes).toHaveLength(0);
});

it.each(["saved", "conflict", "failed-refresh", "newer-edit"] as const)(
  "keeps task draft ownership through top-level Retry: %s",
  async (mode) => {
    const titleId = taskColumnFixture();
    const read = vi.mocked(api).getMockImplementation()!;
    const submissions: { operationId: string; expectedRevision: number; title: string }[] = [];
    let readsFail = false;
    vi.mocked(api).mockImplementation(async (path, init) => {
      if (path === "/api/task-lists/table/tasks/row") {
        const body = JSON.parse(String(init?.body));
        submissions.push(body);
        if (submissions.length === 1) throw new TypeError("response lost");
        if (submissions.length === 2 && (mode === "conflict" || mode === "failed-refresh")) {
          data = { ...data, revision: 2 };
          readsFail = mode === "failed-refresh";
          throw new ApiClientError(409, "table_revision_conflict", "Changed");
        }
        if (submissions.length === 2 && mode === "newer-edit") {
          const drafts = taskDrafts();
          drafts.set(cellDraftKey("row", titleId), {
            ...drafts.get(cellDraftKey("row", titleId))!,
            text: "Newer text",
          });
        }
        data.rows[0]!.cells[titleId] = body.title;
        return {};
      }
      if (readsFail && path.startsWith("/api/tables/table/query")) throw new TypeError("refresh down");
      return read(path, init);
    });
    show("", member, vi.fn(), true);
    const input = await screen.findByLabelText("Task");
    await waitFor(() => expect(input).toBeEnabled());
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "Retry text" } });
    fireEvent.blur(input);
    fireEvent.click(await screen.findByRole("button", { name: "Retry saved operation" }));
    await waitFor(() => expect(submissions).toHaveLength(2));
    expect(submissions[1]!.operationId).toBe(submissions[0]!.operationId);
    let refreshBlocked: boolean | undefined,
      rejectionVisible: boolean | undefined,
      retainedText: string | undefined,
      rejectedCount: number | undefined;
    if (mode === "failed-refresh") {
      await screen.findByText("The table could not be loaded.");
      refreshBlocked = (input as HTMLInputElement).disabled;
      rejectionVisible =
        screen.queryByText(
          "The task list changed. Your edit was not saved. Review the latest values before saving again.",
        ) !== null;
      rejectedCount = submissions.length;
      retainedText = (screen.getByLabelText("Recovered cell draft") as HTMLTextAreaElement).value;
      readsFail = false;
      fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    }
    if (mode === "conflict" || mode === "failed-refresh") {
      const save = await screen.findByRole("button", { name: "Save draft" });
      fireEvent.click(save);
    }
    const conflict = mode === "conflict" || mode === "failed-refresh";
    await waitFor(() => expect(submissions).toHaveLength(conflict ? 3 : 2));
    await waitFor(() => expect(screen.queryByLabelText("Pending cell edits") !== null).toBe(mode === "newer-edit"));
    expect(refreshBlocked).toBe(mode === "failed-refresh" ? true : undefined);
    expect(rejectionVisible).toBe(mode === "failed-refresh" ? true : undefined);
    expect(rejectedCount).toBe(mode === "failed-refresh" ? 2 : undefined);
    expect(retainedText).toBe(mode === "failed-refresh" ? "Retry text" : undefined);

    expect(submissions.length > 2 && submissions[2]!.operationId !== submissions[0]!.operationId).toBe(conflict);
    expect(submissions.at(-1)!.expectedRevision).toBe(conflict ? 2 : 1);
    expect((screen.queryByLabelText("Recovered cell draft") as HTMLTextAreaElement | null)?.value).toBe(
      mode === "newer-edit" ? "Newer text" : undefined,
    );
  },
);
it("shows an active unsaved indicator without duplicate recovery controls", async () => {
  show();
  const input = await screen.findByLabelText("Title");
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: "Active text" } });
  expect(screen.getByText("Unsaved edit")).toBeInTheDocument();
  expect(screen.queryByLabelText("Recovered cell draft")).toBeNull();
  const read = vi.mocked(api).getMockImplementation()!;
  vi.mocked(api).mockImplementation((path, init) =>
    path.startsWith("/linked?")
      ? Promise.reject(new ApiClientError(503, "unavailable", "Try later"))
      : read(path, init),
  );
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() => expect(input).toBeDisabled());
  expect(await screen.findByLabelText("Recovered cell draft")).toHaveValue("Active text");
  expect(writes).toHaveLength(0);
});

it("retires the saved-operation Retry when another edit supersedes its draft", async () => {
  show();
  const input = await screen.findByLabelText("Title");
  await waitFor(() => expect(input).toBeEnabled());
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: "Earlier" } });
  failure = new ApiClientError(503, "busy", "Uncertain update");
  fireEvent.blur(input);
  await screen.findByRole("button", { name: "Retry saved operation" });
  const drafts = new CellDraftMap({ account: "owner\0workspace", host: "/linked", tableId: "table", generation: 1 });
  const key = cellDraftKey("row", "Title");
  act(() => {
    drafts.set(key, { ...drafts.get(key)!, text: "Newer text" });
  });
  await waitFor(() => expect(screen.queryByRole("button", { name: "Retry saved operation" })).toBeNull());
  expect(screen.getByLabelText("Recovered cell draft")).toHaveValue("Newer text");
  expect(writes).toHaveLength(1);
});
it("reveals a focused draft when a remote column type replaces its input", async () => {
  show();
  const input = await screen.findByLabelText("Title");
  await waitFor(() => expect(input).toBeEnabled());
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: "Recover this text" } });
  data = {
    ...data,
    revision: 2,
    columns: data.columns.map((property) => (property.id === "Title" ? { ...property, type: "formula" } : property)),
  };
  await act(async () => window.dispatchEvent(new Event("notes:workspace-event")));
  expect(screen.queryByLabelText("Title")).toBeNull();
  expect(screen.getByLabelText("Recovered cell draft")).toHaveValue("Recover this text");
  expect(screen.getByText("Incompatible column. Text recovery only.")).toBeInTheDocument();
  expect(writes).toHaveLength(0);
});
it("automatically verifies a transiently failed linked read without replaying its draft", async () => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0);
  show();
  await act(async () => {});
  const input = screen.getByLabelText("Title");
  expect(input).toBeEnabled();
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: "Unsaved" } });
  vi.mocked(api).mockRejectedValueOnce(new TypeError("read failed"));
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Refresh" })));
  expect(input).toBeDisabled();
  expect(screen.getByLabelText("Recovered cell draft")).toHaveValue("Unsaved");
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  expect(input).toBeEnabled();
  expect(writes).toHaveLength(0);
});

it("pauses a canonical background read failure and automatically verifies before resuming", async () => {
  render(<CollaborativeTablePage page={{ id: "table", title: "Roadmap" }} member={member} onSelectPage={vi.fn()} />);
  const input = await screen.findByLabelText("Title");
  await waitFor(() => expect(input).toBeEnabled());
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0);
  const read = vi.mocked(api).getMockImplementation()!;
  let attempts = 0;
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (!init?.method && ++attempts === 1) throw new ApiClientError(503, "temporary", "Background reload unavailable");
    return read(path, init);
  });
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: "Unsaved local text" } });
  await act(async () => {
    window.dispatchEvent(new CustomEvent("notes:workspace-event"));
  });
  expect(input).toBeDisabled();
  expect(input).toHaveValue("Unsaved local text");
  expect(screen.getByText("Background reload unavailable")).toBeInTheDocument();
  expect(AuthorizedTableSocket.instances).toHaveLength(1);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(999);
  });
  expect(attempts).toBe(1);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(input).toBeEnabled();
  expect(input).toHaveValue("Unsaved local text");
  expect(writes).toHaveLength(0);
  expect(attempts).toBe(2);
});

it("keeps recovery Save disabled when a successful invalidation precedes the busy conflict refresh", async () => {
  taskColumnFixture();
  const read = vi.mocked(api).getMockImplementation()!;
  let releaseRefresh!: () => void;
  const held = new Promise<void>((resolve) => {
    releaseRefresh = resolve;
  });
  let conflict = false,
    reads = 0;
  const attempts: { operationId: string; expectedRevision: number }[] = [];
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (path === "/api/task-lists/table/tasks/row") {
      attempts.push(JSON.parse(String(init?.body)));
      if (attempts.length === 1) throw new TypeError("Response lost");
      if (attempts.length === 2) {
        data = { ...data, revision: 2 };
        conflict = true;
        window.dispatchEvent(new CustomEvent("notes:workspace-event"));
        throw new ApiClientError(409, "table_revision_conflict", "Task revision changed");
      }
      return {};
    }
    if (conflict && path.startsWith("/api/tables/table/query") && ++reads === 2) await held;
    return read(path, init);
  });
  show("", member, vi.fn(), true);
  const input = await screen.findByLabelText("Task");
  await waitFor(() => expect(input).toBeEnabled());
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: "Preserved busy draft" } });
  fireEvent.blur(input);
  fireEvent.click(await screen.findByRole("button", { name: "Retry saved operation" }));
  await waitFor(() => expect(reads).toBe(2));
  // An older read cannot clear the later conflict requirement, even while busy also guards dispatch.
  expect(screen.queryByRole("button", { name: "Save draft" })).toBeNull();
  expect(screen.getByText("Editing is unavailable. Your text is preserved.")).toBeVisible();
  expect(attempts).toHaveLength(2);
  await act(async () => {
    releaseRefresh();
  });
  await waitFor(() => expect(screen.getByRole("button", { name: "Save draft" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
  await waitFor(() => expect(attempts).toHaveLength(3));
  expect(attempts[1]!.operationId).toBe(attempts[0]!.operationId);
  expect(attempts[2]!.operationId).not.toBe(attempts[1]!.operationId);
  expect(attempts[2]!.expectedRevision).toBe(2);
  await waitFor(() => expect(screen.queryByLabelText("Pending cell edits")).toBeNull());
});

it("retains task conflict feedback across later successful background verification", async () => {
  taskColumnFixture();
  const read = vi.mocked(api).getMockImplementation()!;
  let attempts = 0;
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (path === "/api/task-lists/table/tasks/row") {
      attempts++;
      if (attempts === 1) {
        data = { ...data, revision: 2 };
        throw new ApiClientError(409, "table_revision_conflict", "Conflict");
      }
      return {};
    }
    return read(path, init);
  });
  show("", member, vi.fn(), true);
  const input = await screen.findByLabelText("Task");
  await waitFor(() => expect(input).toBeEnabled());
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: "Preserved conflict text" } });
  fireEvent.blur(input);
  const message = "The task list changed. Your edit was not saved. Review the latest values before saving again.";
  await screen.findByText(message);
  await act(async () => {
    window.dispatchEvent(new CustomEvent("notes:workspace-event"));
  });
  expect(screen.getByText(message)).toBeVisible();
  expect(input).toHaveValue("Preserved conflict text");
  fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
  await waitFor(() => expect(attempts).toBe(2));
  await waitFor(() => expect(screen.queryByText(message)).not.toBeInTheDocument());
});

it("retires a failed canonical extent on explicit Refresh without leaving gaps in new requests", async () => {
  const rows = Array.from({ length: 350 }, (_, index) => ({
    ...data.rows[0]!,
    id: `row-${index}`,
    cells: { Title: `Row ${index}` },
  }));
  data = { ...data, columns: [column("Title", "text")], rows, rowCount: rows.length };
  const offsets: number[] = [];
  let fail = true;
  vi.mocked(api).mockImplementation(async (path) => {
    const params = new URL(path, "https://test").searchParams;
    const offset = Number(params.get("cursor") ?? 0);
    offsets.push(offset);
    if (offset === 200 && fail) {
      fail = false;
      throw new ApiClientError(503, "temporary", "Page failed");
    }
    return {
      ...data,
      rows: rows.slice(offset, offset + 100),
      nextCursor: offset + 100 < rows.length ? String(offset + 100) : null,
    };
  });
  render(<CollaborativeTablePage page={{ id: "table", title: "Table" }} member={member} onSelectPage={vi.fn()} />);
  await waitFor(() => expect(screen.getAllByLabelText("Title")).toHaveLength(100));
  fireEvent.click(screen.getByRole("button", { name: "Load more rows" }));
  await waitFor(() => expect(screen.getAllByLabelText("Title")).toHaveLength(200));
  vi.useFakeTimers();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Load more rows" }));
  });
  expect(screen.getByText("Page failed")).toBeVisible();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  });
  expect(screen.getAllByLabelText("Title")).toHaveLength(100);
  const afterRefresh = offsets.length;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
  expect(screen.getAllByLabelText("Title")).toHaveLength(100);
  expect(offsets).toHaveLength(afterRefresh);
  for (const count of [200, 300, 350]) {
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Load more rows" })));
    expect(screen.getAllByLabelText("Title")).toHaveLength(count);
  }
  expect(screen.getAllByLabelText("Title").map((input) => (input as HTMLInputElement).value)).toEqual(
    rows.slice(0, 350).map((row) => row.cells.Title),
  );
  expect(offsets.at(-1)).toBe(300);
}, 15_000);

it("remembers query, month, row title and unfinished settings separately for each view", async () => {
  data.views = data.views.map((view) => ({ ...view, visibleColumnIds: data.columns.map((item) => item.id) }));
  show("grid");
  const select = await screen.findByLabelText("Saved table view");
  await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
  fireEvent.change(screen.getByLabelText("Search table"), { target: { value: "Alpha" } });
  await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
  fireEvent.change(screen.getByLabelText("New row title"), { target: { value: "Grid row draft" } });
  fireEvent.click(screen.getByRole("button", { name: "Properties" }));
  fireEvent.change(screen.getByLabelText("New property name"), { target: { value: "Grid property draft" } });
  fireEvent.click(screen.getByRole("button", { name: "Views" }));
  fireEvent.change(screen.getByLabelText("View name"), { target: { value: "Grid settings draft" } });
  fireEvent.change(select, { target: { value: "calendar" } });
  await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
  expect(screen.getByLabelText("Search table")).toHaveValue("");
  expect(screen.getByLabelText("New row title")).toHaveValue("");
  expect(screen.queryByLabelText("View name")).not.toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("Calendar month"), { target: { value: "2027-03" } });
  await waitFor(() => expect(screen.getByRole("button", { name: "Properties" })).toBeEnabled());
  fireEvent.change(screen.getByLabelText("New row title"), { target: { value: "Calendar row draft" } });
  fireEvent.click(screen.getByRole("button", { name: "Properties" }));
  fireEvent.change(screen.getByLabelText("New property name"), { target: { value: "Calendar property draft" } });
  fireEvent.change(select, { target: { value: "grid" } });
  await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
  expect(screen.getByLabelText("Search table")).toHaveValue("Alpha");
  expect(screen.getByLabelText("New row title")).toHaveValue("Grid row draft");
  expect(screen.getByLabelText("View name")).toHaveValue("Grid settings draft");
  fireEvent.click(screen.getByRole("button", { name: "Properties" }));
  expect(screen.getByLabelText("New property name")).toHaveValue("Grid property draft");
  fireEvent.change(select, { target: { value: "calendar" } });
  await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
  expect(screen.getByLabelText("Calendar month")).toHaveValue("2027-03");
  expect(screen.getByLabelText("New row title")).toHaveValue("Calendar row draft");
  expect(screen.getByLabelText("New property name")).toHaveValue("Calendar property draft");
  expect(writes).toHaveLength(0);
});

it("keeps a busy-only rejection separate from an existing conflict notice", async () => {
  data.rows[0]!.detailPageId = null;
  show();
  const input = await screen.findByLabelText("Title");
  await waitFor(() => expect(input).toBeEnabled());
  failure = new ApiClientError(409, "table_revision_conflict", "Conflict");
  fireEvent.change(screen.getByLabelText("New row title"), { target: { value: "Retain title" } });
  fireEvent.click(screen.getByRole("button", { name: "Add row" }));
  const message = "The table changed. Your edit was not saved. Review the latest values before saving again.";
  await screen.findByText(message);
  expect(screen.getByLabelText("New row title")).toHaveValue("Retain title");
  const release = delayNextCommand();
  fireEvent.click(screen.getByRole("button", { name: "Delete row" }));
  await waitFor(() => expect(writes).toHaveLength(2));
  fireEvent.submit(screen.getByLabelText("New row title").closest("form")!);
  expect(screen.getByText("A save is already in progress. Wait for it to finish.")).toBeVisible();
  expect(screen.getByText(message)).toBeVisible();
  expect(screen.getByLabelText("New row title")).toHaveValue("Retain title");
  await act(async () => release());
  await waitFor(() => expect(screen.getByRole("button", { name: "Add row" })).toBeEnabled());
  expect(screen.getByText(message)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Dismiss notice" }));
  expect(screen.queryByText(message)).not.toBeInTheDocument();
  expect(screen.getByLabelText("New row title")).toHaveValue("Retain title");
});

it("keeps row titles scoped to their view when a save completes after switching", async () => {
  show();
  await waitFor(() => expect(screen.getByRole("button", { name: "Add row" })).toBeEnabled());
  fireEvent.change(screen.getByLabelText("New row title"), { target: { value: "Submitted All rows" } });
  const release = delayNextCommand();
  fireEvent.click(screen.getByRole("button", { name: "Add row" }));
  await waitFor(() => expect(writes).toHaveLength(1));
  fireEvent.change(screen.getByLabelText("Saved table view"), { target: { value: "grid" } });
  await screen.findByLabelText("New row title");
  fireEvent.change(screen.getByLabelText("New row title"), { target: { value: "Unrelated grid title" } });
  await act(async () => release());
  await waitFor(() => expect(screen.getByRole("button", { name: "Add row" })).toBeEnabled());
  expect(screen.getByLabelText("New row title")).toHaveValue("Unrelated grid title");
  fireEvent.change(screen.getByLabelText("Saved table view"), { target: { value: "" } });
  await waitFor(() => expect(screen.getByRole("button", { name: "Add row" })).toBeEnabled());
  expect(screen.getByLabelText("New row title")).toHaveValue("");
  expect(writes).toHaveLength(1);
});

it("does not let superseded socket verification authorize a still-pending view query", async () => {
  render(<CollaborativeTablePage page={{ id: "table", title: "Table" }} member={member} onSelectPage={vi.fn()} />);
  const input = await screen.findByLabelText("Title");
  await waitFor(() => expect(input).toBeEnabled());
  const read = vi.mocked(api).getMockImplementation()!;
  let releaseOld!: (value: TableQueryResult) => void, releaseNew!: (value: TableQueryResult) => void;
  let count = 0;
  vi.mocked(api).mockImplementation((path, init) => {
    if (path.startsWith("/api/tables/table/coverage") && ++count === 1)
      return new Promise((resolve) => {
        releaseOld = resolve;
      });
    if (path.startsWith("/api/tables/table/query") && ++count === 2)
      return new Promise((resolve) => {
        releaseNew = resolve;
      });
    return read(path, init);
  });
  await act(async () => {
    AuthorizedTableSocket.instances[0]!.dispatchEvent(new MessageEvent("message", { data: '{"type":"table-ready"}' }));
  });
  fireEvent.change(screen.getByLabelText("Search table"), { target: { value: "Fresh query" } });
  await act(async () => {
    releaseOld(data);
  });
  await waitFor(() => expect(count).toBe(2));
  expect(input).toBeDisabled();
  await act(async () => {
    releaseNew(data);
  });
  await waitFor(() => expect(input).toBeEnabled());
  expect(AuthorizedTableSocket.instances).toHaveLength(1);
});

it.each([false, true])(
  "acknowledges only the captured row title on saved-operation Retry; task %s",
  async (taskList) => {
    if (taskList) taskColumnFixture();
    const read = vi.mocked(api).getMockImplementation()!;
    const submissions: Record<string, unknown>[] = [];
    vi.mocked(api).mockImplementation(async (path, init) => {
      if ((path.endsWith("/commands") || path.endsWith("/tasks")) && init?.method === "POST") {
        submissions.push(JSON.parse(String(init.body)));
        if (submissions.length === 1) throw new ApiClientError(503, "temporary", "Uncertain row creation");
        return { result: {} };
      }
      return read(path, init);
    });
    show("", member, vi.fn(), taskList);
    const title = await screen.findByLabelText("New row title");
    await waitFor(() => expect(screen.getByRole("button", { name: "Add row" })).toBeEnabled());
    fireEvent.change(title, { target: { value: "Captured creation" } });
    fireEvent.click(screen.getByRole("button", { name: "Add row" }));
    const retry = await screen.findByRole("button", { name: "Retry saved operation" });
    fireEvent.change(title, { target: { value: "Newer row title" } });
    await waitFor(() => expect(retry).toBeEnabled());
    fireEvent.click(retry);
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Retry saved operation" })).not.toBeInTheDocument(),
    );
    expect(submissions).toHaveLength(2);
    expect(submissions[1]).toEqual(submissions[0]);
    expect(title).toHaveValue("Newer row title");
    expect(writes).toHaveLength(0);
  },
);

it.each(["view", "property"] as const)(
  "retains the original %s revision after leaving and returning to a view",
  async (kind) => {
    show("grid");
    const selected = await screen.findByLabelText("Saved table view");
    await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: kind === "view" ? "Views" : "Properties" }));
    fireEvent.change(screen.getByLabelText(kind === "view" ? "View name" : "Name for Title"), {
      target: { value: "Unsubmitted settings" },
    });
    fireEvent.change(selected, { target: { value: "" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
    if (kind === "view")
      data.views = data.views.map((view) =>
        view.id === "grid" ? { ...view, name: "Remote grid", revision: 2 } : view,
      );
    else
      data.columns = data.columns.map((item) =>
        item.id === "Title" ? { ...item, name: "Remote title", revision: 2 } : item,
      );
    fireEvent.change(selected, { target: { value: "grid" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
    const input = screen.getByLabelText(kind === "view" ? "View name" : "Name for Remote title");
    expect(input).toHaveValue("Unsubmitted settings");
    expect(screen.getByText("These settings changed while you were editing.")).toBeVisible();
    if (kind === "view") fireEvent.click(screen.getByRole("button", { name: "Save view" }));
    else fireEvent.blur(input);
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]!.payload).toMatchObject({ revision: 1, name: "Unsubmitted settings" });
    await screen.findByText(
      "The table changed. Your edit was not saved. Review the latest values before saving again.",
    );
    expect(input).toHaveValue("Unsubmitted settings");
    expect(
      kind === "view"
        ? data.views.find((view) => view.id === "grid")!.name
        : data.columns.find((item) => item.id === "Title")!.name,
    ).toBe(kind === "view" ? "Remote grid" : "Remote title");
  },
);

it.each(["grid", ""])("acknowledges submitted view settings after success for %s", async (initial) => {
  show(initial);
  await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "Views" }));
  fireEvent.change(screen.getByLabelText("View name"), { target: { value: "Submitted view name" } });
  fireEvent.click(screen.getByRole("button", { name: "Save view" }));
  await waitFor(() => expect(screen.queryByLabelText("View name")).not.toBeInTheDocument());
  fireEvent.click(screen.getByRole("button", { name: "Views" }));
  expect(screen.getByLabelText("View name")).toHaveValue(initial ? "Submitted view name" : "New view");
  expect(screen.queryByText("These settings changed while you were editing.")).toBeNull();
  fireEvent.change(screen.getByLabelText("View name"), { target: { value: "Second edit" } });
  fireEvent.click(screen.getByRole("button", { name: "Save view" }));
  await waitFor(() => expect(writes).toHaveLength(2));
  expect(writes[1]!.payload.revision).toBe(initial ? 2 : undefined);
});
it("acknowledges view settings on saved Retry without clearing newer text", async () => {
  show("grid");
  await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "Views" }));
  fireEvent.change(screen.getByLabelText("View name"), { target: { value: "Submitted view" } });
  failure = new ApiClientError(503, "temporary", "Unknown result");
  fireEvent.click(screen.getByRole("button", { name: "Save view" }));
  const retry = await screen.findByRole("button", { name: "Retry saved operation" });
  await waitFor(() => expect(retry).toBeEnabled());
  fireEvent.change(screen.getByLabelText("View name"), { target: { value: "Newer settings" } });
  fireEvent.click(retry);
  await waitFor(() => expect(writes).toHaveLength(2));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Retry saved operation" })).toBeNull());
  expect(screen.getByLabelText("View name")).toHaveValue("Newer settings");
  expect(screen.getByText("Saved the earlier submission. Newer settings are still unsaved.")).toBeVisible();
  expect(writes[1]).toEqual(writes[0]);
});
it("retains a deliberate canonical extent across an unchanged refresh", async () => {
  const rows = Array.from({ length: 350 }, (_, i) => ({ ...data.rows[0]!, id: `p${i}`, cells: { Title: `Row ${i}` } }));
  data = { ...data, columns: [column("Title", "text")], rows, rowCount: 350 };
  let release: (() => void) | undefined,
    delay = false;
  const offsets: number[] = [];
  vi.mocked(api).mockImplementation(async (path) => {
    const offset = Number(new URL(path, "https://test").searchParams.get("cursor") ?? 0);
    offsets.push(offset);
    if (delay && offset === 0) {
      delay = false;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
    return {
      ...data,
      rows: rows.slice(offset, offset + 100),
      nextCursor: offset + 100 < 350 ? String(offset + 100) : null,
    };
  });
  render(<CollaborativeTablePage page={{ id: "table", title: "Table" }} member={member} onSelectPage={vi.fn()} />);
  await waitFor(() => expect(screen.getAllByLabelText("Title")).toHaveLength(100));
  await waitFor(() => expect(screen.getAllByLabelText("Title")[0]).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "Load more rows" }));
  await waitFor(() => expect(screen.getAllByLabelText("Title")).toHaveLength(200));
  delay = true;
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() => expect(release).toBeDefined());
  fireEvent.click(screen.getByRole("button", { name: "Load more rows" }));
  await act(async () => release!());
  await waitFor(() => expect(screen.getAllByLabelText("Title")).toHaveLength(300));
  expect(screen.getAllByLabelText("Title").map((input) => (input as HTMLInputElement).value)).toEqual(
    rows.slice(0, 300).map((row) => row.cells.Title),
  );
  expect(offsets.slice(-3)).toEqual([0, 100, 200]);
});
it.each([
  { task: false, mode: "settle" },
  { task: true, mode: "settle" },
  { task: false, mode: "replace" },
  { task: true, mode: "replace" },
  { task: false, mode: "purge" },
  { task: true, mode: "purge" },
])("acknowledges only the captured draft after owner retirement: $task $mode", async ({ task, mode }) => {
  const titleId = task ? taskColumnFixture() : "Title";
  const original = vi.mocked(api).getMockImplementation()!;
  let release!: () => void,
    sent = false,
    committed = false;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.mocked(api).mockImplementation(async (path, init) => {
    if ((path.endsWith("/commands") || path.endsWith("/tasks/row")) && init?.method !== undefined) {
      sent = true;
      await pending;
      committed = true;
      data.rows[0]!.cells[titleId] = "Saved after retirement";
      return { result: {}, revision: 2 };
    }
    return original(path, init);
  });
  const component = render(
    <CollaborativeTablePage
      page={{ id: "table", title: "Table", taskList: task }}
      member={member}
      queryBase={task ? undefined : "/linked"}
      onSelectPage={vi.fn()}
    />,
  );
  const input = await screen.findByLabelText(task ? "Task" : "Title");
  await waitFor(() => expect(input).toBeEnabled());
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: "Saved after retirement" } });
  fireEvent.blur(input);
  await waitFor(() => expect(sent).toBe(true));
  const map = new CellDraftMap({
    account: "owner\0workspace",
    host: task ? "table" : "/linked",
    tableId: "table",
    generation: 1,
  });
  const key = cellDraftKey("row", titleId);
  expect(map.get(key)?.operationId).toBeTruthy();
  if (mode === "replace") map.set(key, { ...map.get(key)!, text: "Newer shared edit" });
  if (mode === "purge") purgeCellDrafts("owner\0workspace");
  component.rerender(
    <CollaborativeTablePage
      page={{ id: "replacement", title: "Other", taskList: task }}
      member={member}
      queryBase={task ? undefined : "/replacement"}
      onSelectPage={vi.fn()}
    />,
  );
  await act(async () => release());
  expect(committed).toBe(true);
  expect(map.get(key)?.text).toBe(mode === "replace" ? "Newer shared edit" : undefined);
});
it("keeps settings Close usable after viewer downgrade and preserves its text", async () => {
  const component = render(
    <CollaborativeTablePage
      page={{ id: "table", title: "Table" }}
      member={member}
      queryBase="/linked"
      onSelectPage={vi.fn()}
    />,
  );
  await waitFor(() => expect(screen.getByRole("button", { name: "Properties" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "Properties" }));
  fireEvent.change(screen.getByLabelText("New property name"), { target: { value: "Retained property" } });
  component.rerender(
    <CollaborativeTablePage
      page={{ id: "table", title: "Table" }}
      member={{ ...member, role: "viewer" }}
      queryBase="/linked"
      onSelectPage={vi.fn()}
    />,
  );
  expect(screen.getByLabelText("Name for Title")).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Close settings" }));
  expect(screen.queryByLabelText("Name for Title")).toBeNull();
  component.rerender(
    <CollaborativeTablePage
      page={{ id: "table", title: "Table" }}
      member={member}
      queryBase="/linked"
      onSelectPage={vi.fn()}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Properties" }));
  expect(screen.getByLabelText("New property name")).toHaveValue("Retained property");
  expect(writes).toHaveLength(0);
});
it("ignores irrelevant workspace events while conservatively refreshing unknown details", async () => {
  show();
  await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
  vi.mocked(api).mockClear();
  await act(async () => {
    for (const type of ["comments-invalidated", "notifications-invalidated", "jobs-invalidated"])
      window.dispatchEvent(new CustomEvent("notes:workspace-event", { detail: { type, pageId: "table" } }));
  });
  expect(vi.mocked(api)).not.toHaveBeenCalled();
  await act(async () => {
    window.dispatchEvent(new CustomEvent("notes:workspace-event", { detail: { type: "unknown" } }));
  });
  expect(vi.mocked(api)).toHaveBeenCalledOnce();
});
it.each([false, true])(
  "shares an own-save broadcast with committed network coverage; broadcast %s",
  async (broadcast) => {
    render(<CollaborativeTablePage page={{ id: "table", title: "Table" }} member={member} onSelectPage={vi.fn()} />);
    const input = await screen.findByLabelText("Title");
    await waitFor(() => expect(input).toBeEnabled());
    const original = vi.mocked(api).getMockImplementation()!;
    let reads = 0;
    vi.mocked(api).mockImplementation(async (path, init) => {
      if (path.endsWith("/commands")) {
        const result = await original(path, init);
        if (broadcast)
          AuthorizedTableSocket.instances[0]!.dispatchEvent(
            new MessageEvent("message", {
              data: JSON.stringify({
                type: "table-changed",
                generation: 1,
                revision: 2,
                operationId: writes.at(-1)!.operationId,
              }),
            }),
          );
        return result;
      }
      reads++;
      return original(path, init);
    });
    fireEvent.click(screen.getByLabelText("Check"));
    await waitFor(() => expect(screen.getByLabelText("Check")).toBeEnabled());
    expect(writes).toHaveLength(1);
    expect(reads).toBe(1);
  },
);

it.each(["saved", "conflict"] as const)("releases busy during continuous refresh invalidation: %s", async (mode) => {
  show();
  await waitFor(() => expect(screen.getByLabelText("Check")).toBeEnabled());
  const original = vi.mocked(api).getMockImplementation()!;
  const finishes: Array<(value: TableQueryResult) => void> = [];
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (path.endsWith("/commands")) return original(path, init);
    return new Promise<TableQueryResult>((resolve) => finishes.push(resolve));
  });
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0);
  if (mode === "conflict") failure = new ApiClientError(409, "table_revision_conflict", "Rejected edit");
  await act(async () => {
    fireEvent.click(screen.getByLabelText("Check"));
  });
  expect(finishes).toHaveLength(1);
  for (let pass = 0; pass < 2; pass++)
    await act(async () => {
      window.dispatchEvent(new CustomEvent("notes:workspace-event", { detail: { type: "workspace-invalidated" } }));
      finishes.shift()!({ ...data });
    });
  expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled();
  // Committed and rejected saves both require current data; neither keeps the mutation busy.
  expect(screen.getByLabelText("Check")).toBeDisabled();
  expect(
    screen.getByText(
      mode === "saved"
        ? "Saved. Refreshing the latest table data…"
        : "The table changed. Your edit was not saved. Review the latest values before saving again.",
    ),
  ).toBeVisible();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
    finishes.shift()!({ ...data });
  });
  expect(screen.getByLabelText("Check")).toBeEnabled();
  expect(writes).toHaveLength(1);
});
it("clears a successfully copied view's submitted form without changing the selected view", async () => {
  show("grid");
  await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "Views" }));
  fireEvent.change(screen.getByLabelText("View name"), { target: { value: "Draft copy" } });
  fireEvent.click(screen.getByRole("button", { name: "Save as new view" }));
  await waitFor(() => expect(screen.queryByLabelText("View name")).toBeNull());
  fireEvent.click(screen.getByRole("button", { name: "Views" }));
  expect(screen.getByLabelText("View name")).toHaveValue("Grid");
  expect(screen.getByLabelText("Saved table view")).toHaveValue("grid");
  expect(writes[0]!.payload.id).toBeUndefined();
});

it("reconnects immediately after observing a generation transition through invalidation", async () => {
  render(<CollaborativeTablePage page={{ id: "table", title: "Table" }} member={member} onSelectPage={vi.fn()} />);
  const input = await screen.findByLabelText("Title");
  await waitFor(() => expect(input).toBeEnabled());
  const socket = AuthorizedTableSocket.instances[0]!;
  vi.useFakeTimers();
  data = { ...data, generation: 2 };
  await act(async () => {
    socket.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify({ type: "table-changed", revision: data.revision }) }),
    );
  });
  expect(socket.readyState).toBe(3);
  expect(input).toBeDisabled();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
  expect(AuthorizedTableSocket.instances).toHaveLength(2);
  expect(screen.getByLabelText("Title")).toBeEnabled();
});

it.each([false, true])("releases a committed save before its delayed refresh: task %s", async (task) => {
  if (task) taskColumnFixture();
  show("", member, vi.fn(), task);
  const label = task ? "Task" : "Title";
  await waitFor(() => expect(screen.getByLabelText(label)).toBeEnabled());
  const original = vi.mocked(api).getMockImplementation()!;
  let finish!: () => void;
  let mutations = 0;
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (init?.method) {
      mutations++;
      return { generation: data.generation, revision: 2, result: {} };
    }
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
    return original(path, init);
  });
  const input = screen.getByLabelText(label);
  await act(async () => {
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "Committed" } });
    fireEvent.blur(input);
  });
  expect(mutations).toBe(1);
  expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled();
  expect(screen.getByText("Saved. Refreshing the latest table data…")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Retry saved operation" })).toBeNull();
  // The refresh remains unresolved; the mutation's busy lifetime has already ended.
  expect(finish).toBeDefined();
  await act(async () => finish());
  expect(mutations).toBe(1);
});
it.each([true, false])("uses only authority generation for committed coverage, metadata %s", async (metadata) => {
  data = { ...data, revision: 100 };
  show();
  await waitFor(() => expect(screen.getByLabelText("Check")).toBeEnabled());
  const original = vi.mocked(api).getMockImplementation()!;
  let reads = 0;
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (init?.method) return { ...(metadata ? { generation: 2 } : {}), revision: 2, result: {}, replayed: true };
    reads++;
    data = { ...data, generation: 2, revision: 2 };
    return original(path, init);
  });
  await act(async () => {
    fireEvent.click(screen.getByLabelText("Check"));
  });
  expect(reads).toBe(1);
  expect(screen.queryByRole("button", { name: "Retry saved operation" })).toBeNull();
});
it.each([false, true])("deduplicates a covered remote task event, own %s", async (own) => {
  taskColumnFixture();
  show("", member, vi.fn(), true);
  await waitFor(() => expect(screen.getByLabelText("Task")).toBeEnabled());
  const original = vi.mocked(api).getMockImplementation()!;
  let reads = 0;
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (init?.method) return { generation: 1, revision: 2, result: {} };
    reads++;
    data = { ...data, revision: 2 };
    return original(path, init);
  });
  const changed = {
    type: "task-list-invalidated",
    pageId: "table",
    generation: 1,
    revision: 2,
    operationId: own ? "own" : "remote",
  };
  await act(async () => {
    window.dispatchEvent(new CustomEvent("notes:workspace-event", { detail: changed }));
  });
  expect(reads).toBe(1);
  await act(async () => {
    window.dispatchEvent(new CustomEvent("notes:workspace-event", { detail: changed }));
  });
  expect(reads).toBe(1);
  await act(async () => {
    window.dispatchEvent(new CustomEvent("notes:workspace-event", { detail: { ...changed, forceRefresh: true } }));
  });
  expect(reads).toBe(2);
});

it("restores the original jitter function after every earlier test", () => {
  expect(Math.random).toBe(originalRandom);
});

it("keeps a committed mutation certain when its separate refresh fails and retries", async () => {
  show();
  await waitFor(() => expect(screen.getByLabelText("Check")).toBeEnabled());
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0);
  const original = vi.mocked(api).getMockImplementation()!;
  let reads = 0;
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (!init?.method && ++reads === 1) throw new ApiClientError(503, "read_unavailable", "Refresh dependency failed");
    return original(path, init);
  });
  await act(async () => fireEvent.click(screen.getByLabelText("Check")));
  expect(writes).toHaveLength(1);
  expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled();
  expect(screen.getByText("Saved. The latest table data could not be refreshed. Retrying…")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Retry saved operation" })).toBeNull();
  expect(screen.getByLabelText("Check")).toBeDisabled();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(reads).toBe(2);
  expect(writes).toHaveLength(1);
  expect(screen.getByLabelText("Check")).toBeEnabled();
});
it("turns a second canonical cursor churn into pending freshness with its extent retained", async () => {
  const rows = Array.from({ length: 200 }, (_, i) => ({
    ...data.rows[0]!,
    id: `churn-${i}`,
    cells: { Title: `Row ${i}` },
  }));
  data = { ...data, columns: [column("Title", "text")], rows, rowCount: rows.length };
  let pages = 0,
    refreshes = 0;
  let release!: () => void;
  vi.mocked(api).mockImplementation(async (path) => {
    const cursor = new URL(path, "https://test").searchParams.get("cursor");
    if (cursor) {
      pages++;
      return { ...data, revision: pages === 1 ? 2 : 3, rows: rows.slice(100), nextCursor: null };
    }
    refreshes++;
    if (pages >= 2)
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    return { ...data, revision: Math.min(pages + 1, 3), rows: rows.slice(0, 100), nextCursor: "100" };
  });
  render(<CollaborativeTablePage page={{ id: "table", title: "Table" }} member={member} onSelectPage={vi.fn()} />);
  await waitFor(() => expect(screen.getAllByLabelText("Title")[0]).toBeEnabled());
  vi.useFakeTimers();
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Load more rows" })));
  expect(pages).toBe(2);
  expect(refreshes).toBe(4);
  expect(screen.getAllByLabelText("Title")).toHaveLength(100);
  expect(screen.getByText("The table is changing. Refreshing the latest data…")).toBeVisible();
  expect(screen.getAllByLabelText("Title")[0]).toBeDisabled();
  expect(screen.queryByRole("alert")).toBeNull();
  await act(async () => release());
  expect(pages).toBe(3);
  expect(refreshes).toBe(4);
  expect(screen.getAllByLabelText("Title")).toHaveLength(200);
  expect(screen.getAllByLabelText("Title")[0]).toBeEnabled();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(pages + refreshes).toBe(7);
});

it("pauses the old generation's permit immediately after a rebuilt table commits", async () => {
  data = { ...data, revision: 100 };
  show();
  await waitFor(() => expect(screen.getByLabelText("Check")).toBeEnabled());
  const original = vi.mocked(api).getMockImplementation()!;
  let release!: () => void;
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (init?.method) return { generation: 2, revision: 2, result: {} };
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    data = { ...data, generation: 2, revision: 2 };
    return original(path, init);
  });
  await act(async () => fireEvent.click(screen.getByLabelText("Check")));
  expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled();
  expect(screen.getByLabelText("Check")).toBeDisabled();
  expect(screen.getByText("Saved. Refreshing the latest table data…")).toBeVisible();
  await act(async () => release());
  expect(screen.getByLabelText("Check")).toBeEnabled();
});

it("blocks a second task save until committed rows arrive without retaining mutation busy", async () => {
  const titleId = taskColumnFixture();
  const original = vi.mocked(api).getMockImplementation()!;
  const submissions: Array<{ operationId: string; expectedRevision: number; title: string }> = [];
  let release!: () => void,
    hold = false;
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (init?.method && path.endsWith("/tasks/row")) {
      const body = JSON.parse(String(init.body));
      submissions.push(body);
      if (body.expectedRevision !== data.revision)
        throw new ApiClientError(409, "table_revision_conflict", "The task list changed.");
      data = {
        ...data,
        revision: data.revision + 1,
        rows: data.rows.map((row) => ({
          ...row,
          cells: { ...row.cells, [titleId]: body.title },
          cellRevisions: { ...row.cellRevisions, [titleId]: data.revision + 1 },
        })),
      };
      hold = submissions.length === 1;
      return { generation: data.generation, revision: data.revision };
    }
    if (hold)
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    return original(path, init);
  });
  show("", member, vi.fn(), true);
  const input = await screen.findByLabelText("Task");
  await waitFor(() => expect(input).toBeEnabled());
  await act(async () => {
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "First commit" } });
    fireEvent.blur(input);
  });
  expect(submissions).toHaveLength(1);
  expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled();
  expect(input).toBeDisabled();
  fireEvent.blur(input);
  expect(submissions).toHaveLength(1);
  hold = false;
  await act(async () => release());
  expect(input).toBeEnabled();
  await act(async () => {
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "Second commit" } });
    fireEvent.blur(input);
  });
  expect(submissions.map((body) => body.expectedRevision)).toEqual([1, 2]);
  expect(submissions[0]!.operationId).not.toBe(submissions[1]!.operationId);
  expect(screen.queryByText(/task list changed/i)).toBeNull();
});
it("queues a new linked verification after a generation-changing commit retires an active read", async () => {
  show();
  await waitFor(() => expect(screen.getByLabelText("Check")).toBeEnabled());
  const original = vi.mocked(api).getMockImplementation()!;
  let release!: () => void,
    reads = 0;
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (init?.method) {
      data = { ...data, generation: 2, revision: 2 };
      return { generation: 2, revision: 2, result: {} };
    }
    if (++reads === 1)
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    return original(path, init);
  });
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Refresh" })));
  await act(async () => fireEvent.click(screen.getByLabelText("Check")));
  expect(screen.getByLabelText("Check")).toBeDisabled();
  await act(async () => release());
  expect(reads).toBe(2);
  expect(screen.getByLabelText("Check")).toBeEnabled();
  expect(screen.queryByText("Saved. Refreshing the latest table data…")).toBeNull();
});
it("does not apply a retired Delete view completion to the replacement table", async () => {
  const changed = vi.fn();
  const component = render(
    <CollaborativeTablePage
      page={{ id: "table", title: "First" }}
      member={member}
      queryBase="/linked"
      initialViewId="board"
      onSelectPage={vi.fn()}
      onViewChanged={changed}
    />,
  );
  await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "Views" }));
  const release = delayNextCommand();
  fireEvent.click(screen.getByRole("button", { name: "Delete view" }));
  await waitFor(() => expect(writes).toHaveLength(1));
  component.rerender(
    <CollaborativeTablePage
      page={{ id: "replacement", title: "Other" }}
      member={member}
      queryBase="/replacement"
      initialViewId="calendar"
      onSelectPage={vi.fn()}
      onViewChanged={changed}
    />,
  );
  await waitFor(() => expect(screen.getByLabelText("Saved table view")).toHaveValue("calendar"));
  await act(async () => release());
  expect(screen.getByLabelText("Saved table view")).toHaveValue("calendar");
  expect(changed).not.toHaveBeenCalled();
});
it("keeps a hidden-row outcome across verification and query changes until dismissal", async () => {
  show();
  await waitFor(() => expect(screen.getByRole("button", { name: "Add row" })).toBeEnabled());
  const original = vi.mocked(api).getMockImplementation()!;
  vi.mocked(api).mockImplementation(async (path, init) => {
    const value = await original(path, init);
    return init?.method ? { ...(value as object), result: { visibleInView: false } } : value;
  });
  fireEvent.change(screen.getByLabelText("New row title"), { target: { value: "Hidden" } });
  fireEvent.click(screen.getByRole("button", { name: "Add row" }));
  const message = "Saved. The new row is hidden by this view's filters. Open All rows to see it.";
  await screen.findByText(message);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Refresh" })));
  await act(async () =>
    fireEvent.change(screen.getByLabelText("Search table"), { target: { value: "another query" } }),
  );
  expect(screen.getByText(message)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Dismiss saved notice" }));
  expect(screen.queryByText(message)).toBeNull();
});

it("settles a disposed view mutation without invoking its parent success callback", async () => {
  const changed = vi.fn();
  const component = render(
    <CollaborativeTablePage
      page={{ id: "table", title: "First" }}
      member={member}
      queryBase="/linked"
      initialViewId="board"
      onSelectPage={vi.fn()}
      onViewChanged={changed}
    />,
  );
  await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "Views" }));
  const release = delayNextCommand();
  fireEvent.click(screen.getByRole("button", { name: "Delete view" }));
  await waitFor(() => expect(writes).toHaveLength(1));
  component.unmount();
  await act(async () => release());
  expect(changed).not.toHaveBeenCalled();
});

it.each([
  [false, false],
  [true, false],
  [false, true],
  [true, true],
])(
  "releases its committed coverage barrier while newer content refreshes: canonical %s, recheck %s",
  async (canonical, recheck) => {
    render(
      <CollaborativeTablePage
        page={{ id: "table", title: "Table" }}
        member={member}
        queryBase={canonical ? undefined : "/linked"}
        onSelectPage={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByLabelText("Check")).toBeEnabled());
    const original = vi.mocked(api).getMockImplementation()!;
    const finishes: Array<(value: TableQueryResult) => void> = [];
    vi.mocked(api).mockImplementation(async (path, init) =>
      path.endsWith("/commands")
        ? original(path, init)
        : new Promise<TableQueryResult>((resolve) => finishes.push(resolve)),
    );
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    await act(async () => fireEvent.click(screen.getByLabelText("Check")));
    expect(screen.getByLabelText("Check")).toBeDisabled();
    if (recheck)
      await act(async () =>
        window.dispatchEvent(new CustomEvent("notes:workspace-event", { detail: { type: "workspace-invalidated" } })),
      );
    for (let pass = 0; pass < 2; pass++)
      await act(async () => {
        window.dispatchEvent(
          new CustomEvent("notes:workspace-event", {
            detail: { type: "task-list-invalidated", pageId: "table", generation: 1, revision: 3 + pass },
          }),
        );
        finishes.shift()!({ ...data });
      });
    expect(screen.getByLabelText("Check")).toBeChecked();
    expect(screen.getByLabelText("Check")).toBeEnabled();
    expect(screen.queryByText("Saved. Refreshing the latest table data…")).toBeNull();
    expect(writes).toHaveLength(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(finishes).toHaveLength(1);
    await act(async () => finishes.shift()!({ ...data, revision: 4 }));
    expect(screen.getByLabelText("Check")).toBeEnabled();
  },
);

it("retains the expanded canonical prefix and retries only the failed continuation after an earlier invalidation", async () => {
  const inputs = () => document.querySelectorAll<HTMLInputElement>('input[aria-label="Title"]');
  const rows = Array.from({ length: 400 }, (_, index) => ({
    ...data.rows[0]!,
    id: `expanded-${index}`,
    cells: { Title: `Row ${index}` },
  }));
  data = { ...data, columns: [column("Title", "text")], rows, rowCount: rows.length };
  const calls: string[] = [];
  let fail = false;
  vi.mocked(api).mockImplementation(async (path) => {
    const cursor = new URL(path, "https://test").searchParams.get("cursor") ?? "0";
    if (path.includes("/coverage?")) return { ...data };
    calls.push(cursor);
    if (fail) {
      fail = false;
      throw new ApiClientError(503, "unavailable", "Page unavailable");
    }
    const offset = Number(cursor);
    return {
      ...data,
      rows: rows.slice(offset, offset + 100),
      nextCursor: offset + 100 < rows.length ? String(offset + 100) : null,
    };
  });
  render(<CollaborativeTablePage page={{ id: "table", title: "Expanded" }} member={member} onSelectPage={vi.fn()} />);
  await waitFor(() => expect(inputs()[0]).toBeEnabled());
  await act(async () =>
    window.dispatchEvent(
      new CustomEvent("notes:workspace-event", {
        detail: { type: "projection-updated", pageId: "table", backlinkTargetIds: [], mentionTargetUserIds: [] },
      }),
    ),
  );
  for (const count of [200]) {
    fireEvent.click(screen.getByRole("button", { name: "Load more rows" }));
    await waitFor(() => expect(inputs()).toHaveLength(count));
  }
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0);
  calls.length = 0;
  fail = true;
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Load more rows" })));
  expect(inputs()).toHaveLength(200);
  expect(inputs()[0]).toBeDisabled();
  expect(screen.getByText("Page unavailable")).toBeVisible();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(999);
  });
  expect(calls).toEqual(["200"]);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(inputs()).toHaveLength(300);
  expect(inputs()[0]).toBeEnabled();
  expect(calls).toEqual(["200", "200"]);
});

it("does not release old-generation save coverage after a newer generation is announced", async () => {
  show();
  await waitFor(() => expect(screen.getByLabelText("Check")).toBeEnabled());
  const original = vi.mocked(api).getMockImplementation()!;
  const finishes: Array<(result: TableQueryResult) => void> = [];
  vi.mocked(api).mockImplementation(async (path, init) =>
    path.endsWith("/commands")
      ? original(path, init)
      : new Promise<TableQueryResult>((resolve) => finishes.push(resolve)),
  );
  await act(async () => fireEvent.click(screen.getByLabelText("Check")));
  await act(async () => {
    window.dispatchEvent(
      new CustomEvent("notes:workspace-event", {
        detail: { type: "task-list-invalidated", pageId: "table", generation: 2, revision: 1 },
      }),
    );
    finishes.shift()!({ ...data });
  });
  expect(screen.getByLabelText("Check")).toBeDisabled();
  expect(writes).toHaveLength(1);
  await act(async () => finishes.shift()!({ ...data, generation: 2, revision: 1 }));
  expect(screen.getByLabelText("Check")).toBeEnabled();
  expect(writes).toHaveLength(1);
});

it("retires the old generation's permit immediately when newer content coverage is announced", async () => {
  show();
  await waitFor(() => expect(screen.getByLabelText("Check")).toBeEnabled());
  const finishes: Array<(result: TableQueryResult) => void> = [];
  vi.mocked(api).mockImplementation(() => new Promise<TableQueryResult>((resolve) => finishes.push(resolve)));
  await act(async () =>
    window.dispatchEvent(
      new CustomEvent("notes:workspace-event", {
        detail: { type: "task-list-invalidated", pageId: "table", generation: 2, revision: 1 },
      }),
    ),
  );
  expect(screen.getByLabelText("Check")).toBeDisabled();
  await act(async () => finishes.shift()!({ ...data }));
  expect(screen.getByLabelText("Check")).toBeDisabled();
  await act(async () => finishes.shift()!({ ...data, generation: 2, revision: 1 }));
  expect(screen.getByLabelText("Check")).toBeEnabled();
  expect(writes).toHaveLength(0);
});

it("keeps a focused changed cell editable during the actual forced projection broadcast", async () => {
  show();
  await waitFor(() => expect(screen.getByLabelText("Check")).toBeEnabled());
  const title = screen.getByLabelText("Title") as HTMLInputElement;
  fireEvent.focus(title);
  title.focus();
  fireEvent.change(title, { target: { value: "Local unfinished edit" } });
  title.setSelectionRange(3, 5);
  const finishes: Array<(v: TableQueryResult) => void> = [];
  vi.mocked(api).mockImplementation(() => new Promise<TableQueryResult>((resolve) => finishes.push(resolve)));
  await act(async () =>
    window.dispatchEvent(
      new CustomEvent("notes:workspace-event", {
        detail: { type: "task-list-invalidated", pageId: "table", forceRefresh: true },
      }),
    ),
  );
  expect(screen.getByLabelText("Check")).toBeEnabled();
  expect(finishes).toHaveLength(1);
  expect(title).toHaveFocus();
  expect(title).toHaveValue("Local unfinished edit");
  expect([title.selectionStart, title.selectionEnd]).toEqual([3, 5]);
  expect(writes).toHaveLength(0);
  await act(async () => finishes.shift()!({ ...data }));
  expect(screen.getByLabelText("Check")).toBeEnabled();
});

it("joins current network application when a cached save receipt belongs to a retired verification lifetime", async () => {
  data = {
    ...data,
    nextCursor: "more",
    rows: Array.from({ length: 100 }, (_, i) => ({ ...data.rows[0]!, id: "row-" + i })),
  };
  show();
  const check = () => screen.getAllByLabelText("Check")[0]!;
  await waitFor(() => expect(check()).toBeEnabled());
  let releasePage!: () => void, releaseCommit!: () => void, releaseVerification!: () => void;
  let pages = 0,
    queries = 0;
  vi.mocked(api).mockImplementation(async (path) => {
    if (path.endsWith("/commands")) {
      data = { ...data, revision: 2 };
      await new Promise<void>((resolve) => {
        releaseCommit = resolve;
      });
      return { generation: 1, revision: 2, result: {}, projectionPending: false };
    }
    queries++;
    if (new URL(path, "https://test").searchParams.get("cursor")) {
      if (++pages === 1)
        await new Promise<void>((resolve) => {
          releasePage = resolve;
        });
      throw new ApiClientError(503, "unavailable", "Page unavailable");
    }
    if (pages >= 2)
      await new Promise<void>((resolve) => {
        releaseVerification = resolve;
      });
    return { ...data };
  });
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Load more rows" })));
  await act(async () => fireEvent.click(check()));
  expect(releaseCommit).toBeTypeOf("function");
  await act(async () => {
    window.dispatchEvent(
      new CustomEvent("notes:workspace-event", {
        detail: { type: "task-list-invalidated", pageId: "table", generation: 1, revision: 2 },
      }),
    );
    releasePage();
  });
  expect(check()).toBeDisabled(); // mutation remains busy
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(pages).toBe(2);
  const before = queries;
  await act(async () => releaseCommit());
  expect(queries).toBe(before);
  expect(screen.getByText("Saved. Refreshing the latest table data…")).toBeVisible();
  expect(check()).toBeDisabled();
  expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled();
  expect(releaseVerification).toBeTypeOf("function");
  await act(async () => releaseVerification());
  expect(check()).toBeEnabled();
  expect(screen.queryByText("Saved. Refreshing the latest table data…")).toBeNull();
  expect(writes).toHaveLength(0); // custom command fixture returns the committed result directly
});

it("retains background freshness progress when applied coverage independently settles a save", async () => {
  show();
  await waitFor(() => expect(screen.getByLabelText("Check")).toBeEnabled());
  const original = vi.mocked(api).getMockImplementation()!;
  const finishes: Array<(v: TableQueryResult) => void> = [];
  vi.mocked(api).mockImplementation((path, init) =>
    path.endsWith("/commands")
      ? original(path, init)
      : new Promise<TableQueryResult>((resolve) => finishes.push(resolve)),
  );
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0);
  await act(async () => fireEvent.click(screen.getByLabelText("Check")));
  await act(async () => {
    window.dispatchEvent(
      new CustomEvent("notes:workspace-event", {
        detail: { type: "task-list-invalidated", pageId: "table", generation: 2, revision: 1 },
      }),
    );
    finishes.shift()!({ ...data });
  });
  await act(async () => finishes.shift()!({ ...data }));
  expect(screen.getByText("The table is changing. Refreshing the latest data…")).toBeVisible();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
  await act(async () => {
    window.dispatchEvent(
      new CustomEvent("notes:workspace-event", {
        detail: { type: "task-list-invalidated", pageId: "table", generation: 2, revision: 3 },
      }),
    );
    finishes.shift()!({ ...data, generation: 2, revision: 1 });
  });
  expect(screen.getByText("The table is changing. Refreshing the latest data…")).toBeVisible();
  expect(screen.queryByText("Saved. Refreshing the latest table data…")).toBeNull();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
  expect(finishes).toHaveLength(1);
  await act(async () => finishes.shift()!({ ...data, generation: 2, revision: 3 }));
  expect(screen.queryByText("The table is changing. Refreshing the latest data…")).toBeNull();
});

it.each([false, true])(
  "restores loaded-row readiness after two broken page reads without losing the extent: canonical %s",
  async (canonical) => {
    const rows = Array.from({ length: 400 }, (_, i) => ({
      ...data.rows[0]!,
      id: `page-${i}`,
      cells: { Title: `Row ${i}` },
    }));
    data = { ...data, columns: [column("Title", "text")], rows, rowCount: 400 };
    const calls: string[] = [];
    let fail = false;
    vi.mocked(api).mockImplementation(async (path) => {
      const params = new URL(path, "https://test").searchParams;
      const cursor = params.get("cursor") ?? "0",
        offset = Number(cursor),
        limit = Number(params.get("limit"));
      if (path.includes("/coverage?")) return { ...data };
      calls.push(cursor);
      if (fail && cursor === "200") throw new ApiClientError(503, "unavailable", "Page unavailable");
      return {
        ...data,
        rows: rows.slice(offset, offset + limit),
        nextCursor: offset + limit < rows.length ? String(offset + limit) : null,
      };
    });
    render(
      <CollaborativeTablePage
        page={{ id: "table", title: "Expanded" }}
        member={member}
        queryBase={canonical ? undefined : "/linked"}
        onSelectPage={vi.fn()}
      />,
    );
    const inputs = () => screen.getAllByLabelText("Title");
    await waitFor(() => expect(inputs()[0]).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Load more rows" }));
    await waitFor(() => expect(inputs()).toHaveLength(200));
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    calls.length = 0;
    fail = true;
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Load more rows" })));
    expect(inputs()).toHaveLength(200);
    expect(inputs()[0]).toBeDisabled();
    expect(calls).toEqual(["200"]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(999);
    });
    expect(calls).toEqual(["200"]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(calls).toEqual(["200", "200"]);
    expect(inputs()).toHaveLength(200);
    expect(inputs()[0]).toBeEnabled();
    expect(screen.getByRole("button", { name: "Load more rows" })).toBeEnabled();
    expect(writes).toHaveLength(0);
  },
);

it("forces a projection query after a covered own save without relocking the editor", async () => {
  show();
  await waitFor(() => expect(screen.getByLabelText("Check")).toBeEnabled());
  fireEvent.click(screen.getByLabelText("Check"));
  await waitFor(() => expect(screen.getByLabelText("Check")).toBeChecked());
  await waitFor(() => expect(screen.getByLabelText("Check")).toBeEnabled());
  const finishes: Array<(value: TableQueryResult) => void> = [];
  vi.mocked(api).mockImplementation(() => new Promise<TableQueryResult>((resolve) => finishes.push(resolve)));
  await act(async () =>
    window.dispatchEvent(
      new CustomEvent("notes:workspace-event", {
        detail: { type: "task-list-invalidated", pageId: "table", forceRefresh: true },
      }),
    ),
  );
  expect(finishes).toHaveLength(1);
  expect(screen.getByLabelText("Check")).toBeEnabled();
  expect(writes).toHaveLength(1);
  await act(async () => finishes.shift()!({ ...data }));
  expect(screen.getByLabelText("Check")).toBeEnabled();
  expect(writes).toHaveLength(1);
});

it("requires new network application after one failed continuation retires cached save coverage", async () => {
  data = {
    ...data,
    nextCursor: "more",
    rows: Array.from({ length: 100 }, (_, i) => ({ ...data.rows[0]!, id: `cached-${i}` })),
  };
  show();
  const check = () => screen.getAllByLabelText("Check")[0]!;
  await waitFor(() => expect(check()).toBeEnabled());
  let releaseBackground!: () => void, releaseCommit!: () => void, releaseVerification!: () => void;
  let queries = 0,
    pages = 0,
    commands = 0;
  vi.mocked(api).mockImplementation(async (path) => {
    if (path.endsWith("/commands")) {
      commands++;
      data = { ...data, revision: 2 };
      await new Promise<void>((resolve) => {
        releaseCommit = resolve;
      });
      return { generation: 1, revision: 2, result: {}, projectionPending: false };
    }
    if (new URL(path, "https://test").searchParams.has("cursor")) {
      pages++;
      throw new ApiClientError(503, "unavailable", "Page unavailable");
    }
    queries++;
    await new Promise<void>((resolve) => {
      if (queries === 1) releaseBackground = resolve;
      else releaseVerification = resolve;
    });
    return { ...data };
  });
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0);
  await act(async () =>
    window.dispatchEvent(
      new CustomEvent("notes:workspace-event", {
        detail: { type: "task-list-invalidated", pageId: "table", forceRefresh: true },
      }),
    ),
  );
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Load more rows" })));
  await act(async () => fireEvent.click(check()));
  expect(commands).toBe(1);
  await act(async () => releaseBackground());
  expect(pages).toBe(1);
  expect(queries).toBe(1);
  await act(async () => releaseCommit());
  // A first page failure has not installed second-failure recovery. Commit completion
  // itself must replace the cached observation from the retired verification lifetime.
  expect(pages).toBe(1);
  expect(queries).toBe(2);
  expect(check()).toBeDisabled();
  expect(screen.getByText("Saved. Refreshing the latest table data…")).toBeVisible();
  await act(async () => releaseVerification());
  expect(check()).toBeEnabled();
  expect(screen.queryByText("Saved. Refreshing the latest table data…")).toBeNull();
  expect(commands).toBe(1);
});

it("retains task rejection guidance when verification fails", async () => {
  taskColumnFixture();
  show("", member, vi.fn(), true);
  const input = await screen.findByLabelText("Task");
  await waitFor(() => expect(input).toBeEnabled());
  vi.mocked(api).mockImplementation(async (path) => {
    if (path === "/api/task-lists/table/tasks/row")
      throw new ApiClientError(409, "table_revision_conflict", "Specific task rejection");
    throw new TypeError("Refresh unavailable");
  });
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: "Preserved text" } });
  fireEvent.blur(input);
  await screen.findByText("The table could not be loaded.");
  expect(
    screen.getByText("The task list changed. Your edit was not saved. Review the latest values before saving again."),
  ).toBeVisible();
  expect(screen.queryByText("Specific task rejection")).toBeNull();
  expect(
    screen.getAllByText(
      "The task list changed. Your edit was not saved. Review the latest values before saving again.",
    ),
  ).toHaveLength(1);
  expect(input).toBeDisabled();
});

async function canonicalWindowVerification(mode: "changed" | "stale") {
  const rows = Array.from({ length: 1000 }, (_, i) => ({
    ...data.rows[0]!,
    id: `window-${i}`,
    cells: { Title: `Window ${i}` },
    detailPageId: `detail-${i}`,
  }));
  data = { ...data, columns: [], rows, rowCount: rows.length };
  const calls: Array<[string, number]> = [];
  let fail = false;
  vi.mocked(api).mockImplementation(async (path) => {
    const params = new URL(path, "https://test").searchParams;
    const cursor = params.get("cursor") ?? "0",
      offset = Number(cursor),
      limit = Number(params.get("limit"));
    if (path.includes("/coverage?")) return { ...data, revision: fail ? 2 : 1 };
    calls.push([cursor, limit]);
    if (mode === "stale" && calls.length > 7 && fail) return new Promise<never>(() => {});
    if (fail && cursor === "600") throw new ApiClientError(503, "unavailable", "Broken next page");
    if (fail && mode === "stale" && cursor === "500")
      throw new ApiClientError(409, "table_cursor_stale", "Cursor changed during verification");
    return {
      ...data,
      revision: fail ? 2 : 1,
      rows: rows.slice(offset, offset + limit),
      nextCursor: offset + limit < rows.length ? String(offset + limit) : null,
    };
  });
  const selected = vi.fn();
  render(<CollaborativeTablePage page={{ id: "table", title: "Canonical" }} member={member} onSelectPage={selected} />);
  const renderedRows = () => document.querySelectorAll(".table-live tbody tr");
  const ready = () => screen.getByText("Views", { selector: "button" });
  await waitFor(() => expect(ready()).toBeEnabled());
  for (let target = 200; target <= 600; target += 100) {
    fireEvent.click(screen.getByText("Load more rows", { selector: "button" }));
    await waitFor(() => expect(renderedRows()).toHaveLength(target));
  }
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0);
  calls.length = 0;
  fail = true;
  await act(async () => fireEvent.click(screen.getByText("Load more rows", { selector: "button" })));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(renderedRows()).toHaveLength(mode === "changed" ? 700 : 600);
  return { calls, renderedRows, ready, selected };
}

it("keeps canonical rebuilt surplus for gap-free buffered continuation", async () => {
  const { calls, renderedRows, ready, selected } = await canonicalWindowVerification("changed");
  expect(calls).toEqual([
    ["600", 100],

    ["0", 500],
    ["500", 500],
  ]);
  expect(ready()).toBeEnabled();
  const requests = calls.length;
  await act(async () => fireEvent.click(screen.getByText("Load more rows", { selector: "button" })));
  expect(renderedRows()).toHaveLength(800);
  fireEvent.click(within(renderedRows()[799] as HTMLElement).getByRole("button", { name: "Open" }));
  expect(selected).toHaveBeenLastCalledWith("detail-799");
  expect(calls).toHaveLength(requests);
});

it("classifies repeated canonical cursor churn as bounded freshness recovery", async () => {
  const { calls, renderedRows, ready } = await canonicalWindowVerification("stale");
  expect(calls).toEqual([
    ["600", 100],

    ["0", 500],
    ["500", 500],
    ["0", 500],
    ["500", 500],
    ["0", 500],
    ["500", 500],
    ["0", 500],
  ]);
  expect(screen.queryByText("Cursor changed during verification")).toBeNull();
  expect(screen.getByText("The table is changing. Refreshing the latest data…")).toBeVisible();
  expect(ready()).toBeDisabled();

  expect(renderedRows()).toHaveLength(600);
});

it("restarts a stable canonical cursor change once using a rebuilt extent", async () => {
  const rows = Array.from({ length: 300 }, (_, i) => ({
    ...data.rows[0]!,
    id: `stable-${i}`,
    cells: { Title: `Stable ${i}` },
  }));
  data = { ...data, columns: [], rows, rowCount: rows.length };
  let changed = false;
  const calls: Array<[string | null, number]> = [];
  vi.mocked(api).mockImplementation(async (path) => {
    const params = new URL(path, "https://test").searchParams;
    const cursor = params.get("cursor"),
      limit = Number(params.get("limit")),
      offset = Number(cursor ?? 0);
    calls.push([cursor, limit]);
    if (cursor) changed = true;
    return {
      ...data,
      revision: changed ? 2 : 1,
      rows: rows.slice(offset, offset + limit),
      nextCursor: offset + limit < rows.length ? String(offset + limit) : null,
    };
  });
  render(<CollaborativeTablePage page={{ id: "table", title: "Canonical" }} member={member} onSelectPage={vi.fn()} />);
  await waitFor(() => expect(screen.getByText("Views", { selector: "button" })).toBeEnabled());
  calls.length = 0;
  fireEvent.click(screen.getByText("Load more rows", { selector: "button" }));
  await waitFor(() => expect(document.querySelectorAll(".table-live tbody tr")).toHaveLength(200));
  expect(calls).toEqual([
    ["100", 100],
    [null, 200],
  ]);
  expect(screen.getByText("Views", { selector: "button" })).toBeEnabled();
});

it.each(["hidden", "offline", "verification"] as const)(
  "does not publish retired canonical continuation rows after %s",
  async (retirement) => {
    const rows = Array.from({ length: 1000 }, (_, i) => ({
      ...data.rows[0]!,
      id: `retired-${i}`,
      cells: { Title: `Row ${i}` },
    }));
    data = { ...data, columns: [], rows, rowCount: 1000 };
    let hold = false;
    const releases: Array<() => void> = [];
    vi.mocked(api).mockImplementation(async (path) => {
      const params = new URL(path, "https://test").searchParams;
      if (hold) await new Promise<void>((resolve) => releases.push(resolve));
      const offset = Number(params.get("cursor") ?? 0),
        limit = Number(params.get("limit") ?? 100);
      return {
        ...data,
        rows: rows.slice(offset, offset + limit),
        nextCursor: offset + limit < rows.length ? String(offset + limit) : null,
      };
    });
    render(
      <CollaborativeTablePage page={{ id: "table", title: "Retirement" }} member={member} onSelectPage={vi.fn()} />,
    );
    const renderedRows = () => document.querySelectorAll(".table-live tbody tr");
    await waitFor(() => expect(screen.getByText("Views", { selector: "button" })).toBeEnabled());
    for (let target = 200; target <= 600; target += 100) {
      fireEvent.click(screen.getByText("Load more rows", { selector: "button" }));
      await waitFor(() => expect(renderedRows()).toHaveLength(target));
    }
    hold = true;
    fireEvent.click(screen.getByText("Load more rows", { selector: "button" }));
    await waitFor(() => expect(releases).toHaveLength(1));
    let hidden = false,
      online = true;
    vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
    vi.spyOn(navigator, "onLine", "get").mockImplementation(() => online);
    await act(async () => {
      if (retirement === "hidden") {
        hidden = true;
        document.dispatchEvent(new Event("visibilitychange"));
      } else if (retirement === "offline") {
        online = false;
        window.dispatchEvent(new Event("offline"));
      } else
        window.dispatchEvent(new CustomEvent("notes:workspace-event", { detail: { type: "workspace-invalidated" } }));
      releases.shift()!();
    });
    expect(renderedRows()).toHaveLength(600);
    // A fresh read is held before it can restore the window; the old completion must not expose row 700.
    hold = false;
    await act(async () => {
      hidden = false;
      online = true;
      document.dispatchEvent(new Event("visibilitychange"));
      for (const release of releases.splice(0)) release();
    });
    await waitFor(() => expect(screen.getByText("Views", { selector: "button" })).toBeEnabled());
  },
);

it.each(["failed", "suspended", "held"] as const)(
  "explicit canonical Refresh retires an older %s continuation and keeps later requests",
  async (mode) => {
    const rows = Array.from({ length: 400 }, (_, i) => ({
      ...data.rows[0]!,
      id: `refresh-${i}`,
      cells: { Title: `Refresh ${i}` },
      detailPageId: `detail-${i}`,
    }));
    data = { ...data, columns: [column("Title", "text")], rows, rowCount: 400 };
    let hidden = false,
      old = true,
      release!: () => void;
    vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
    const gate = new Promise<void>((done) => {
      release = done;
    });
    const calls: string[] = [];
    let heldSignal: AbortSignal | undefined;
    vi.mocked(api).mockImplementation(async (path, init) => {
      if (path.includes("/coverage?")) return { ...data };
      const params = new URL(path, "https://test").searchParams;
      const offset = Number(params.get("cursor") ?? 0),
        limit = Number(params.get("limit") ?? 100);
      calls.push(`${offset}:${limit}`);
      if (offset === 100 && old) {
        old = false;
        if (mode === "failed") throw new ApiClientError(503, "unavailable", "Synthetic continuation failure");
        heldSignal = init?.signal as AbortSignal;
        await gate;
      }
      return {
        ...data,
        rows: rows.slice(offset, offset + limit),
        nextCursor: offset + limit < 400 ? String(offset + limit) : null,
      };
    });
    render(
      <CollaborativeTablePage
        page={{ id: "table", title: "Explicit Refresh" }}
        member={member}
        onSelectPage={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByText("Views", { selector: "button" })).toBeEnabled());
    calls.length = 0;
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const visible = () => screen.getAllByLabelText("Title").map((input) => (input as HTMLInputElement).value);
    const expected = (count: number) => Array.from({ length: count }, (_, i) => `Refresh ${i}`);
    await act(async () => fireEvent.click(screen.getByText("Load more rows", { selector: "button" })));
    if (mode === "suspended") {
      hidden = true;
      await act(async () => release());
      hidden = false;
    }
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Refresh" })));
    expect(visible()).toEqual(expected(100));
    expect(heldSignal?.aborted).toBe(mode === "held" ? true : mode === "suspended" ? false : undefined);
    if (mode === "held") {
      await act(async () => release());
    }
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(visible()).toEqual(expected(100));
    expect(calls).toEqual(["100:100", "0:100"]);
    await act(async () => fireEvent.click(screen.getByText("Load more rows", { selector: "button" })));
    expect(visible()).toEqual(expected(200));
    expect(calls).toEqual(["100:100", "0:100", "100:100"]);
  },
  5000,
);

it.each(
  [false, true].flatMap((taskList) =>
    [409, 404, 403].flatMap((status) => ["held", "failed", "suspended"].map((mode) => ({ taskList, status, mode }))),
  ),
)(
  "retains the pending canonical target through internal $status recovery after $mode; task $taskList",
  async ({ taskList, status, mode }) => {
    const title = taskList ? taskColumns("table").title : "Title";
    let rows = Array.from({ length: 400 }, (_, i) => ({
      ...data.rows[0]!,
      id: i === 0 ? "row" : `internal-${i}`,
      cells: { [title]: `Row ${i}` },
      cellRevisions: { [title]: 1 },
    }));
    data = { ...data, columns: [{ ...column(title, "text"), name: "Title" }], rows, rowCount: 400 };
    let releasePage!: () => void,
      releaseCommand!: () => void,
      hidden = false,
      started = false;
    const pageGate = new Promise<void>((resolve) => {
      releasePage = resolve;
    });
    const commandGate = new Promise<void>((resolve) => {
      releaseCommand = resolve;
    });
    vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
    let hold = false,
      oldSignal: AbortSignal | undefined;
    const reads: Array<[number, number]> = [];
    vi.mocked(api).mockImplementation(async (path, init) => {
      if ((init?.method === "POST" && path.endsWith("/commands")) || init?.method === "PATCH") {
        started = true;
        await commandGate;
        throw new ApiClientError(
          status,
          status === 409 ? "table_revision_conflict" : status === 404 ? "row_not_found" : "feature_disabled",
          "Synthetic edit conflict",
        );
      }
      if (path.endsWith("/draft-rows"))
        return {
          pageId: "table",
          generation: 1,
          revision: data.revision,
          columns: data.columns,
          rows,
          missingRowIds: [],
        };
      if (path.includes("/coverage?")) return { ...data };
      const params = new URL(path, "https://test").searchParams,
        offset = Number(params.get("cursor") ?? 0),
        limit = Number(params.get("limit") ?? 100);
      reads.push([offset, limit]);
      if (hold && offset === 200) {
        hold = false;
        oldSignal = init?.signal as AbortSignal;
        await pageGate;
        if (mode === "failed") throw new ApiClientError(503, "unavailable", "Synthetic page failure");
      }
      return {
        ...data,
        rows: rows.slice(offset, offset + limit),
        nextCursor: offset + limit < 400 ? String(offset + limit) : null,
      };
    });
    render(
      <CollaborativeTablePage
        page={{ id: "table", title: "Internal recovery", taskList }}
        member={member}
        onSelectPage={vi.fn()}
      />,
    );
    const visible = () => screen.getAllByLabelText("Title").map((input) => (input as HTMLInputElement).value);
    try {
      await waitFor(() => expect(screen.getByText("Views", { selector: "button" })).toBeEnabled());
      fireEvent.click(screen.getByText("Load more rows", { selector: "button" }));
      await waitFor(() => expect(visible()).toHaveLength(200));
      vi.useFakeTimers();
      vi.spyOn(Math, "random").mockReturnValue(0);
      reads.length = 0;
      hold = true;
      await act(async () => fireEvent.click(screen.getByText("Load more rows", { selector: "button" })));
      expect(oldSignal).toBeDefined();
      const input = screen.getAllByLabelText("Title")[0]!;
      await act(async () => {
        fireEvent.focus(input);
        fireEvent.change(input, { target: { value: "Local edit" } });
        fireEvent.blur(input);
      });
      expect(started).toBe(true);
      if (mode !== "held") {
        hidden = mode === "suspended";
        await act(async () => releasePage());
        hidden = false;
      }
      rows = rows.map((row, i) => ({ ...row, cells: { [title]: `Current ${i}` } }));
      data = { ...data, revision: 2, rows };
      await act(async () => releaseCommand());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(visible()).toEqual(["Local edit", ...Array.from({ length: 299 }, (_, i) => `Current ${i + 1}`)]);
      expect(reads).toEqual([
        [200, 100],
        [0, 200],
        [200, 200],
      ]);
      expect(screen.getByText("Views", { selector: "button" })).toBeEnabled();
      await act(async () => releasePage());
      expect(visible()).toHaveLength(300);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(reads).toHaveLength(3);
    } finally {
      hidden = false;
      await act(async () => {
        releasePage();
        releaseCommand();
      });
    }
  },
  5000,
);

it.each(
  ["search", "view"].flatMap((change) =>
    ["held", "before-dispatch", "after-dispatch", "rejected", "round-trip"].map((schedule) => ({ change, schedule })),
  ),
)(
  "retires canonical pagination when $change becomes the applied query: $schedule",
  async ({ change, schedule }) => {
    const rows = Array.from({ length: 400 }, (_, i) => ({
      ...data.rows[0]!,
      id: `old-query-${i}`,
      cells: { Title: `Old ${i}` },
    }));
    const current = rows.map((row, i) => ({ ...row, id: `new-query-${i}`, cells: { Title: `New ${i}` } }));
    data = { ...data, columns: [column("Title", "text")], rows, rowCount: 400 };
    let release!: () => void,
      releaseNew!: () => void,
      oldSignal: AbortSignal | undefined,
      newQueries = 0;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    const newGate = new Promise<void>((done) => {
      releaseNew = done;
    });
    vi.mocked(api).mockImplementation(async (path, init) => {
      const params = new URL(path, "https://test").searchParams;
      const fresh = params.get("q") === "needle" || params.get("viewId") === "grid";
      const selectedRows = fresh ? current : rows;
      const offset = Number(params.get("cursor") ?? 0),
        limit = Number(params.get("limit") ?? 100);
      if (path.includes("/coverage?"))
        return { ...data, view: fresh && change === "view" ? { ...grid, visibleColumnIds: ["Title"] } : null };
      if (fresh) {
        newQueries++;
        await newGate;
      }
      if (!fresh && offset === 100) {
        oldSignal = init?.signal as AbortSignal;
        await gate;
        if (schedule === "rejected") throw new ApiClientError(503, "synthetic", "Old query failed");
      }
      return {
        ...data,
        view: fresh && change === "view" ? { ...grid, visibleColumnIds: ["Title"] } : null,
        rows: selectedRows.slice(offset, offset + limit),
        nextCursor: offset + limit < 400 ? String(offset + limit) : null,
      };
    });
    render(
      <CollaborativeTablePage
        page={{ id: "table", title: "Query retirement" }}
        member={member}
        onSelectPage={vi.fn()}
      />,
    );
    try {
      await waitFor(() => expect(screen.getByText("Views", { selector: "button" })).toBeEnabled());
      vi.useFakeTimers();
      await act(async () => fireEvent.click(screen.getByText("Load more rows", { selector: "button" })));
      expect(oldSignal).toBeDefined();
      await act(async () => {
        if (change === "search")
          fireEvent.change(screen.getByLabelText("Search table"), { target: { value: "needle" } });
        else fireEvent.change(screen.getByLabelText("Saved table view"), { target: { value: "grid" } });
      });
      expect(oldSignal?.aborted).toBe(change === "view");
      expect(screen.getAllByLabelText("Title")[0]).toBeDisabled();
      if (schedule === "round-trip") {
        await act(async () =>
          fireEvent.change(screen.getByLabelText(change === "search" ? "Search table" : "Saved table view"), {
            target: { value: "" },
          }),
        );
        await act(async () =>
          fireEvent.change(screen.getByLabelText(change === "search" ? "Search table" : "Saved table view"), {
            target: { value: change === "search" ? "needle" : "grid" },
          }),
        );
      }
      if (schedule === "before-dispatch" || schedule === "rejected") await act(async () => release());
      if (change === "search") {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(250);
        });
      }
      expect(Boolean(oldSignal?.aborted) || ["before-dispatch", "rejected"].includes(schedule)).toBe(true);
      expect(newQueries).toBeGreaterThan(0);
      if (schedule === "after-dispatch") await act(async () => release());
      await act(async () => releaseNew());
      const visible = () => screen.getAllByLabelText("Title").map((input) => (input as HTMLInputElement).value);
      const expected = Array.from({ length: 100 }, (_, i) => `New ${i}`);
      expect(visible()).toEqual(expected);
      const before = vi.mocked(api).mock.calls.length;
      await act(async () => release());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(visible()).toEqual(expected);
      expect(vi.mocked(api)).toHaveBeenCalledTimes(before);
    } finally {
      await act(async () => {
        release();
        releaseNew();
      });
    }
  },
  5000,
);

it.each([false, true])("debounces search and flushes Enter, clearing and Refresh once; linked %s", async (linked) => {
  const queries: Array<string | null> = [];
  vi.mocked(api).mockImplementation(async (path) => {
    const params = new URL(path, "https://test").searchParams;
    if (!path.includes("/coverage?")) queries.push(params.get("q"));
    return { ...data, nextCursor: null };
  });
  render(
    <CollaborativeTablePage
      page={{ id: "table", title: "Search dispatch" }}
      member={member}
      onSelectPage={vi.fn()}
      queryBase={linked ? "/api/pages/host/linked-tables/table" : undefined}
    />,
  );
  await waitFor(() => expect(screen.getByText("Views", { selector: "button" })).toBeEnabled());
  queries.length = 0;
  vi.useFakeTimers();
  const input = screen.getByLabelText("Search table");
  for (const [index, query] of ["n", "ne", "nee", "need", "needl", "needle"].entries()) {
    await act(async () => {
      fireEvent.change(input, { target: { value: query } });
      if (index < 5) await vi.advanceTimersByTimeAsync(40);
    });
  }
  await act(async () => {
    window.dispatchEvent(new Event("online"));
    document.dispatchEvent(new Event("visibilitychange"));
    AuthorizedTableSocket.instances
      .at(-1)
      ?.dispatchEvent(new MessageEvent("message", { data: '{"type":"table-ready"}' }));
    await vi.advanceTimersByTimeAsync(249);
  });
  expect(queries).toEqual([]);
  expect(screen.getByLabelText("Title")).toBeDisabled();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(queries).toEqual(["needle"]);
  expect(screen.getByLabelText("Title")).toBeEnabled();
  await act(async () => {
    fireEvent.change(input, { target: { value: "Enter now" } });
    fireEvent.keyDown(input, { key: "Enter" });
  });
  expect(queries).toEqual(["needle", "Enter now"]);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(queries).toHaveLength(2);
  await act(async () => fireEvent.change(input, { target: { value: "" } }));
  expect(queries).toEqual(["needle", "Enter now", null]);
  await act(async () => {
    fireEvent.change(input, { target: { value: "Refresh now" } });
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  });
  expect(queries).toEqual(["needle", "Enter now", null, "Refresh now"]);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(queries).toHaveLength(4);
});

it.each([false, true])(
  "debounces visible composition text and clearing without waiting for commit; linked %s",
  async (linked) => {
    render(
      <CollaborativeTablePage
        page={{ id: "table", title: "IME search" }}
        member={member}
        onSelectPage={vi.fn()}
        queryBase={linked ? "/linked" : undefined}
      />,
    );
    await waitFor(() => expect(screen.getByText("Views", { selector: "button" })).toBeEnabled());
    vi.useFakeTimers();
    const read = vi.mocked(api).getMockImplementation()!,
      queries: Array<string | null> = [];
    vi.mocked(api).mockImplementation((path, init) => {
      if (!path.includes("/coverage?")) queries.push(new URL(path, "https://test").searchParams.get("q"));
      return read(path, init);
    });
    const input = screen.getByLabelText("Search table");
    await act(async () => {
      fireEvent.compositionStart(input);
      fireEvent.change(input, { target: { value: "入" } });
      fireEvent.keyDown(input, { key: "Enter", isComposing: true });
      await vi.advanceTimersByTimeAsync(249);
    });
    expect(queries).toEqual([]);
    expect(screen.getByLabelText("Title")).toBeDisabled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(queries).toEqual(["入"]);
    expect(screen.getByLabelText("Title")).toBeEnabled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(16000);
    });
    expect(queries).toEqual(["入"]);
    await act(async () => fireEvent.change(input, { target: { value: "" } }));
    expect(queries).toEqual(["入", null]);
    expect(screen.getByLabelText("Title")).toBeEnabled();
    const before = vi.mocked(api).mock.calls.length;
    await act(async () => fireEvent.compositionEnd(input));
    expect(vi.mocked(api)).toHaveBeenCalledTimes(before);
  },
);

it.each(["view", "owner", "unmount"])("retires pending search timers on %s changes", async (change) => {
  const view = render(
    <CollaborativeTablePage page={{ id: "table", title: "Timer ownership" }} member={member} onSelectPage={vi.fn()} />,
  );
  await waitFor(() => expect(screen.getByText("Views", { selector: "button" })).toBeEnabled());
  vi.useFakeTimers();
  await act(async () => fireEvent.change(screen.getByLabelText("Search table"), { target: { value: "Old timer" } }));
  await act(async () => {
    if (change === "view") fireEvent.change(screen.getByLabelText("Saved table view"), { target: { value: "grid" } });
    else if (change === "owner")
      view.rerender(
        <CollaborativeTablePage
          page={{ id: "new-owner", title: "New owner" }}
          member={member}
          onSelectPage={vi.fn()}
        />,
      );
    else view.unmount();
  });
  const before = vi.mocked(api).mock.calls.length;
  expect(before).toBeGreaterThan(change === "unmount" ? 0 : 1);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(vi.mocked(api)).toHaveBeenCalledTimes(before);
});

it("dispatches a calendar month change immediately using the latest pending text", async () => {
  const queries: URLSearchParams[] = [];
  vi.mocked(api).mockImplementation(async (path) => {
    if (!path.includes("/coverage?")) queries.push(new URL(path, "https://test").searchParams);
    return { ...data, view: { ...calendar, visibleColumnIds: ["Title", "Due"] }, nextCursor: null };
  });
  render(
    <CollaborativeTablePage
      page={{ id: "table", title: "Month search" }}
      initialViewId="calendar"
      member={member}
      onSelectPage={vi.fn()}
    />,
  );
  await waitFor(() => expect(screen.getByText("Views", { selector: "button" })).toBeEnabled());
  queries.length = 0;
  vi.useFakeTimers();
  await act(async () => fireEvent.change(screen.getByLabelText("Search table"), { target: { value: "Latest" } }));
  expect(queries).toEqual([]);
  await act(async () => fireEvent.change(screen.getByLabelText("Calendar month"), { target: { value: "2030-02" } }));
  expect(queries).toHaveLength(1);
  expect(queries[0]!.get("q")).toBe("Latest");
  expect(queries[0]!.get("month")).toBe("2030-02");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(queries).toHaveLength(1);
});

it.each(["hidden", "offline"])("resumes expired search with one current authorized read after %s", async (mode) => {
  let hidden = false,
    online = true;
  vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
  vi.spyOn(navigator, "onLine", "get").mockImplementation(() => online);
  render(
    <CollaborativeTablePage page={{ id: "table", title: "Suspended search" }} member={member} onSelectPage={vi.fn()} />,
  );
  await waitFor(() => expect(screen.getByText("Views", { selector: "button" })).toBeEnabled());
  vi.useFakeTimers();
  const before = vi.mocked(api).mock.calls.length;
  await act(async () => {
    fireEvent.change(screen.getByLabelText("Search table"), { target: { value: "Latest" } });
    hidden = mode === "hidden";
    online = mode !== "offline";
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("offline"));
    await vi.advanceTimersByTimeAsync(250);
  });
  expect(vi.mocked(api)).toHaveBeenCalledTimes(before);
  await act(async () => {
    hidden = false;
    online = true;
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("online"));
  });
  const reads = vi
    .mocked(api)
    .mock.calls.slice(before)
    .map(([path]) => path);
  expect(reads.map((path) => new URL(path, "https://test").pathname)).toEqual([
    "/api/tables/table/query",
    "/api/tables/table/coverage",
  ]);
  expect(reads.every((path) => new URL(path, "https://test").searchParams.get("q") === "Latest")).toBe(true);
  expect(screen.getByLabelText("Title")).toBeEnabled();
});

it("does not verify an unchanged empty composition", async () => {
  render(<CollaborativeTablePage page={{ id: "table", title: "Empty IME" }} member={member} onSelectPage={vi.fn()} />);
  await waitFor(() => expect(screen.getByText("Views", { selector: "button" })).toBeEnabled());
  const input = screen.getByLabelText("Search table");
  const before = vi.mocked(api).mock.calls.length;
  await act(async () => {
    fireEvent.compositionStart(input);
    fireEvent.compositionEnd(input);
  });
  expect(screen.getByLabelText("Title")).toBeEnabled();
  expect(vi.mocked(api)).toHaveBeenCalledTimes(before);
});

it.each(["Reload", "retry"])("recovers a denied read during composition through %s", async (mode) => {
  show();
  await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
  let reject!: (error: Error) => void;
  const held = new Promise<never>((_resolve, fail) => {
    reject = fail;
  });
  vi.mocked(api).mockImplementationOnce(() => held);
  vi.useFakeTimers();
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Refresh" })));
  fireEvent.compositionStart(screen.getByLabelText("Search table"));
  await act(async () => reject(new ApiClientError(403, "forbidden", "Table access was removed.")));
  expect(screen.queryByLabelText("Search table")).toBeNull();
  const before = vi.mocked(api).mock.calls.length;
  await act(async () => {
    if (mode === "Reload") fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    else await vi.advanceTimersByTimeAsync(2000);
  });
  expect(vi.mocked(api).mock.calls.length).toBeGreaterThan(before);
  expect(screen.getByLabelText("Title")).toBeEnabled();
  await act(async () => {
    fireEvent.change(screen.getByLabelText("Search table"), { target: { value: "new" } });
    fireEvent.keyDown(screen.getByLabelText("Search table"), { key: "Enter" });
  });
  expect(new URL(vi.mocked(api).mock.calls.at(-1)![0], "https://test").searchParams.get("q")).toBe("new");
});

it("publishes a current held response during unchanged composition", async () => {
  show();
  await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
  let release!: (value: unknown) => void;
  vi.mocked(api).mockImplementationOnce(
    () =>
      new Promise((done) => {
        release = done;
      }),
  );
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Refresh" })));
  fireEvent.compositionStart(screen.getByLabelText("Search table"));
  expect(screen.getByLabelText("Title")).toBeEnabled();
  await act(async () => release({ ...data, revision: 2, rows: [{ ...data.rows[0]!, cells: { Title: "Fresh" } }] }));
  expect(screen.getByLabelText("Title")).toHaveValue("Fresh");
  expect(screen.getByLabelText("Title")).toBeEnabled();
});

it("preserves 300 exact canonical rows through an unchanged nonempty composition", async () => {
  const rows = Array.from({ length: 350 }, (_, i) => ({
    ...data.rows[0]!,
    id: `row-${i}`,
    cells: { Title: `Row ${i}` },
  }));
  data = { ...data, columns: [column("Title", "text")], rows, rowCount: 350 };
  vi.mocked(api).mockImplementation(async (path) => {
    const params = new URL(path, "https://test").searchParams;
    const offset = Number(params.get("cursor") ?? 0);
    return {
      ...data,
      rows: rows.slice(offset, offset + 100),
      nextCursor: offset + 100 < 350 ? String(offset + 100) : null,
    };
  });
  render(<CollaborativeTablePage page={{ id: "table", title: "No-op IME" }} member={member} onSelectPage={vi.fn()} />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
  vi.useFakeTimers();
  await act(async () => {
    fireEvent.change(screen.getByLabelText("Search table"), { target: { value: "Row" } });
    await vi.advanceTimersByTimeAsync(250);
  });
  for (let i = 0; i < 2; i++)
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Load more rows" })));
  const before = vi.mocked(api).mock.calls.length;
  await act(async () => {
    fireEvent.compositionStart(screen.getByLabelText("Search table"));
    fireEvent.compositionEnd(screen.getByLabelText("Search table"));
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(screen.getAllByLabelText("Title").map((input) => (input as HTMLInputElement).value)).toEqual(
    rows.slice(0, 300).map((row) => row.cells.Title),
  );
  expect(vi.mocked(api)).toHaveBeenCalledTimes(before);
  expect(screen.getAllByLabelText("Title")[0]).toBeEnabled();
});

it.each(["verify", "invalidation", "Refresh"])(
  "continues %s against the applied query during pending text",
  async (work) => {
    show();
    await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
    vi.useFakeTimers();
    const before = vi.mocked(api).mock.calls.length;
    await act(async () => {
      fireEvent.change(screen.getByLabelText("Search table"), { target: { value: "Latest" } });
      if (work === "verify") window.dispatchEvent(new Event("online"));
      else if (work === "invalidation")
        window.dispatchEvent(
          new CustomEvent("notes:workspace-event", {
            detail: { type: "task-list-invalidated", pageId: "table", forceRefresh: true },
          }),
        );
      else fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    });
    const reads = vi
      .mocked(api)
      .mock.calls.slice(before)
      .map(([path]) => path);
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((path) => !new URL(path, "https://test").searchParams.has("q"))).toBe(work !== "Refresh");
    expect(screen.getByLabelText("Title")).toHaveProperty("disabled", work !== "Refresh");
    if (work !== "Refresh")
      await act(async () => {
        await vi.advanceTimersByTimeAsync(250);
      });
    expect(screen.getByLabelText("Title")).toBeEnabled();
    expect(
      vi
        .mocked(api)
        .mock.calls.slice(before)
        .filter(
          ([path]) => !path.includes("/coverage?") && new URL(path, "https://test").searchParams.get("q") === "Latest",
        ),
    ).toHaveLength(1);
  },
);

it.each(["before-deadline", "callback-before-commit", "canceled-callback", "flush-before-input", "return-to-applied"])(
  "owns search application across %s",
  async (schedule) => {
    show();
    await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
    vi.useFakeTimers();
    const timers = vi.spyOn(globalThis, "setTimeout");
    const input = screen.getByLabelText("Search table");
    await act(async () => fireEvent.change(input, { target: { value: "old" } }));
    const stale = timers.mock.calls.findLast(([, delay]) => delay === 250)![0] as () => void;
    vi.mocked(api).mockClear();
    await act(async () => {
      if (schedule === "before-deadline") vi.advanceTimersByTime(249);
      if (schedule === "callback-before-commit" || schedule === "return-to-applied") vi.advanceTimersByTime(250);
      if (schedule === "flush-before-input") fireEvent.keyDown(input, { key: "Enter" });
      fireEvent.change(input, { target: { value: schedule === "return-to-applied" ? "" : "new" } });
      if (schedule === "canceled-callback") stale();
    });
    expect(vi.mocked(api)).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Title")).toHaveProperty("disabled", schedule !== "return-to-applied");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(249);
    });
    expect(vi.mocked(api)).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(vi.mocked(api).mock.calls.map(([path]) => new URL(path, "https://test").searchParams.get("q"))).toEqual(
      schedule === "return-to-applied" ? [] : ["new"],
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(vi.mocked(api).mock.calls).toHaveLength(schedule === "return-to-applied" ? 0 : 1);
  },
);

it("ignores IME-confirming Enter after composition end and keeps the existing deadline", async () => {
  show();
  await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
  vi.useFakeTimers();
  const input = screen.getByLabelText("Search table");
  vi.mocked(api).mockClear();
  await act(async () => {
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: "入力" } });
    await vi.advanceTimersByTimeAsync(200);
    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229, isComposing: false });
    fireEvent.keyDown(input, { key: "Process" });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    await vi.advanceTimersByTimeAsync(49);
  });
  expect(vi.mocked(api)).not.toHaveBeenCalled();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(vi.mocked(api)).toHaveBeenCalledTimes(1);
  expect(new URL(vi.mocked(api).mock.calls[0]![0], "https://test").searchParams.get("q")).toBe("入力");
});

it("flushes month changes while retaining the input's active composition", async () => {
  show("calendar");
  await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
  vi.useFakeTimers();
  vi.mocked(api).mockClear();
  await act(async () => {
    fireEvent.compositionStart(screen.getByLabelText("Search table"));
    fireEvent.change(screen.getByLabelText("Search table"), { target: { value: "partial" } });
    fireEvent.change(screen.getByLabelText("Calendar month"), { target: { value: "2030-02" } });
  });
  expect(vi.mocked(api)).toHaveBeenCalledTimes(1);
  expect(new URL(vi.mocked(api).mock.calls[0]![0], "https://test").searchParams.get("q")).toBe("partial");
  await act(async () => {
    fireEvent.change(screen.getByLabelText("Search table"), { target: { value: "next" } });
    fireEvent.keyDown(screen.getByLabelText("Search table"), { key: "Enter", isComposing: false });
  });
  expect(vi.mocked(api)).toHaveBeenCalledTimes(1);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(250);
  });
  expect(vi.mocked(api)).toHaveBeenCalledTimes(2);
  await act(async () => {
    fireEvent.change(screen.getByLabelText("Search table"), { target: { value: "blurred" } });
    fireEvent.blur(screen.getByLabelText("Search table"));
    fireEvent.keyDown(screen.getByLabelText("Search table"), { key: "Enter" });
  });
  expect(vi.mocked(api)).toHaveBeenCalledTimes(3);
});

it.each([false, true])(
  "preserves the visible search draft through table effect reconnection; linked %s",
  async (linked) => {
    const tree = (mode: "visible" | "hidden", owner = member) => (
      <Activity mode={mode}>
        <CollaborativeTablePage
          page={{ id: "table", title: "Activity table" }}
          member={owner}
          queryBase={linked ? "/linked" : undefined}
          initialViewId="calendar"
          onSelectPage={vi.fn()}
        />
      </Activity>
    );
    const view = render(tree("visible"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
    vi.useFakeTimers();
    await act(async () => fireEvent.change(screen.getByLabelText("Calendar month"), { target: { value: "2027-03" } }));
    await act(async () => fireEvent.change(screen.getByLabelText("Search table"), { target: { value: "needle" } }));
    await act(async () => vi.advanceTimersByTime(100));
    view.rerender(tree("hidden"));
    await act(async () => vi.advanceTimersByTime(500));
    vi.mocked(api).mockClear();
    view.rerender(tree("visible"));
    await act(async () => {});
    expect(screen.getByLabelText("Search table")).toHaveValue("needle");
    expect(screen.getByLabelText("Calendar month")).toHaveValue("2027-03");
    expect(screen.getByRole("button", { name: "Views" })).toBeEnabled();
    expect(
      vi.mocked(api).mock.calls.every(([path]) => new URL(path, "http://test").searchParams.get("q") === "needle"),
    ).toBe(true);
    // Canonical reconnection retains the existing mount + socket authorization reads.
    expect(vi.mocked(api).mock.calls.filter(([path]) => !path.includes("/coverage?"))).toHaveLength(linked ? 1 : 2);
    const afterResume = vi.mocked(api).mock.calls.length;
    await act(async () => vi.advanceTimersByTime(1000));
    expect(vi.mocked(api).mock.calls).toHaveLength(afterResume);
    view.rerender(tree("visible", { ...member, user: { id: "replacement" } } as ClientMemberContext));
    await act(async () => {});
    expect(screen.getByLabelText("Search table")).toHaveValue("");
  },
);

const activityMutationTree = (mode: "visible" | "hidden", task = false, linked = true, owner = member) => (
  <Activity mode={mode}>
    <CollaborativeTablePage
      page={{ id: "table", title: "Suspended mutation", taskList: task }}
      member={owner}
      queryBase={linked ? "/linked" : undefined}
      onSelectPage={vi.fn()}
    />
  </Activity>
);
function mutationGate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
it.each(
  [false, true].flatMap((task) =>
    ["success", "conflict", "permission", "denied", "transport", "timeout"].flatMap((outcome) =>
      ["hidden", "reconnected"].map((settlement) => ({ task, outcome, settlement })),
    ),
  ),
)(
  "reconciles $outcome settled $settlement for the same Activity owner; task $task",
  async ({ task, outcome, settlement }) => {
    if (task) taskColumnFixture();
    const original = vi.mocked(api).getMockImplementation()!;
    const mutation = mutationGate(),
      authorization = mutationGate();
    const bodies: Record<string, unknown>[] = [];
    let guardReads = false,
      authorizationStarted = 0;
    const failures: Record<string, Error> = {
      conflict: new ApiClientError(
        409,
        "table_revision_conflict",
        "The table changed. Reloading before retrying the update.",
      ),
      permission: new ApiClientError(403, "read_only", "Your role in this space is read-only."),
      denied: new ApiClientError(403, "table_forbidden", "Access removed."),
      transport: new TypeError("Response lost"),
      timeout: new DOMException("Request timed out", "TimeoutError"),
    };
    vi.mocked(api).mockImplementation(async (path, init) => {
      if (init?.method === "POST" && (path.endsWith("/commands") || path.endsWith("/tasks"))) {
        bodies.push(JSON.parse(String(init.body)));
        if (bodies.length === 1) {
          await mutation.promise;
          if (outcome !== "success") throw failures[outcome];
        }
        data = { ...data, revision: data.revision + 1 };
        return { generation: data.generation, revision: data.revision, result: {} };
      }
      if (guardReads && !init?.method) {
        authorizationStarted++;
        await authorization.promise;
      }
      return original(path, init);
    });
    const view = render(activityMutationTree("visible", task));
    await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
    fireEvent.change(screen.getByLabelText("New row title"), { target: { value: "Submitted title" } });
    fireEvent.click(screen.getByRole("button", { name: "Add row" }));
    await waitFor(() => expect(bodies).toHaveLength(1));
    view.rerender(activityMutationTree("hidden", task));
    if (settlement === "hidden") await act(async () => mutation.release());
    expect(screen.queryByRole("alert", { hidden: true })).toBeNull();
    guardReads = true;
    view.rerender(activityMutationTree("visible", task));
    if (settlement === "reconnected") await act(async () => mutation.release());
    await waitFor(() => expect(authorizationStarted).toBeGreaterThan(0));
    expect(
      screen.queryAllByRole("button", { name: "Add row" }).every((button) => (button as HTMLButtonElement).disabled),
    ).toBe(true);
    const expectedNotice =
      outcome === "success"
        ? "Saved. Refreshing the latest table data…"
        : outcome === "conflict"
          ? `The ${task ? "task list" : "table"} changed. Your edit was not saved. Review the latest values before saving again.`
          : outcome === "permission"
            ? "Your role in this space is read-only. Your edit was not saved. Review the current permissions and available actions before trying again."
            : outcome === "denied"
              ? "Access removed."
              : task
                ? "The task could not be saved."
                : "The table update could not be saved.";
    expect(screen.getByText(expectedNotice)).toBeVisible();
    await act(async () => authorization.release());
    const reload = screen.queryByRole("button", { name: "Reload" });
    if (reload) fireEvent.click(reload);
    await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
    expect(screen.getByLabelText("New row title")).toHaveValue(outcome === "success" ? "" : "Submitted title");
    expect(bodies).toHaveLength(1);
    view.rerender(activityMutationTree("hidden", task));
    view.rerender(activityMutationTree("visible", task));
    await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
    expect(bodies).toHaveLength(1);
    const uncertain = outcome === "transport" || outcome === "timeout";
    if (uncertain) {
      fireEvent.click(await screen.findByRole("button", { name: "Retry saved operation" }));
    } else {
      fireEvent.change(screen.getByLabelText("New row title"), { target: { value: "Next operation" } });
      fireEvent.click(screen.getByRole("button", { name: "Add row" }));
    }
    await waitFor(() => expect(bodies).toHaveLength(2));
    expect(JSON.stringify(bodies[1]) === JSON.stringify(bodies[0])).toBe(uncertain);
    await waitFor(() => expect(screen.getByLabelText("New row title")).toHaveValue(""));
    await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
  },
  5000,
);
it.each([false, true])(
  "reauthorizes canonical suspended success and clears only the submitted snapshot; task %s",
  async (task) => {
    if (task) taskColumnFixture();
    const original = vi.mocked(api).getMockImplementation()!;
    const pending = mutationGate();
    let sent = 0;
    vi.mocked(api).mockImplementation(async (path, init) => {
      if (init?.method === "POST" && (path.endsWith("/commands") || path.endsWith("/tasks"))) {
        sent++;
        await pending.promise;
        data = { ...data, revision: 2 };
        return { generation: 1, revision: 2, result: {} };
      }
      return original(path, init);
    });
    const view = render(activityMutationTree("visible", task, false));
    await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
    fireEvent.change(screen.getByLabelText("New row title"), { target: { value: "Submitted" } });
    fireEvent.click(screen.getByRole("button", { name: "Add row" }));
    await waitFor(() => expect(sent).toBe(1));
    fireEvent.change(screen.getByLabelText("New row title"), { target: { value: "Newer draft" } });
    view.rerender(activityMutationTree("hidden", task, false));
    await act(async () => pending.release());
    view.rerender(activityMutationTree("visible", task, false));
    await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
    expect(screen.getByLabelText("New row title")).toHaveValue("Newer draft");
    expect(sent).toBe(1);
  },
);
it.each([false, true])(
  "acknowledges captured view settings only after its cache reconnects; newer %s",
  async (newer) => {
    const view = render(
      <Activity mode="visible">
        <CollaborativeTablePage
          page={{ id: "table", title: "View settings" }}
          member={member}
          queryBase="/linked"
          initialViewId="grid"
          onSelectPage={vi.fn()}
        />
      </Activity>,
    );
    const tree = (mode: "hidden" | "visible") => (
      <Activity mode={mode}>
        <CollaborativeTablePage
          page={{ id: "table", title: "View settings" }}
          member={member}
          queryBase="/linked"
          initialViewId="grid"
          onSelectPage={vi.fn()}
        />
      </Activity>
    );
    await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Views" }));
    fireEvent.change(screen.getByLabelText("View name"), { target: { value: "Saved settings" } });
    const release = delayNextCommand();
    fireEvent.click(screen.getByRole("button", { name: "Save view" }));
    await waitFor(() => expect(writes).toHaveLength(1));
    if (newer) fireEvent.change(screen.getByLabelText("View name"), { target: { value: "Newer settings" } });
    view.rerender(tree("hidden"));
    await act(async () => release());
    view.rerender(tree("visible"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
    expect(screen.queryByLabelText("View name") !== null).toBe(newer);
    if (!newer) fireEvent.click(screen.getByRole("button", { name: "Views" }));
    expect(screen.getByLabelText("View name")).toHaveValue(newer ? "Newer settings" : "Saved settings");
    expect(screen.queryByText("These settings changed while you were editing.") !== null).toBe(newer);
  },
);
it.each(["queued", "in-flight", "returned-owner", "unmount"])(
  "discards suspended mutation presentation after %s owner retirement",
  async (mode) => {
    const original = vi.mocked(api).getMockImplementation()!;
    const first = mutationGate(),
      second = mutationGate();
    let sent = 0;
    vi.mocked(api).mockImplementation(async (path, init) => {
      if (init?.method === "POST" && path.endsWith("/commands")) {
        const index = ++sent;
        await (index === 1 ? first : second).promise;
        data = { ...data, revision: 2 };
        return { generation: 1, revision: 2, result: {} };
      }
      return original(path, init);
    });
    const view = render(activityMutationTree("visible"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
    fireEvent.change(screen.getByLabelText("New row title"), { target: { value: "Old submission" } });
    fireEvent.click(screen.getByRole("button", { name: "Add row" }));
    await waitFor(() => expect(sent).toBe(1));
    view.rerender(activityMutationTree("hidden"));
    if (mode === "queued") await act(async () => first.release());
    if (mode === "unmount") {
      view.unmount();
      render(activityMutationTree("visible"));
    } else
      view.rerender(
        activityMutationTree("visible", false, true, { ...member, user: { id: "replacement" } } as ClientMemberContext),
      );
    await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
    expect(screen.getByLabelText("New row title")).toHaveValue("");
    if (mode === "returned-owner") {
      view.rerender(activityMutationTree("visible"));
    }
    await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
    fireEvent.change(screen.getByLabelText("New row title"), { target: { value: "New owner submission" } });
    fireEvent.click(screen.getByRole("button", { name: "Add row" }));
    await waitFor(() => expect(sent).toBe(2));
    await act(async () => first.release());
    expect(screen.getByRole("button", { name: "Add row" })).toBeDisabled();
    expect(screen.getByLabelText("New row title")).toHaveValue("New owner submission");
    await act(async () => second.release());
    await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
  },
);

it.each(
  [false, true].flatMap((task) =>
    ["cell_revision_conflict", "table_revision_required", "deletion_pending"].flatMap((code) =>
      [false, true].map((replace) => ({ task, code, replace })),
    ),
  ),
)(
  "keeps authorization separate from $code recovery busy; task $task, replace $replace",
  async ({ task, code, replace }) => {
    if (task) taskColumnFixture();
    const original = vi.mocked(api).getMockImplementation()!;
    const recovery = mutationGate(),
      replacement = mutationGate();
    let mutations = 0,
      oldReads = 0,
      newReads = 0;
    let recoverySignal: AbortSignal | null | undefined;
    vi.mocked(api).mockImplementation(async (path, init) => {
      if (init?.method === "POST" && (path.endsWith("/commands") || path.endsWith("/tasks"))) {
        mutations++;
        throw new ApiClientError(409, code, "Deletion is pending");
      }
      if (mutations && !init?.method) {
        if (path.includes("q=replacement")) {
          newReads++;
          await replacement.promise;
        } else {
          oldReads++;
          recoverySignal = init?.signal;
          await recovery.promise;
        }
      }
      return original(path, init);
    });
    try {
      render(activityMutationTree("visible", task));
      await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
      fireEvent.change(screen.getByLabelText("New row title"), { target: { value: "Keep this draft" } });
      fireEvent.click(screen.getByRole("button", { name: "Add row" }));
      await waitFor(() => expect(oldReads).toBe(1));
      expect(screen.getByRole("button", { name: "Refresh" })).toBeDisabled();
      if (replace) {
        fireEvent.change(screen.getByLabelText("Search table"), { target: { value: "replacement" } });
        fireEvent.keyDown(screen.getByLabelText("Search table"), { key: "Enter" });
      }
      await waitFor(() => expect(newReads).toBe(replace ? 1 : 0));
      expect(recoverySignal?.aborted).toBe(replace);
      await waitFor(() =>
        expect((screen.getByRole("button", { name: "Refresh" }) as HTMLButtonElement).disabled).toBe(!replace),
      );
      expect(screen.getByRole("button", { name: "Views" })).toBeDisabled();
      const visible = task && !replace;
      const title = screen.queryByLabelText("New row title") as HTMLInputElement | null;
      const add = screen.queryByRole("button", { name: "Add row" }) as HTMLButtonElement | null;
      expect(title?.value ?? null).toBe(visible ? "Keep this draft" : null);
      expect(add?.disabled ?? null).toBe(visible ? true : null);
      if (visible) fireEvent.submit(screen.getByLabelText("New row title").closest("form")!);
      expect(mutations).toBe(1);
      await act(async () => {
        recovery.release();
        replacement.release();
      });
      await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
      expect(screen.getByLabelText("New row title")).toHaveValue("Keep this draft");
      expect(mutations).toBe(1);
      expect(oldReads).toBe(1);
      expect(newReads).toBe(replace ? 1 : 0);
    } finally {
      await act(async () => {
        recovery.release();
        replacement.release();
      });
    }
  },
);

it.each([false, true])("keeps recovery settlement busy across hide/reveal; task %s", async (task) => {
  if (task) taskColumnFixture();
  const module = await import("./linked-table-reads"),
    createReads = module.linkedTableReads;
  const handling = mutationGate();
  let started = false,
    mutations = 0;
  const spy = vi.spyOn(module, "linkedTableReads").mockImplementation((options) => {
    const reads = createReads(options);
    return {
      ...reads,
      recover: async () => {
        const result = await reads.recover();
        started = true;
        await handling.promise;
        return result;
      },
    };
  });
  const original = vi.mocked(api).getMockImplementation()!;
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (init?.method === "POST" && (path.endsWith("/commands") || path.endsWith("/tasks"))) {
      mutations++;
      throw new ApiClientError(409, "cell_revision_conflict", "Changed");
    }
    return original(path, init);
  });
  try {
    const view = render(activityMutationTree("visible", task));
    await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
    fireEvent.change(screen.getByLabelText("New row title"), { target: { value: "Preserve recovery draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Add row" }));
    await waitFor(() => expect(started).toBe(true));
    view.rerender(activityMutationTree("hidden", task));
    view.rerender(activityMutationTree("visible", task));
    await waitFor(() => expect(screen.getByLabelText("New row title")).toHaveValue("Preserve recovery draft"));
    expect(screen.getByRole("button", { name: "Add row" })).toBeDisabled();
    fireEvent.submit(screen.getByLabelText("New row title").closest("form")!);
    expect(screen.getByText("A save is already in progress. Wait for it to finish.")).toBeVisible();
    expect(mutations).toBe(1);
    await act(async () => handling.release());
    await waitFor(() => expect(screen.getByRole("button", { name: "Add row" })).toBeEnabled());
    expect(screen.getByLabelText("New row title")).toHaveValue("Preserve recovery draft");
  } finally {
    await act(async () => handling.release());
    spy.mockRestore();
  }
});

it.each([false, true])(
  "defers acknowledgement when the response resolves from layout suspension; task %s",
  async (task) => {
    if (task) taskColumnFixture();
    const cacheModule = await import("./table-view-state");
    const createCache = cacheModule.createTableViewCache;
    const response = mutationGate();
    let capturedCache: ReturnType<typeof createCache> | undefined;
    const trace: string[] = [];
    const cacheSpy = vi.spyOn(cacheModule, "createTableViewCache").mockImplementation(() => {
      const cache = createCache();
      capturedCache = cache;
      return {
        ...cache,
        suspend: () => {
          cache.suspend();
          trace.push("layout-suspended");
          response.release();
        },
      };
    });
    const acknowledge = cacheModule.acknowledgeTableViewSubmission;
    const ackSpy = vi.spyOn(cacheModule, "acknowledgeTableViewSubmission").mockImplementation((submission, value) => {
      if (submission) trace.push(submission.state.lifetime.active ? "active-ack" : "inactive-ack");
      acknowledge(submission, value);
    });
    const original = vi.mocked(api).getMockImplementation()!;
    let mutationCount = 0;
    vi.mocked(api).mockImplementation(async (path, init) => {
      if (init?.method === "POST" && (path.endsWith("/commands") || path.endsWith("/tasks"))) {
        mutationCount++;
        await response.promise;
        trace.push("response-resolved");
        return { generation: 1, revision: 1, result: {} };
      }
      return original(path, init);
    });
    try {
      const view = render(activityMutationTree("visible", task));
      await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
      fireEvent.change(screen.getByLabelText("New row title"), { target: { value: "Captured title" } });
      fireEvent.click(screen.getByRole("button", { name: "Add row" }));
      await waitFor(() => expect(mutationCount).toBe(1));
      view.rerender(activityMutationTree("hidden", task));
      await act(async () => {});
      expect(trace).toEqual(["layout-suspended", "response-resolved"]);
      expect(capturedCache?.view("").snapshot("title", "").value).toBe("Captured title");
      expect(screen.queryByRole("alert", { hidden: true })).toBeNull();
      view.rerender(activityMutationTree("visible", task));
      await waitFor(() => expect(screen.getByRole("button", { name: "Add row" })).toBeEnabled());
      expect(screen.getByLabelText("New row title")).toHaveValue("");
      expect(trace).toContain("active-ack");
      expect(trace).not.toContain("inactive-ack");
      expect(mutationCount).toBe(1);
    } finally {
      response.release();
      cacheSpy.mockRestore();
      ackSpy.mockRestore();
    }
  },
);

it.each([false, true])(
  "clears a matching busy message after deferred failure even when every read fails; task %s",
  async (task) => {
    if (task) taskColumnFixture();
    const response = mutationGate();
    const original = vi.mocked(api).getMockImplementation()!;
    let mutationCount = 0;
    let failReads = false;
    vi.mocked(api).mockImplementation(async (path, init) => {
      if (init?.method === "POST" && (path.endsWith("/commands") || path.endsWith("/tasks"))) {
        mutationCount++;
        await response.promise;
        throw new TypeError("Lost response");
      }
      if (failReads) throw new TypeError("Unavailable read");
      return original(path, init);
    });
    const view = render(activityMutationTree("visible", task));
    await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
    fireEvent.change(screen.getByLabelText("New row title"), { target: { value: "Retain this title" } });
    const form = screen.getByLabelText("New row title").closest("form")!;
    fireEvent.submit(form);
    await waitFor(() => expect(mutationCount).toBe(1));
    fireEvent.submit(form);
    expect(screen.getByText("A save is already in progress. Wait for it to finish.")).toBeVisible();
    view.rerender(activityMutationTree("hidden", task));
    await act(async () => response.release());
    failReads = true;
    view.rerender(activityMutationTree("visible", task));
    await screen.findByRole("button", { name: "Retry saved operation" });
    expect(screen.queryByText("A save is already in progress. Wait for it to finish.")).toBeNull();
    expect(mutationCount).toBe(1);
  },
);

it.each(["property", "option"].flatMap((kind) => [false, true].map((newer) => ({ kind, newer }))))(
  "replays captured $kind acknowledgements after suspension; newer $newer",
  async ({ kind, newer }) => {
    const view = render(activityMutationTree("visible"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Properties" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Properties" }));
    const label = kind === "property" ? "New property name" : "New option for State";
    fireEvent.change(screen.getByLabelText(label), { target: { value: "Submitted setting" } });
    const release = delayNextCommand();
    fireEvent.click(screen.getByRole("button", { name: kind === "property" ? "Add property" : "Add option" }));
    await waitFor(() => expect(writes).toHaveLength(1));
    if (newer) fireEvent.change(screen.getByLabelText(label), { target: { value: "Newer setting" } });
    view.rerender(activityMutationTree("hidden"));
    await act(async () => release());
    view.rerender(activityMutationTree("visible"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Properties" })).toBeEnabled());
    expect(screen.getByLabelText(label)).toHaveValue(newer ? "Newer setting" : "");
    expect(writes).toHaveLength(1);
  },
);

it.each([false, true])(
  "preserves timeout fallback while normalizing a disconnected API failure; task %s",
  async (task) => {
    if (task) taskColumnFixture();
    const original = vi.mocked(api).getMockImplementation()!;
    const response = mutationGate();
    let mutationCount = 0;
    let holdReads = false;
    const readGate = mutationGate();
    vi.mocked(api).mockImplementation(async (path, init) => {
      if (init?.method === "POST" && (path.endsWith("/commands") || path.endsWith("/tasks"))) {
        mutationCount++;
        await response.promise;
        throw new ApiClientError(503, "storage_unavailable", "Internal timeout detail", false, {
          cause: new DOMException("Expired", "TimeoutError"),
        });
      }
      if (holdReads && !init?.method) await readGate.promise;
      return original(path, init);
    });
    const view = render(activityMutationTree("visible", task));
    await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
    fireEvent.change(screen.getByLabelText("New row title"), { target: { value: "Keep this draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Add row" }));
    await waitFor(() => expect(mutationCount).toBe(1));
    view.rerender(activityMutationTree("hidden", task));
    await act(async () => response.release());
    holdReads = true;
    view.rerender(activityMutationTree("visible", task));
    await screen.findByRole("button", { name: "Retry saved operation" });
    try {
      expect(screen.getByRole("alert")).not.toHaveTextContent("Internal timeout detail");
      expect(screen.getByRole("alert")).toHaveTextContent(
        task ? "The task could not be saved." : "The table update could not be saved.",
      );
      expect(mutationCount).toBe(1);
    } finally {
      await act(async () => readGate.release());
    }
  },
);

it.each(["add_option", "save_view", "delete_view"])("retains captured retry success actions for %s", async (kind) => {
  const changed = vi.fn();
  render(
    <CollaborativeTablePage
      page={{ id: "table", title: "Retry probe" }}
      member={member}
      queryBase="/linked"
      initialViewId="grid"
      onSelectPage={vi.fn()}
      onViewChanged={changed}
    />,
  );
  await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
  if (kind === "add_option") {
    fireEvent.click(screen.getByRole("button", { name: "Properties" }));
    fireEvent.change(screen.getByLabelText("New option for State"), { target: { value: "Urgent" } });
  } else {
    fireEvent.click(screen.getByRole("button", { name: "Views" }));
    if (kind === "save_view")
      fireEvent.change(screen.getByLabelText("View name"), { target: { value: "Saved settings" } });
  }
  failure = new TypeError("Lost response");
  fireEvent.click(
    screen.getByRole("button", {
      name: kind === "add_option" ? "Add option" : kind === "save_view" ? "Save view" : "Delete view",
    }),
  );
  const retry = await screen.findByRole("button", { name: "Retry saved operation" });
  await waitFor(() => expect(retry).toBeEnabled());
  fireEvent.click(retry);
  await waitFor(() => expect(writes).toHaveLength(2));
  await waitFor(() => expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled());
  expect(writes[1]).toEqual(writes[0]);
  expect((screen.queryByLabelText("New option for State") as HTMLInputElement | null)?.value).toBe(
    kind === "add_option" ? "" : undefined,
  );
  expect(screen.queryByLabelText("View name")).toBeNull();
  expect(changed.mock.calls).toEqual(kind === "delete_view" ? [[""]] : []);
  expect(vi.mocked(api).mock.calls.at(-1)?.[0].includes("viewId=grid")).toBe(kind !== "delete_view");
});

it("resets the deleted view after an applied search change", async () => {
  const changed = vi.fn();
  render(
    <CollaborativeTablePage
      page={{ id: "table", title: "Delete probe" }}
      member={member}
      queryBase="/linked"
      initialViewId="grid"
      onSelectPage={vi.fn()}
      onViewChanged={changed}
    />,
  );
  await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "Views" }));
  const release = delayNextCommand();
  fireEvent.click(screen.getByRole("button", { name: "Delete view" }));
  await waitFor(() => expect(writes).toHaveLength(1));
  fireEvent.change(screen.getByLabelText("Search table"), { target: { value: "needle" } });
  fireEvent.keyDown(screen.getByLabelText("Search table"), { key: "Enter" });
  await waitFor(() => expect(vi.mocked(api).mock.calls.some(([path]) => path.includes("q=needle"))).toBe(true));
  vi.mocked(api).mockClear();
  await act(async () => release());
  await waitFor(() => expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled());
  expect(data.views.some((view) => view.id === "grid")).toBe(false);
  expect(changed).toHaveBeenCalledExactlyOnceWith("");
  const paths = vi.mocked(api).mock.calls.map(([path]) => path);
  expect(new URL(paths.at(-1)!, "https://test").searchParams.get("q")).toBeNull();
  expect(paths.at(-1)).not.toContain("viewId=grid");
});

it("mismatched account retirement rejects old completion despite active presentation", async () => {
  const access = await import("./realtime-access-status");
  const cache = await import("./table-view-state");
  const ack = vi.spyOn(cache, "acknowledgeTableViewSubmission");
  const response = mutationGate();
  await act(async () => access.setRealtimeAccessAccount("owner\0workspace"));
  const original = vi.mocked(api).getMockImplementation()!;
  let count = 0;
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (init?.method === "POST" && path.endsWith("/commands")) {
      count++;
      await response.promise;
      return { generation: 1, revision: 1, result: {} };
    }
    return original(path, init);
  });
  try {
    render(activityMutationTree("visible"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
    fireEvent.change(screen.getByLabelText("New row title"), { target: { value: "Old owner" } });
    fireEvent.click(screen.getByRole("button", { name: "Add row" }));
    await waitFor(() => expect(count).toBe(1));
    await act(async () => access.setRealtimeAccessAccount("replacement\0workspace"));
    await act(async () => response.release());
    expect(ack).not.toHaveBeenCalled();
    expect(screen.queryByText("Saved. Refreshing the latest table data…")).toBeNull();
  } finally {
    ack.mockRestore();
    await act(async () => {
      response.release();
      access.setRealtimeAccessAccount("");
    });
  }
});

it.each([false, true].flatMap((task) => [false, true].map((conflict) => ({ task, conflict }))))(
  "replays a layout-only Suspense outcome once; task $task, conflict $conflict",
  async ({ task, conflict }) => {
    if (task) taskColumnFixture();
    const response = mutationGate(),
      suspension = mutationGate(),
      authorization = mutationGate();
    const trace: string[] = [];
    let suspended = false,
      mutationCount = 0,
      settled = false,
      reads = 0;
    const original = vi.mocked(api).getMockImplementation()!;
    vi.mocked(api).mockImplementation(async (path, init) => {
      if (init?.method === "POST" && (path.endsWith("/commands") || path.endsWith("/tasks"))) {
        mutationCount++;
        await response.promise;
        settled = true;
        if (conflict) throw new ApiClientError(409, "cell_revision_conflict", "Cell changed");
        data.revision = 2;
        return { generation: 1, revision: 2, result: {} };
      }
      if (settled && !init?.method) {
        reads++;
        await authorization.promise;
      }
      return original(path, init);
    });
    function Tracker() {
      useLayoutEffect(() => {
        trace.push("layout-on");
        return () => {
          trace.push("layout-off");
        };
      }, []);
      useEffect(() => {
        trace.push("passive-on");
        return () => {
          trace.push("passive-off");
        };
      }, []);
      return null;
    }
    function Blocker() {
      if (suspended) throw suspension.promise;
      return null;
    }
    const tree = () => (
      <Suspense fallback={<p>Boundary waiting</p>}>
        <Tracker />
        <CollaborativeTablePage
          page={{ id: "table", title: "Suspense", taskList: task }}
          member={member}
          queryBase="/linked"
          onSelectPage={vi.fn()}
        />
        <Blocker />
      </Suspense>
    );
    const view = render(tree());
    try {
      await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
      fireEvent.change(screen.getByLabelText("New row title"), { target: { value: "Submitted" } });
      fireEvent.click(screen.getByRole("button", { name: "Add row" }));
      await waitFor(() => expect(mutationCount).toBe(1));
      suspended = true;
      view.rerender(tree());
      expect(trace).toEqual(["layout-on", "passive-on", "layout-off"]);
      await act(async () => response.release());
      expect(screen.getByLabelText("New row title")).toHaveValue("Submitted");
      expect(screen.queryByRole("alert", { hidden: true })).toBeNull();
      suspended = false;
      await act(async () => {
        suspension.release();
        view.rerender(tree());
      });
      expect(trace).toEqual(["layout-on", "passive-on", "layout-off", "layout-on"]);
      await waitFor(() => expect(reads).toBe(1));
      expect(screen.getByRole("button", { name: "Views" })).toBeDisabled();
      await act(async () => authorization.release());
      await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
      expect(screen.queryByText("A save is already in progress. Wait for it to finish.")).toBeNull();
      expect(screen.getByLabelText("New row title")).toHaveValue(conflict ? "Submitted" : "");
      expect(mutationCount).toBe(1);
      expect(reads).toBe(1);
    } finally {
      await act(async () => {
        response.release();
        suspension.release();
        authorization.release();
      });
    }
  },
);

it("retains newer option text when a saved retry acknowledges the original snapshot", async () => {
  show("grid");
  await waitFor(() => expect(screen.getByRole("button", { name: "Properties" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "Properties" }));
  fireEvent.change(screen.getByLabelText("New option for State"), { target: { value: "Submitted" } });
  failure = new TypeError("Lost response");
  fireEvent.click(screen.getByRole("button", { name: "Add option" }));
  const retry = await screen.findByRole("button", { name: "Retry saved operation" });
  await waitFor(() => expect(retry).toBeEnabled());
  fireEvent.change(screen.getByLabelText("New option for State"), { target: { value: "Newer option" } });
  fireEvent.click(retry);
  await waitFor(() => expect(writes).toHaveLength(2));
  await waitFor(() => expect(screen.getByRole("button", { name: "Properties" })).toBeEnabled());
  expect(writes[1]).toEqual(writes[0]);
  expect(screen.getByLabelText("New option for State")).toHaveValue("Newer option");
});

it.each(["month", "different-view"])("completes view deletion after a %s change", async (change) => {
  const changed = vi.fn();
  const tree = (initialViewId: string) => (
    <CollaborativeTablePage
      page={{ id: "table", title: "Deletion" }}
      member={member}
      queryBase="/linked"
      initialViewId={initialViewId}
      onSelectPage={vi.fn()}
      onViewChanged={changed}
    />
  );
  const view = render(tree("calendar"));
  await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "Views" }));
  const release = delayNextCommand();
  fireEvent.click(screen.getByRole("button", { name: "Delete view" }));
  await waitFor(() => expect(writes).toHaveLength(1));
  if (change === "month") fireEvent.change(screen.getByLabelText("Calendar month"), { target: { value: "2030-02" } });
  else view.rerender(tree("board"));
  await waitFor(() =>
    expect(
      vi.mocked(api).mock.calls.some(([path]) => path.includes(change === "month" ? "month=2030-02" : "viewId=board")),
    ).toBe(true),
  );
  await act(async () => release());
  await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toBeEnabled());
  expect(writes).toHaveLength(1);
  expect(changed.mock.calls).toEqual(change === "month" ? [[""]] : []);
  const query = new URL(vi.mocked(api).mock.calls.at(-1)![0], "https://test").searchParams;
  expect(query.get("viewId")).toBe(change === "month" ? null : "board");
});
