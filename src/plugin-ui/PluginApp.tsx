import { useCallback, useEffect, useRef, useState } from "react";
import type { PluginDocument, PluginPages, PluginSearch, PluginSource, PluginSpaces } from "../shared/plugin-contracts";
import { PAGE_TITLE_MAX } from "../shared/validation";
import { PluginToolError, requestFits, type CreateInput, type PluginApi, type SaveInput } from "./api";
import { MarkdownPreview } from "./MarkdownPreview";
import { SourcePreview } from "./SourcePreview";
import type { ContextStatus } from "./model-context";

type Destination = { id: string; title: string };
type SaveResult = { page: PluginDocument | null; saveNotice?: string };
type SavedView = SaveResult & { source: PluginSource | null };
type SaveMode = "standalone" | "navigation";
type Navigation = {
  token: number;
  cancelsEdit: boolean;
  run: (view: SavedView, discardSelection?: boolean) => Promise<void>;
};
export type PluginTarget = { id: string; kind: "document" | "resolve" } | PluginSource;
type PendingMutation = {
  session: number;
  markdown: string;
  expectedEpoch: number;
  spaceId: string;
  parentId?: string;
  acknowledgement?: Awaited<ReturnType<PluginApi["create"]>>;
} & ({ kind: "create"; input: CreateInput } | { kind: "update"; input: SaveInput });

function discardBlocked(mode: SaveMode | null | undefined, staysOnPage: boolean) {
  return mode === "navigation" || (mode === "standalone" && staysOnPage);
}

