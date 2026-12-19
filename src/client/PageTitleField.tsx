import type { usePageTitleDraft } from "./page-title-draft";
import type { RefusedTitle } from "./title-state";

export function PageTitleField({
  title,
  readOnly,
  canSave,
  diagram = false,
}: {
  title: ReturnType<typeof usePageTitleDraft>;
  readOnly: boolean;
  canSave: boolean;
  diagram?: boolean;
}) {
  const pending = title.pending;
  const unknown = pending?.phase === "unknown";
  return (
    <>
      <input
        className={diagram ? "page-title diagram-title" : "page-title"}
        aria-label="Page title"
        value={title.value}
        onChange={(event) => title.change(event.target.value)}
        onBlur={() => {
          if (canSave) title.save();
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing) event.currentTarget.blur();
        }}
        readOnly={readOnly}
      />
      <output>
        {pending?.phase === "saving" && "Saving title…"}
        {pending?.phase === "checking" && "Checking save…"}
      </output>
      {unknown && (
        <div className="notice unsaved-title" role="alert">
          <span>
            Couldn’t confirm save for “{pending.value}”. {title.compared && <>Current title is “{title.savedTitle}”.</>}
          </span>
          <button type="button" onClick={() => title.check()}>
            Check again
          </button>
          {title.compared && (
            <button type="button" onClick={() => title.keepEditing()}>
              Keep editing
            </button>
          )}
        </div>
      )}
      {title.explicit && (
        <div className="notice unsaved-title">
          <output>
            {!pending && title.error ? "Title unsaved" : "Newer title unsaved"}
            {!pending && title.canSubmit && <> · Current title is “{title.savedTitle}”</>}
          </output>
          <button type="button" disabled={!canSave || !title.canSubmit} onClick={() => title.saveNewer()}>
            Save title
          </button>
          <button type="button" onClick={() => title.discardDraft()}>
            Discard draft
          </button>
        </div>
      )}
      {title.unsaved && (
        <UnsavedTitleNotice
          unsaved={title.unsaved}
          shown={title.unsavedShown}
          canSave={canSave && title.canSubmit}
          onSave={() => title.retry()}
          onDiscard={() => title.discard()}
        />
      )}
      {title.error && (
        <p className="form-error" role="alert">
          {title.error}
        </p>
      )}
    </>
  );
}

/** Sits with the page title while a refused title waits to be saved explicitly or set aside. */
function UnsavedTitleNotice({
  unsaved,
  shown,
  canSave,
  onSave,
  onDiscard,
}: {
  unsaved: RefusedTitle;
  /** What the title field shows. Saving the refused title is offered only over the saved title. */
  shown: ReturnType<typeof usePageTitleDraft>["unsavedShown"];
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
        {shown === "draft" ? "Dismiss refused title" : "Keep the saved title"}
      </button>
    </div>
  );
}
