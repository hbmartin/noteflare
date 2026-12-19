import type { UnsavedTitle } from "./page-title-draft";

/** Sits with the page title while a refused title waits to be saved explicitly or set aside. */
export function UnsavedTitleNotice({
  unsaved,
  ready,
  canSave,
  onSave,
  onDiscard,
}: {
  unsaved: UnsavedTitle;
  /** Whether the title field shows the saved metadata yet. */
  ready: boolean;
  canSave: boolean;
  onSave: () => void;
  onDiscard: () => void;
}) {
  return (
    <div className="notice unsaved-title" role="alert">
      <span>
        {unsaved.reason === "locked"
          ? `The page was locked before your title “${unsaved.value}” was saved. Save it once the page is unlocked.`
          : ready
            ? `The page changed before your title “${unsaved.value}” was saved, so the saved title is shown.`
            : `The page changed before your title “${unsaved.value}” was saved. Loading the saved title…`}
      </span>
      <button type="button" disabled={!ready || !canSave} onClick={onSave}>
        Save my title
      </button>
      <button type="button" onClick={onDiscard}>
        Keep the saved title
      </button>
    </div>
  );
}
