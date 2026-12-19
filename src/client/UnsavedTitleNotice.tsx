import type { UnsavedTitle, UnsavedTitleShown } from "./page-title-draft";

/** Sits with the page title while a refused title waits to be saved explicitly or set aside. */
export function UnsavedTitleNotice({
  unsaved,
  shown,
  canSave,
  onSave,
  onDiscard,
}: {
  unsaved: UnsavedTitle;
  /** What the title field shows. Saving the refused title is offered only over the saved title. */
  shown: UnsavedTitleShown;
  canSave: boolean;
  onSave: () => void;
  onDiscard: () => void;
}) {
  return (
    <div className="notice unsaved-title" role="alert">
      <span>
        {unsaved.reason === "locked"
          ? `The page was locked before your title “${unsaved.value}” was saved. Save it once the page is unlocked.`
          : shown === "saved"
            ? `The page changed before your title “${unsaved.value}” was saved, so the saved title is shown.`
            : shown === "loading"
              ? `The page changed before your title “${unsaved.value}” was saved. Loading the saved title…`
              : `The page changed before your title “${unsaved.value}” was saved.`}
      </span>
      <button type="button" disabled={shown !== "saved" || !canSave} onClick={onSave}>
        Save my title
      </button>
      <button type="button" onClick={onDiscard}>
        Keep the saved title
      </button>
    </div>
  );
}
