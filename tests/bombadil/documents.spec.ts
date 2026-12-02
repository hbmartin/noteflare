import { always, eventually, now } from "@antithesishq/bombadil";
import { actions, extract, registerCustomAction, weighted } from "@antithesishq/bombadil/browser";
import { clickTargets, clicks, waitFor } from "./support.ts";

export { noUncaughtExceptions, noUnhandledPromiseRejections } from "@antithesishq/bombadil/browser/defaults/properties";

const id = "bombadil-documents";
const savedKey = "bombadil-document-edit";
const editor = "main[data-document-page-id='bombadil-documents'] .bn-editor[contenteditable=true]";
const state = extract(({ document, window, lastAction }) => ({
  ready: Boolean(document.querySelector("main[data-document-page-id] .bn-editor[contenteditable=true]")),
  editable: Boolean(
    document.querySelector("main[data-document-page-id='bombadil-documents'] .bn-editor[contenteditable=true]"),
  ),
  page: new URL(window.location.href).searchParams.get("page"),
  saved: window.sessionStorage.getItem("bombadil-document-edit"),
  rendered: document.querySelector("main[data-document-page-id='bombadil-documents'] .bn-editor")?.textContent ?? "",
  reloaded: lastAction === "Reload",
}));
const pages = clickTargets("[role=treeitem] .page-link", ["Bombadil document", "Bombadil peer"]);

const editDocument = registerCustomAction("editDocument", async (document, window, text: string) => {
  const field = document.querySelector<HTMLElement>(editor);
  if (!field) return;
  const index = Number(window.sessionStorage.getItem("bombadil-edit-count") ?? 0) + 1;
  const token = `${text}-${index}`;
  field.focus();
  document.execCommand("insertText", false, `${token} `);
  await waitFor("the durable document edit", async () => {
    const response = await window.fetch(`/api/pages/${id}/content`);
    return response.ok && (await response.text()).includes(token);
  });
  window.sessionStorage.setItem(savedKey, token);
  window.sessionStorage.setItem("bombadil-edit-count", String(index));
});

export const exploreDocuments = weighted([
  [5, actions(() => (state.current.editable ? [editDocument("NoteFlare"), editDocument("Bombadil")] : []))],
  [2, actions(() => clicks(pages))],
  [2, actions(() => (state.current.page === id && state.current.saved && state.current.editable ? ["Reload"] : []))],
  [1, "Wait"],
]);

export const editorOpens = eventually(() => state.current.ready).within(20, "seconds");
export const editorSaves = eventually(() => Boolean(state.current.saved)).within(35, "seconds");
export const committedEditSurvivesReload = always(
  now(() => state.current.reloaded && state.current.page === id && Boolean(state.current.saved)).implies(
    eventually(() => Boolean(state.current.saved && state.current.rendered.includes(state.current.saved))).within(
      12,
      "seconds",
    ),
  ),
);
