import { useContext, useEffect, useMemo, useState, type FormEvent } from "react";
import {
  PAGE_LIST_MAX_HEADING,
  PAGE_LIST_MAX_LIMIT,
  PAGE_LIST_MAX_TAGS,
  pageListHeading,
  parsePageListConfig,
  type PageListConfig,
} from "../shared/page-lists";
import type { Tag } from "../shared/types";
import { api, apiErrorMessage } from "./api";
import { EditorFeatureContext } from "./editor-feature-context";
import { useNearViewport } from "./near-viewport";
import { subscribePageList, type PageListState } from "./page-list-pool";

/** The block's stored props: tag lists are JSON strings because BlockNote props are primitives. */
export type PageListProps = {
  mode: PageListConfig["mode"];
  tagIds: string;
  excludeTagIds: string;
  match: PageListConfig["match"];
  scope: PageListConfig["scope"];
  sort: PageListConfig["sort"];
  limit: number;
  heading: string;
  showSpace: boolean;
};

const DEFAULT_CONFIG = parsePageListConfig({})!;
const settingsRequests = new Set<string>();

/** Asks a newly inserted list to open its settings once it renders. */
export function requestPageListSettings(blockId: string) {
  settingsRequests.add(blockId);
}

function storedProps(config: PageListConfig): PageListProps {
  return { ...config, tagIds: JSON.stringify(config.tagIds), excludeTagIds: JSON.stringify(config.excludeTagIds) };
}

const updatedFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

type TagFilter = "" | "include" | "exclude";

function PageListSettings({
  initial,
  replaceAll,
  onCancel,
  onSave,
}: {
  initial: PageListConfig;
  /** An unreadable stored config is replaced as a whole. */
  replaceAll: boolean;
  onCancel: () => void;
  onSave: (changes: Partial<PageListProps>) => void;
}) {
  const [draft, setDraft] = useState(initial);
  const [tags, setTags] = useState<Tag[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    void api<{ tags: Tag[] }>("/api/tags", { signal: controller.signal })
      .then((result) => setTags(result.tags))
      .catch((cause) => {
        if (!controller.signal.aborted) setError(apiErrorMessage(cause, "Tags could not be loaded."));
      });
    return () => controller.abort();
  }, []);
  const filterOf = (id: string): TagFilter =>
    draft.tagIds.includes(id) ? "include" : draft.excludeTagIds.includes(id) ? "exclude" : "";
  const setFilter = (id: string, filter: TagFilter) =>
    setDraft((current) => ({
      ...current,
      tagIds:
        filter === "include"
          ? [...current.tagIds.filter((tag) => tag !== id), id]
          : current.tagIds.filter((tag) => tag !== id),
      excludeTagIds:
        filter === "exclude"
          ? [...current.excludeTagIds.filter((tag) => tag !== id), id]
          : current.excludeTagIds.filter((tag) => tag !== id),
    }));
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (draft.tagIds.length > PAGE_LIST_MAX_TAGS || draft.excludeTagIds.length > PAGE_LIST_MAX_TAGS) {
      setError(`Choose at most ${PAGE_LIST_MAX_TAGS} tags to include and ${PAGE_LIST_MAX_TAGS} to leave out.`);
      return;
    }
    if (draft.mode === "tags" && !draft.tagIds.length) {
      setError("Choose at least one tag to include.");
      return;
    }
    const next = storedProps({ ...draft, heading: draft.heading.trim() });
    const before = storedProps(initial);
    // Send only what changed, so a collaborator's edit to another setting survives.
    const changes = Object.fromEntries(
      Object.entries(next).filter(([key, value]) => replaceAll || before[key as keyof PageListProps] !== value),
    ) as Partial<PageListProps>;
    onSave(changes);
  };
  return (
    <form className="page-list-settings" onSubmit={submit}>
      <fieldset>
        <legend>Show</legend>
        <label>
          <input
            type="radio"
            name="page-list-mode"
            checked={draft.mode === "recent"}
            onChange={() => setDraft({ ...draft, mode: "recent" })}
          />
          Recently updated pages
        </label>
        <label>
          <input
            type="radio"
            name="page-list-mode"
            checked={draft.mode === "tags"}
            onChange={() => setDraft({ ...draft, mode: "tags" })}
          />
          Pages with chosen tags
        </label>
      </fieldset>
      <fieldset>
        <legend>Tags</legend>
        {tags === null ? (
          !error && <p>Loading tags…</p>
        ) : tags.length ? (
          tags.map((tag) => (
            <label key={tag.id} className="page-list-tag">
              <span>{tag.name}</span>
              <select
                aria-label={`Filter by ${tag.name}`}
                value={filterOf(tag.id)}
                onChange={(event) => setFilter(tag.id, event.target.value as TagFilter)}
              >
                <option value="">Any</option>
                <option value="include">Include</option>
                <option value="exclude">Leave out</option>
              </select>
            </label>
          ))
        ) : (
          <p>No tags yet.</p>
        )}
        <label>
          Pages need
          <select
            value={draft.match}
            onChange={(event) => setDraft({ ...draft, match: event.target.value as PageListConfig["match"] })}
          >
            <option value="any">any included tag</option>
            <option value="all">every included tag</option>
          </select>
        </label>
      </fieldset>
      <label>
        From
        <select
          value={draft.scope}
          onChange={(event) => setDraft({ ...draft, scope: event.target.value as PageListConfig["scope"] })}
        >
          <option value="space">this space</option>
          <option value="workspace">all spaces I can open</option>
        </select>
      </label>
      <label>
        Sort by
        <select
          value={draft.sort}
          onChange={(event) => setDraft({ ...draft, sort: event.target.value as PageListConfig["sort"] })}
        >
          <option value="updated">last updated</option>
          <option value="title">title</option>
        </select>
      </label>
      <label>
        Show up to
        <input
          type="number"
          min={1}
          max={PAGE_LIST_MAX_LIMIT}
          value={draft.limit}
          onChange={(event) =>
            setDraft({
              ...draft,
              limit: Math.min(PAGE_LIST_MAX_LIMIT, Math.max(1, Math.trunc(Number(event.target.value) || 1))),
            })
          }
        />
        pages
      </label>
      <label>
        Heading
        <input
          value={draft.heading}
          maxLength={PAGE_LIST_MAX_HEADING}
          placeholder={pageListHeading({ ...draft, heading: "" })}
          onChange={(event) => setDraft({ ...draft, heading: event.target.value })}
        />
      </label>
      <label>
        <input
          type="checkbox"
          checked={draft.showSpace}
          onChange={(event) => setDraft({ ...draft, showSpace: event.target.checked })}
        />
        Show each page's space
      </label>
      {error && <p role="alert">{error}</p>}
      <footer>
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
        <button type="submit">Save</button>
      </footer>
    </form>
  );
}

