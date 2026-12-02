import { always, eventually, now } from "@antithesishq/bombadil";
import { actions, extract, registerCustomAction, weighted } from "@antithesishq/bombadil/browser";
import { changeInput, clickTargets, clicks, waitFor } from "./support.ts";

export { noUncaughtExceptions, noUnhandledPromiseRejections } from "@antithesishq/bombadil/browser/defaults/properties";

const statuses = ["todo", "doing", "done"];
const state = extract(({ document, window, lastAction }) => {
  const status = document.querySelector<HTMLSelectElement>("select[aria-label='Status for Bombadil task']");
  return {
    ready: Boolean(status),
    editable: Boolean(status && !status.disabled),
    status: status?.value ?? null,
    saved: window.sessionStorage.getItem("bombadil-task-status"),
    reloaded: lastAction === "Reload",
    switched:
      lastAction !== null &&
      typeof lastAction === "object" &&
      "Click" in lastAction &&
      ["Table", "Board"].includes(lastAction.Click.fingerprint.textContent ?? ""),
  };
});
const controls = clickTargets("button", ["Edit tasks", "Finish editing", "Table", "Board"]);

const setStatus = registerCustomAction("changeTaskStatus", async (document, window, status: string) => {
  const field = document.querySelector<HTMLSelectElement>("select[aria-label='Status for Bombadil task']");
  if (!field || field.disabled) return;
  changeInput(field, status);
  await waitFor("the committed task status", async () => {
    const response = await window.fetch("/api/tasks?listId=bombadil-tasks");
    const result = response.ok ? await response.json() : null;
    return result?.tasks.some(
      (task: { title: string; status: string }) => task.title === "Bombadil task" && task.status === status,
    );
  });
  await waitFor(
    "the visible task status",
    () => document.querySelector<HTMLSelectElement>("select[aria-label='Status for Bombadil task']")?.value === status,
  );
  window.sessionStorage.setItem("bombadil-task-status", status);
});

export const exploreTasks = weighted([
  [4, actions(() => clicks(controls))],
  [
    5,
    actions(() =>
      state.current.editable ? statuses.filter((status) => status !== state.current.status).map(setStatus) : [],
    ),
  ],
  [1, actions(() => (state.current.ready && !state.current.editable && state.current.saved ? ["Reload"] : []))],
  [1, "Wait"],
]);

export const taskOpens = eventually(() => state.current.ready).within(20, "seconds");
export const taskStatusSaves = eventually(() => Boolean(state.current.saved)).within(35, "seconds");
export const taskStatusSurvivesViewChanges = always(
  now(() => (state.current.reloaded || state.current.switched) && Boolean(state.current.saved)).implies(
    eventually(() => state.current.ready && state.current.status === state.current.saved).within(12, "seconds"),
  ),
);