export function PluginApp({
  api,
  initialPageId,
  target,
  navigationRequest = 0,
}: {
  api: PluginApi;
  initialPageId?: string;
  target?: PluginTarget;
  navigationRequest?: number;
}) {
  const [spaces, setSpaces] = useState<PluginSpaces | null>(null);
  const [spaceId, setSpaceId] = useState("");
  const [parents, setParents] = useState<Destination[]>([]);
  const [listing, setListing] = useState<PluginPages | null>(null);
  const [search, setSearch] = useState<PluginSearch | null>(null);
  const [query, setQuery] = useState("");
  const [page, setPage] = useState<PluginDocument | null>(null);
  const [source, setSource] = useState<PluginSource | null>(null);
  const [draft, setDraft] = useState("");
  const [title, setTitle] = useState("");
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(true);
  const [saveMode, setSaveMode] = useState<SaveMode | null>(null);
  const [recovery, setRecovery] = useState<"uncertain" | "acknowledged" | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [contextNotice, setContextNotice] = useState("");
  const [conflict, setConflict] = useState(false);
  const [latest, setLatest] = useState<PluginDocument | null>(null);
  const [navigation, setNavigation] = useState<Navigation | null>(null);
  const preview = useRef<HTMLElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const pending = useRef<PendingMutation | null>(null);
  const inFlight = useRef<{ mode: SaveMode } | null>(null);
  const draftSession = useRef(0);
  const contextRequest = useRef<symbol | null>(null);
  const draftValue = useRef("");
  const initialHandled = useRef<string | undefined>(undefined);
  const initializing = useRef(true);
  const loadedApi = useRef<PluginApi | null>(null);
  const mounted = useRef(false);
  const navigationToken = useRef(0);
  const dirty = creating ? !!draft || !!title : editing && draft !== page?.markdown;
  const saving = saveMode !== null;

  const writable = spaces?.spaces.find((space) => space.id === spaceId)?.canEdit === true;
  const parentId = parents.at(-1)?.id;

  function report(cause: unknown, hasDraft = editing) {
    setError(cause instanceof Error ? cause.message : "NoteFlare is temporarily unavailable.");
    if (
      cause instanceof PluginToolError &&
      hasDraft &&
      (cause.code === "page_changed" ||
        (!creating && ["operation_receipt_unverifiable", "operation_id_reused"].includes(cause.code)))
    )
      setConflict(true);
  }
  const current = useCallback((token: number) => mounted.current && token === navigationToken.current, []);
  const currentSession = useCallback((session: number) => mounted.current && session === draftSession.current, []);
  const nextToken = useCallback(() => ++navigationToken.current, []);
  const nextSession = useCallback(() => ++draftSession.current, []);
  function changeDraft(value: string) {
    draftValue.current = value;
    setDraft(value);
  }
  const abandonDraft = useCallback(() => {
    nextSession();
    pending.current = null;
    inFlight.current = null;
    setSaveMode(null);
    setRecovery(null);
  }, [nextSession]);
  const share = useCallback(
    async (
      next: Pick<PluginDocument, "id" | "title" | "url"> | null,
      selection = "",
      token = navigationToken.current,
      session = draftSession.current,
    ) => {
      if (!current(token) || !currentSession(session)) return;
      const request = Symbol();
      contextRequest.current = request;
      const reportContext = (status: ContextStatus) => {
        if (contextRequest.current !== request || !currentSession(session)) return;
        setContextNotice(
          status === "over-budget"
            ? "Remove attachments in the composer to share the current page and selection."
            : status === "failed"
              ? "Chat context could not be updated. You can still use the document tools."
              : "",
        );
      };
      try {
        await api.context(next, selection, reportContext);
      } catch {
        reportContext("failed");
      }
    },
    [api, current, currentSession],
  );
  async function task(
    action: (token: number) => Promise<void>,
    token = navigationToken.current,
    onError: (cause: unknown) => void = report,
    saveNotice = "",
  ) {
    if (!current(token)) return;
    setBusy(true);
    setError("");
    setNotice(saveNotice);
    try {
      await action(token);
    } catch (cause) {
      if (current(token)) onError(cause);
    } finally {
      if (current(token)) setBusy(false);
    }
  }
  function navigate(load?: "new-document" | ((token: number) => Promise<void>)) {
    if (!load && discardBlocked(inFlight.current?.mode, page !== null)) return;
    const token = nextToken();
    const leave = async (view: SavedView, discardSelection = false) => {
      const creatingNew = load === "new-document";
      abandonDraft();
      changeDraft(creatingNew ? "" : (view.page?.markdown ?? ""));
      setCreating(creatingNew);
      setEditing(creatingNew);
      setTitle("");
      setConflict(false);
      setLatest(null);
      contextRequest.current = null;
      setContextNotice("");
      const shareRetained = () => void share(view.page ?? view.source, "", token);
      if (typeof load === "function") {
        // An attachment change can retry the old selection while the destination loads.
        if (discardSelection) shareRetained();
        await task(
          load,
          token,
          (cause) => {
            report(cause, false);
            if (!discardSelection) shareRetained();
          },
          view.saveNotice,
        );
        return;
      }
      setError("");
      setNotice(view.saveNotice ?? "");
      if (creatingNew) {
        setPage(null);
        setSource(null);
        void share(null, "", token);
        return;
      }
      shareRetained();
    };
    if (dirty || pending.current) {
      setBusy(false);
      setNavigation({ token, cancelsEdit: !load, run: leave });
    } else {
      setNavigation(null);
      void leave({ page, source });
    }
  }
  function keepEditing() {
    nextToken();
    setBusy(false);
    setNavigation(null);
  }
  async function openTarget(destination: PluginTarget, token: number) {
    let next = destination;
    if (destination.kind === "resolve") {
      const resolved = await api.resolve(destination.id);
      if (!current(token)) return;
      if (resolved.linkedPage?.id === destination.id) next = resolved.linkedPage;
      else if (resolved.initialPageId === destination.id) next = { id: destination.id, kind: "document" };
      else throw new Error("The linked page could not be opened.");
    }
    if ("url" in next) {
      if (!next.spaceId && destination.kind !== "resolve") {
        const resolved = await api.resolve(next.id);
        if (!current(token)) return;
        if (resolved.linkedPage?.id !== next.id || resolved.linkedPage.kind !== next.kind)
          throw new Error("The linked page could not be opened.");
        next = resolved.linkedPage;
      }
      if (!listing || spaceId !== next.spaceId) {
        const sourcePages = next.spaceId ? await api.pages(next.spaceId) : null;
        if (!current(token)) return;
        setSpaceId(next.spaceId ?? "");
        setParents([]);
        setListing(sourcePages);
      }
      setSource(next);
      setPage(null);
      changeDraft("");
      void share(next, "", token);
      return;
    }
    const document = await api.document(next.id);
    if (!current(token)) return;
    if (!listing || spaceId !== document.spaceId) {
      const nextPages = await api.pages(document.spaceId);
      if (!current(token)) return;
      setSpaceId(document.spaceId);
      setParents([]);
      setListing(nextPages);
    }
    setSource(null);
    setPage(document);
    changeDraft(document.markdown);
    void share(document, "", token);
  }
  const openPage = (id: string, token: number) => openTarget({ id, kind: "document" }, token);
  async function browse(nextSpace: string, nextParents: Destination[], token: number) {
    const next = nextSpace ? await api.pages(nextSpace, nextParents.at(-1)?.id) : null;
    if (!current(token)) return;
    setSpaceId(nextSpace);
    setParents(nextParents);
    setListing(next);
    setSearch(null);
    setPage(null);
    setSource(null);
    changeDraft("");
    void share(null, "", token);
  }

  useEffect(() => {
    mounted.current = true;
    initializing.current = true;
    loadedApi.current = null;
    initialHandled.current = undefined;
    const token = nextToken();
    abandonDraft();
    setPage(null);
    setSource(null);
    changeDraft("");
    setTitle("");
    setCreating(false);
    setEditing(false);
    setConflict(false);
    setLatest(null);
    setNavigation(null);
    setError("");
    setNotice("");
    contextRequest.current = null;
    setContextNotice("");
    setSpaces(null);
    setSpaceId("");
    setParents([]);
    setListing(null);
    setSearch(null);
    setQuery("");
    setBusy(true);
    async function initialize() {
      try {
        const nextSpaces = await api.spaces();
        if (!current(token)) return;
        loadedApi.current = api;
        setSpaces(nextSpaces);
      } catch (cause) {
        if (current(token)) {
          setError(cause instanceof Error ? cause.message : "NoteFlare could not be loaded.");
          setBusy(false);
        }
      }
    }
    void initialize();
    return () => {
      mounted.current = false;
      nextToken();
      nextSession();
      pending.current = null;
      inFlight.current = null;
    };
    // Load spaces once; the navigation effect uses the latest host page after bootstrap.
  }, [api, current, nextToken, nextSession, abandonDraft]);

  useEffect(() => {
    if (!spaces || loadedApi.current !== api) return;
    const intent = target ?? initialPageId;
    const intentKey = intent
      ? JSON.stringify([
          navigationRequest,
          typeof intent === "string" ? "document" : intent.kind,
          typeof intent === "string" ? intent : intent.id,
        ])
      : undefined;
    const open = (token: number) => {
      if (typeof intent === "string") return openPage(intent, token);
      if (intent) return openTarget(intent, token);
      return browse(spaces.spaces[0]?.id ?? "", [], token);
    };
    if (initializing.current) {
      initializing.current = false;
      initialHandled.current = intentKey;
      navigate(open);
      return;
    }
    if (!intentKey || initialHandled.current === intentKey) return;
    initialHandled.current = intentKey;
    navigate(open);
    // Host intent and the draft guard trigger navigation; helpers use this render's state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, initialPageId, target, navigationRequest, spaces, dirty]);

  useEffect(() => {
    if (!navigation || !dialog.current) return;
    if (typeof dialog.current.showModal === "function") dialog.current.showModal();
    else dialog.current.setAttribute("open", "");
  }, [navigation]);

  useEffect(() => {
    function selected(event: MouseEvent | KeyboardEvent) {
      if (event instanceof KeyboardEvent && !event.shiftKey) return;
      const selection = window.getSelection();
      if (
        !page ||
        !selection?.anchorNode ||
        !selection.focusNode ||
        !preview.current?.contains(selection.anchorNode) ||
        !preview.current.contains(selection.focusNode)
      )
        return;
      void share(page, selection.toString());
    }
    document.addEventListener("mouseup", selected);
    document.addEventListener("keyup", selected);
    return () => {
      document.removeEventListener("mouseup", selected);
      document.removeEventListener("keyup", selected);
    };
  }, [share, page]);

  const openLink = (url: string) => {
    const token = navigationToken.current;
    void api.link(url).catch((cause) => {
      if (current(token)) report(cause);
    });
  };
  function saveInput(operation_id: string, markdown = draft): SaveInput | null {
    return page
      ? {
          page_id: page.id,
          expected_revision: page.revision,
          expected_content_epoch: page.contentEpoch,
          operation_id,
          command: { type: "replace_content", replace_content: { new_str: markdown } },
        }
      : null;
  }
  const previewInput = creating
    ? {
        space_id: spaceId,
        parent_id: parentId,
        title,
        markdown: draft,
        operation_id: "00000000-0000-0000-0000-000000000000",
      }
    : saveInput("00000000-0000-0000-0000-000000000000");
  const fits = !previewInput || requestFits(creating ? "create_page" : "update_page", previewInput);

  async function save(token = navigationToken.current, mode: SaveMode = "standalone"): Promise<SaveResult | null> {
    if (!current(token) || inFlight.current || conflict || (!pending.current && !fits)) return null;
    if (!pending.current && !dirty) return { page };
    const session = pending.current?.session ?? draftSession.current;
    let mutation = pending.current;
    if (!mutation) {
      const operationId = crypto.randomUUID();
      const destination = { session, markdown: draftValue.current, spaceId, ...(parentId ? { parentId } : {}) };
      if (creating) {
        if (!title.trim() || !writable) return null;
        mutation = {
          ...destination,
          kind: "create",
          // create_page inserts a fresh page with the schema's initial content_epoch of 1.
          expectedEpoch: 1,
          input: {
            space_id: spaceId,
            ...(parentId ? { parent_id: parentId } : {}),
            title: title.trim(),
            markdown: draftValue.current,
            operation_id: operationId,
          },
        };
      } else {
        const input = saveInput(operationId, draftValue.current);
        if (!input || !page?.canEdit || page.truncated) return null;
        mutation = { ...destination, kind: "update", expectedEpoch: input.expected_content_epoch, input };
      }
      pending.current = mutation;
      setRecovery("uncertain");
    }
    const activeSave = { mode };
    inFlight.current = activeSave;
    setSaveMode(mode);
    setError("");
    setNotice("");
    try {
      if (!mutation.acknowledgement) {
        mutation.acknowledgement =
          mutation.kind === "create" ? await api.create(mutation.input) : await api.save(mutation.input);
        if (!currentSession(session)) return null;
        setRecovery("acknowledged");
      }
      const refreshed = await api.document(mutation.acknowledgement.id);
      if (!currentSession(session)) return null;
      const confirmed =
        refreshed.revision === mutation.acknowledgement.revision && refreshed.contentEpoch === mutation.expectedEpoch;
      const newerDraft = draftValue.current !== mutation.markdown;
      setPage(refreshed);
      setCreating(false);
      pending.current = null;
      setRecovery(null);
      if (!confirmed) {
        setEditing(true);
        setConflict(true);
        setLatest(refreshed);
        setNotice("The save completed, but the document changed again. Reconcile your preserved draft before saving.");
        return null;
      }
      if (!newerDraft) changeDraft(refreshed.markdown);
      setEditing(newerDraft);
      setConflict(false);
      setLatest(null);
      let saveNotice = newerDraft
        ? "Previous save confirmed. Your newer changes are still unsaved."
        : "Document saved.";
      setNotice(saveNotice);
      void share(refreshed, "", navigationToken.current, session);
      if (mutation.spaceId) {
        try {
          const next = await api.pages(mutation.spaceId, mutation.parentId);
          if (currentSession(session)) setListing(next);
        } catch {
          if (currentSession(session)) {
            saveNotice += " Refresh navigation to see the updated list.";
            setNotice(saveNotice);
          }
        }
      }
      return currentSession(session) && draftValue.current === refreshed.markdown
        ? { page: refreshed, saveNotice }
        : null;
    } catch (cause) {
      if (currentSession(session)) {
        // Access and page_create_unknown errors can follow a committed write, even when not retryable.
        if (
          !mutation.acknowledgement &&
          cause instanceof PluginToolError &&
          (["page_changed", "invalid_markdown", "request_too_large", "too_many_blocks", "document_limit"].includes(
            cause.code,
          ) ||
            (mutation.kind === "create" && cause.code === "page_creation_expired"))
        ) {
          pending.current = null;
          setRecovery(null);
        }
        report(cause);
      }
      return null;
    } finally {
      if (inFlight.current === activeSave) {
        inFlight.current = null;
        setSaveMode(null);
      }
    }
  }
  async function runNavigation(discard: boolean) {
    const next = navigation;
    if (!next || !current(next.token)) return;
    if (discard && discardBlocked(inFlight.current?.mode, next.cancelsEdit && page !== null)) return;
    const saved = discard ? { page } : await save(next.token, "navigation");
    if (!saved || !current(next.token)) return;
    setNavigation(null);
    await next.run({ ...saved, source }, discard && editing && !!page);
  }
  async function find(more = false) {
    await task(async (token) => {
      const result = await api.search(query.trim(), more ? (search?.nextCursor ?? undefined) : undefined);
      if (current(token)) setSearch(more && search ? { ...result, pages: [...search.pages, ...result.pages] } : result);
    });
  }
  const shareSelection = (selection: string) => {
    if (page) void share(page, selection);
  };

  return (
    <div className="plugin-shell">
      <header>
        <div className="brand">
          <span aria-hidden="true">✦</span>
          <strong>NoteFlare</strong>
          <span>{spaces?.workspace.name ?? "Your wiki"}</span>
        </div>
        <button type="button" disabled={busy || !writable} onClick={() => navigate("new-document")}>
          New document
        </button>
      </header>
      {error ? (
        <div role="alert" className="message error">
          {error}
        </div>
      ) : null}
      {notice ? <output className="message">{notice}</output> : null}
      {contextNotice ? <output className="message">{contextNotice}</output> : null}
      {busy || saving ? <output className="loading">Loading NoteFlare…</output> : null}
      <div className="workspace">
        <aside aria-label="Wiki navigation">
          <label htmlFor="space">Space</label>
          <select
            id="space"
            value={spaceId}
            disabled={busy || creating}
            onChange={(event) => {
              const destination = event.target.value;
              navigate((token) => browse(destination, [], token));
            }}
          >
            {!spaceId && (
              <option value="" disabled>
                Select a space
              </option>
            )}
            {spaces?.spaces.map((space) => (
              <option key={space.id} value={space.id}>
                {space.name}
                {space.canEdit ? "" : " (read only)"}
              </option>
            ))}
          </select>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (query.trim()) void find();
            }}
          >
            <label htmlFor="search">Search wiki</label>
            <div className="search">
              <input
                id="search"
                type="search"
                maxLength={200}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
              <button type="submit" disabled={busy || !query.trim()}>
                Search
              </button>
            </div>
          </form>
          {search ? (
            <button type="button" disabled={busy} onClick={() => setSearch(null)}>
              Back to pages
            </button>
          ) : (
            <nav aria-label="Page location">
              <button type="button" disabled={busy} onClick={() => navigate((token) => browse(spaceId, [], token))}>
                Space roots
              </button>
              {parents.map((parent, index) => (
                <button
                  key={parent.id}
                  type="button"
                  disabled={busy}
                  onClick={() => navigate((token) => browse(spaceId, parents.slice(0, index + 1), token))}
                >
                  {parent.title}
                </button>
              ))}
            </nav>
          )}
          <ul className="page-list">
            {(search?.pages ?? listing?.pages ?? []).map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  disabled={busy}
                  aria-current={(page?.id ?? source?.id) === item.id ? "page" : undefined}
                  onClick={() => {
                    if (item.kind === "document") navigate((token) => openPage(item.id, token));
                    else {
                      const next = { ...item, kind: item.kind };
                      navigate((token) => openTarget(next, token));
                    }
                  }}
                >
                  {item.title || "Untitled"}
                  {item.kind !== "document" && <small>{item.kind === "table" ? "Table" : "Diagram"}</small>}
                </button>
                {!search ? (
                  <button
                    type="button"
                    disabled={busy}
                    className="children"
                    aria-label={`Browse children of ${item.title}`}
                    onClick={() =>
                      navigate((token) => browse(spaceId, [...parents, { id: item.id, title: item.title }], token))
                    }
                  >
                    ›
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
          {search?.nextCursor ? (
            <button type="button" disabled={busy} onClick={() => void find(true)}>
              More search results
            </button>
          ) : null}
          {!search && listing?.nextCursor ? (
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void task(async (token) => {
                  const more = await api.pages(spaceId, parentId, listing.nextCursor ?? undefined);
                  if (current(token)) setListing({ ...more, pages: [...listing.pages, ...more.pages] });
                })
              }
            >
              More pages
            </button>
          ) : null}
          {spaces && spaces.spaces.length === 0 ? <p>You have no accessible spaces.</p> : null}
        </aside>
        <main>
          {page || creating ? (
            <>
              <div className="document-heading">
                <h1>{creating ? "New document" : page?.title}</h1>
                {page ? (
                  <button type="button" onClick={() => openLink(page.url)}>
                    Open in NoteFlare ↗
                  </button>
                ) : null}
              </div>
              {page?.truncated ? (
                <p className="message">This preview is incomplete. Open the document in NoteFlare to edit it.</p>
              ) : null}
              {page?.unknownBlockIds.length ? (
                <p className="message">
                  Some blocks appear as placeholders. NoteFlare protects those blocks when saving.
                </p>
              ) : null}
              {!fits ? (
                <p className="message">This document is too large to save here. Open it in NoteFlare to edit it.</p>
              ) : null}
              {creating ? (
                <div className="new-document">
                  <label htmlFor="title">Title</label>
                  <input
                    id="title"
                    maxLength={PAGE_TITLE_MAX}
                    value={title}
                    disabled={busy || recovery !== null}
                    onChange={(event) => setTitle(event.target.value)}
                  />
                  <p>
                    Saving in {spaces?.spaces.find((space) => space.id === spaceId)?.name}
                    {parents.length ? ` / ${parents.at(-1)?.title}` : ""}.
                  </p>
                </div>
              ) : null}
              {editing ? (
                <>
                  <label htmlFor="draft">Markdown draft</label>
                  <textarea
                    id="draft"
                    value={draft}
                    disabled={busy}
                    spellCheck
                    onChange={(event) => changeDraft(event.target.value)}
                    onSelect={(event) =>
                      shareSelection(draft.slice(event.currentTarget.selectionStart, event.currentTarget.selectionEnd))
                    }
                  />
                  <div className="actions">
                    <button
                      type="button"
                      className="primary"
                      disabled={
                        busy ||
                        saving ||
                        conflict ||
                        (!recovery &&
                          (!fits ||
                            (creating ? !title.trim() || !writable : !page?.canEdit || page.truncated || !dirty)))
                      }
                      onClick={() => void save()}
                    >
                      {recovery === "acknowledged"
                        ? "Refresh saved document"
                        : recovery === "uncertain"
                          ? "Retry previous save"
                          : "Save"}
                    </button>
                    <button
                      type="button"
                      disabled={busy || discardBlocked(saveMode, page !== null)}
                      onClick={() => navigate()}
                    >
                      Cancel
                    </button>
                  </div>
                  {conflict ? (
                    <div className="conflict">
                      <p>
                        The document changed. Your draft is preserved. Compare the current version and reconcile your
                        edits before saving.
                      </p>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          void task(async (token) => {
                            if (page) {
                              const next = await api.document(page.id);
                              if (current(token)) setLatest(next);
                            }
                          })
                        }
                      >
                        Review current version
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          if (page) navigate((token) => openPage(page.id, token));
                        }}
                      >
                        Reload document
                      </button>
                      {latest ? (
                        <>
                          <details open>
                            <summary>Current document</summary>
                            <MarkdownPreview markdown={latest.markdown} openLink={openLink} />
                          </details>
                          <button
                            type="button"
                            disabled={busy || !latest.canEdit || latest.truncated}
                            onClick={() => {
                              setPage(latest);
                              setLatest(null);
                              setConflict(false);
                              setError("");
                              pending.current = null;
                              setRecovery(null);
                            }}
                          >
                            I’ve reconciled my draft
                          </button>
                        </>
                      ) : null}
                    </div>
                  ) : null}
                  <h2>Draft preview</h2>
                </>
              ) : (
                <div className="actions">
                  <button
                    type="button"
                    disabled={busy || saving || !page?.canEdit || page.truncated || !fits}
                    onClick={() => {
                      changeDraft(page?.markdown ?? "");
                      setEditing(true);
                    }}
                  >
                    Edit Markdown
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      if (page) navigate((token) => openPage(page.id, token));
                    }}
                  >
                    Refresh
                  </button>
                </div>
              )}
              <section ref={preview} aria-label="Document preview">
                <MarkdownPreview markdown={editing ? draft : (page?.markdown ?? "")} openLink={openLink} />
              </section>
            </>
          ) : source ? (
            <SourcePreview key={source.id} source={source} api={api} openLink={openLink} />
          ) : (
            <div className="empty">
              <h1>Your wiki, beside your chat</h1>
              <p>Choose a document, table, or diagram, or search your workspace.</p>
            </div>
          )}
        </main>
      </div>
      {navigation ? (
        <div className="dialog-backdrop">
          <dialog ref={dialog} aria-labelledby="draft-dialog-title" className="dialog" onCancel={keepEditing}>
            <h2 id="draft-dialog-title">Keep your draft?</h2>
            <p>You have unsaved changes.</p>
            {recovery ? <p>Discarding this draft cannot undo a save that has already been submitted.</p> : null}
            <div className="actions">
              <button
                type="button"
                disabled={busy || saving || conflict || (!recovery && (!fits || (creating && !title.trim())))}
                onClick={() => void runNavigation(false)}
              >
                Save and continue
              </button>
              <button
                type="button"
                disabled={busy || discardBlocked(saveMode, navigation.cancelsEdit && page !== null)}
                onClick={() => void runNavigation(true)}
              >
                Discard and continue
              </button>
              <button type="button" disabled={busy} onClick={keepEditing}>
                Keep editing
              </button>
            </div>
          </dialog>
        </div>
      ) : null}
    </div>
  );
}