/**
 * A live list of pages. Results are queried with each reader's own access and never stored in the
 * document, so viewers and exports see only what they may open.
 */
export function PageListBlock({
  id,
  props,
  editable,
  save,
}: {
  id: string;
  props: Record<string, unknown>;
  editable: boolean;
  save: (changes: Partial<PageListProps>) => void;
}) {
  const context = useContext(EditorFeatureContext);
  const { ref, ready } = useNearViewport();
  const config = useMemo(() => parsePageListConfig(props), [props]);
  const configKey = config ? JSON.stringify(config) : null;
  const account = context ? `${context.member.user.id}:${context.member.workspace.id}` : null;
  const hostId = context?.hostId ?? null;
  const waiting = config?.mode === "tags" && !config.tagIds.length;
  const [state, setState] = useState<PageListState>({ status: "loading", items: [] });
  // Read the insertion request without consuming it: StrictMode may run this initializer twice.
  const [settingsOpen, setSettingsOpen] = useState(() => editable && settingsRequests.has(id));
  useEffect(() => {
    settingsRequests.delete(id);
  }, [id]);
  useEffect(() => {
    if (!account || !hostId || !configKey || waiting || !ready) return undefined;
    return subscribePageList(account, hostId, JSON.parse(configKey) as PageListConfig, setState);
  }, [account, hostId, configKey, waiting, ready]);
  const heading = pageListHeading(config);
  return (
    <section className="page-list-block" contentEditable={false} ref={ref} aria-label={heading}>
      <header>
        <strong>{heading}</strong>
        {editable && (
          <button type="button" aria-expanded={settingsOpen} onClick={() => setSettingsOpen(!settingsOpen)}>
            Settings
          </button>
        )}
      </header>
      {editable && settingsOpen && (
        <PageListSettings
          initial={config ?? DEFAULT_CONFIG}
          replaceAll={!config}
          onCancel={() => setSettingsOpen(false)}
          onSave={(changes) => {
            save(changes);
            setSettingsOpen(false);
          }}
        />
      )}
      {!config ? (
        <p className="page-list-note">This list's settings can't be read, so it shows no pages.</p>
      ) : waiting ? (
        <p className="page-list-note">No tags chosen yet.</p>
      ) : state.status === "loading" ? (
        <p className="page-list-note">Loading pages…</p>
      ) : state.status === "unavailable" ? (
        <p className="page-list-note">This list can't be shown right now.</p>
      ) : !state.items.length ? (
        <p className="page-list-note">No pages match.</p>
      ) : (
        <ul>
          {state.items.map((item) => (
            <li key={item.id}>
              <button type="button" onClick={() => context?.onSelectPage(item.id)}>
                <span aria-hidden="true">{item.icon ?? "□"}</span> {item.title || "Untitled"}
              </button>
              <small>
                {config.showSpace ? `${item.spaceName} · ` : ""}
                {updatedFormat.format(item.updatedAt)}
                {item.updatedByName ? ` · ${item.updatedByName}` : ""}
              </small>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
