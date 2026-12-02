import { always, eventually, now } from "@antithesishq/bombadil";
import { actions, extract, registerCustomAction, weighted } from "@antithesishq/bombadil/browser";
import { changeInput, waitFor } from "./support.ts";

export { noUncaughtExceptions, noUnhandledPromiseRejections } from "@antithesishq/bombadil/browser/defaults/properties";

const state = extract(({ document, window }) => ({
  ready: Boolean(document.querySelector("select[aria-label='Saved table view']")),
  board: Boolean(document.querySelector(".table-live .table-board-group")),
  view: document.querySelector<HTMLSelectElement>("select[aria-label='Saved table view']")?.value ?? null,
  search: document.querySelector<HTMLInputElement>("input[aria-label='Search table']")?.value ?? "",
  changedView: window.sessionStorage.getItem("bombadil-changed-view") === "yes",
  searched: window.sessionStorage.getItem("bombadil-searched-table") === "yes",
}));

const changeView = registerCustomAction("changeTableView", async (document, window, view: string) => {
  const select = document.querySelector<HTMLSelectElement>("select[aria-label='Saved table view']");
  if (!select) return;
  changeInput(select, view);
  await waitFor(view ? "the saved Board" : "the Grid", () =>
    Boolean(document.querySelector(view ? ".table-live .table-board-group" : ".table-grid-scroll")),
  );
  window.sessionStorage.setItem("bombadil-changed-view", "yes");
});

const search = registerCustomAction("searchTable", async (document, window, query: string) => {
  const input = document.querySelector<HTMLInputElement>("input[aria-label='Search table']");
  if (!input) return;
  changeInput(input, query);
  await waitFor("the matching table rows", () => {
    const captions = Array.from(
      document.querySelectorAll<HTMLInputElement | HTMLButtonElement>(
        '.table-grid-scroll input[aria-label="Summary"], .table-board .table-card > button',
      ),
      (node) => (node instanceof HTMLInputElement ? node.value : node.textContent?.trim()),
    );
    return query
      ? captions.length === 1 && captions[0] === `${query} row`
      : captions.length === 2 && captions.includes("Alpha row") && captions.includes("Beta row");
  });
  window.sessionStorage.setItem("bombadil-searched-table", "yes");
});

export const exploreTables = weighted([
  [4, actions(() => (state.current.ready ? [changeView(state.current.view ? "" : "bombadil-board")] : []))],
  [
    4,
    actions(() =>
      state.current.ready ? ["Alpha", "Beta", ""].filter((query) => query !== state.current.search).map(search) : [],
    ),
  ],
  [1, "Wait"],
]);

export const tableOpens = eventually(() => state.current.ready).within(20, "seconds");
export const viewAndSearchWork = eventually(() => state.current.changedView && state.current.searched).within(
  35,
  "seconds",
);
export const boardStaysInSync = always(
  now(() => state.current.view === "bombadil-board").implies(
    eventually(() => state.current.board).within(8, "seconds"),
  ),
);
