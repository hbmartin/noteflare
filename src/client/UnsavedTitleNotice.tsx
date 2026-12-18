import type { UnsavedTitle } from "./page-title-draft";

/** Sits with the page title while a refused title waits to be saved explicitly or set aside. */
export function UnsavedTitleNotice({
  unsaved,
  canSave,
  onSave,
  onDiscard,
}: {
  unsaved: UnsavedTitle;
  canSave: boolean;
  onSave: () => void;
  onDiscard: () => void;
}) {
  return (
    <div className="notice unsaved-title" role="alert">
      <span>
        {unsaved.reason === "locked"
          ? `The page was locked before your title “${unsaved.value}” was saved. Save it once the page is unlocked.`
          : `The page changed before your title “${unsaved.value}” was saved, so the saved title is shown.`}
      </span>
      <button type="button" disabled={!canSave} onClick={onSave}>
        Save my title
      </button>
      <button type="button" onClick={onDiscard}>
        Keep the saved title
      </button>
    </div>
  );
}
