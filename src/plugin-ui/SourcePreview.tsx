import { useCallback, useEffect, useRef, useState } from "react";
import {
  PLUGIN_TABLE_MAX_COLUMN_SELECTION,
  type PluginDiagram,
  type PluginSource,
  type PluginTable,
} from "../shared/plugin-contracts";
import { PluginToolError, type PluginApi } from "./api";
import type { SourceAttachment } from "./model-context";

type Snapshot = PluginTable | PluginDiagram;
type TableRequest = { filter: string; columnIds?: string[] };
type ColumnCatalog = Awaited<ReturnType<PluginApi["tableColumns"]>>;

function columnError(cause: unknown) {
  if (!(cause instanceof PluginToolError)) return null;
  if (cause.code === "invalid_column") return "The table columns changed. Choose columns again.";
  if (cause.code === "table_schema_too_large" || cause.code === "table_row_too_large")
    return "This preview is too large. Choose fewer columns or open the table in NoteFlare.";
  return null;
}
type Row = PluginTable["rows"][number];

function sameSnapshot(first: Snapshot, next: Snapshot) {
  return (
    first.id === next.id &&
    first.revision === next.revision &&
    first.contentEpoch === next.contentEpoch &&
    ("sequence" in first
      ? "sequence" in next && first.sequence === next.sequence
      : "filter" in next && first.filter === next.filter)
  );
}

function rowValues(columns: PluginTable["columns"], row: Row) {
  return columns.map((column) => {
    const value = row.cells[column.id];
    const label = (id: string) => column.options.find((option) => option.id === id)?.label ?? id;
    if (value === null || value === undefined) return "";
    if (typeof value === "boolean") return value ? "Yes" : "No";
    if (Array.isArray(value)) return value.map(label).join(", ");
    if (typeof value === "object") return `${value["__err"]} ${value.msg}`.trim();
    return column.options.length && typeof value === "string" ? label(value) : String(value);
  });
}

function diagramLabels(diagram: PluginDiagram) {
  const nodes = diagram.items.filter((item) => item.entity === "node");
  const edges = diagram.items.filter((item) => item.entity === "edge");
  const nodeLabels = new Map(nodes.map((node) => [node.id, node.label || node.type]));
  return {
    nodes,
    edges,
    relationship: (edge: (typeof edges)[number]) => {
      const connection = `${nodeLabels.get(edge.source) ?? edge.source} ${edge.arrow ? "→" : "—"} ${nodeLabels.get(edge.target) ?? edge.target}`;
      return edge.label ? `${connection} (${edge.label})` : connection;
    },
  };
}

function selectionAttachments(snapshot: Snapshot, selected: Set<string>): SourceAttachment[] {
  const identity = (id: string) =>
    JSON.stringify([
      snapshot.id,
      snapshot.contentEpoch,
      snapshot.revision,
      "sequence" in snapshot ? snapshot.sequence : null,
      id,
    ]);
  if ("rows" in snapshot) {
    return snapshot.rows
      .filter((row) => selected.has(row.id))
      .map((row) => ({
        id: identity(row.id),
        title: `${snapshot.title} · Row ${row.position}`,
        text: [
          snapshot.title,
          ...rowValues(snapshot.columns, row).map((value, i) => `${snapshot.columns[i]!.name}: ${value}`),
        ].join("\n"),
      }));
  }
  const { edges, relationship } = diagramLabels(snapshot);
  return edges
    .filter((edge) => selected.has(edge.id))
    .map((edge) => ({
      id: identity(edge.id),
      title: `${snapshot.title} · ${relationship(edge)}`.slice(0, 240),
      text: `${snapshot.title}\n${relationship(edge)}`,
    }));
}

export function SourcePreview({
  source,
  api,
  openLink,
}: {
  source: PluginSource;
  api: PluginApi;
  openLink: (url: string) => void;
}) {
  const [filter, setFilter] = useState("");
  const [request, setRequest] = useState<TableRequest>({ filter: "" });
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [selected, setSelected] = useState(new Set<string>());
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [choosingColumns, setChoosingColumns] = useState(false);
  const [catalog, setCatalog] = useState<ColumnCatalog | null>(null);
  const [columnSelection, setColumnSelection] = useState(new Set<string>());
  const [catalogError, setCatalogError] = useState("");
  const generation = useRef(0);
  const chooseColumnsButton = useRef<HTMLButtonElement>(null);
  const restoreColumnFocus = useRef(false);
  const nextGeneration = useCallback(() => ++generation.current, []);
  const canAttach = api.canAttach();
  const { id, kind } = source;

  const loadColumns = useCallback(
    async (previous?: ColumnCatalog) => {
      const token = nextGeneration();
      setBusy(true);
      setCatalogError("");
      if (!previous) setCatalog(null);
      try {
        const next = await api.tableColumns(id, previous?.nextCursor ?? undefined);
        if (token !== generation.current) return;
        if (
          next.id !== id ||
          (previous && (next.revision !== previous.revision || next.contentEpoch !== previous.contentEpoch))
        )
          throw new PluginToolError("The table changed. Reload its columns.", "source_changed", true);
        setCatalog(previous ? { ...next, columns: [...previous.columns, ...next.columns] } : next);
      } catch (cause) {
        if (token !== generation.current) return;
        setCatalog(null);
        if (cause instanceof PluginToolError && cause.code === "source_changed") setColumnSelection(new Set());
        setCatalogError(
          cause instanceof Error && cause.message.trim() ? cause.message : "The table columns could not be read.",
        );
      } finally {
        if (token === generation.current) setBusy(false);
      }
    },
    [api, id, nextGeneration],
  );

  const chooseColumns = useCallback(
    (columnIds?: string[]) => {
      setChoosingColumns(true);
      setColumnSelection(new Set(columnIds));
      void loadColumns();
    },
    [loadColumns],
  );

  useEffect(() => {
    if (!choosingColumns && restoreColumnFocus.current) {
      restoreColumnFocus.current = false;
      chooseColumnsButton.current?.focus();
    }
  }, [choosingColumns]);

  function cancelColumns() {
    nextGeneration();
    restoreColumnFocus.current = true;
    setChoosingColumns(false);
    setCatalogError("");
    setBusy(false);
  }

  useEffect(() => {
    const token = nextGeneration();
    async function read() {
      try {
        const first =
          kind === "table" ? await api.table(id, request.filter, undefined, request.columnIds) : await api.diagram(id);
        if (token !== generation.current) return;
        if (first.id !== id) throw new Error("NoteFlare did not return the requested source.");
        setSnapshot(first);
      } catch (cause) {
        if (token !== generation.current) return;
        const message = kind === "table" ? columnError(cause) : null;
        setError(message ?? (cause instanceof Error ? cause.message : "The source could not be read."));
        if (message)
          chooseColumns(
            cause instanceof PluginToolError && cause.code === "invalid_column" ? undefined : request.columnIds,
          );
      } finally {
        if (token === generation.current) setBusy(false);
      }
    }
    void read();
    return () => {
      nextGeneration();
    };
  }, [api, chooseColumns, id, kind, nextGeneration, request]);

  function restart(nextFilter: string, columnIds = request.columnIds) {
    nextGeneration();
    setBusy(true);
    setError("");
    setNotice("");
    setSnapshot(null);
    setSelected(new Set());
    setChoosingColumns(false);
    setRequest({ filter: nextFilter, ...(columnIds ? { columnIds } : {}) });
  }

  async function act(action: "more" | "attach") {
    if (busy || !snapshot || (action === "more" && !snapshot.nextCursor)) return;
    const token = nextGeneration();
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const cursor = action === "more" ? (snapshot.nextCursor ?? undefined) : undefined;
      const next =
        kind === "table"
          ? await api.table(id, request.filter, cursor, request.columnIds)
          : await api.diagram(id, cursor);
      if (token !== generation.current) return;
      if (!sameSnapshot(snapshot, next))
        throw new PluginToolError("The source changed. Refresh before continuing.", "source_changed", true);
      if (action === "attach") {
        const items = selectionAttachments(snapshot, selected);
        if (items.length) {
          const { retained, updated } = await api.attach(items);
          if (token === generation.current) {
            const attached =
              retained === items.length
                ? "Selection attached to the conversation."
                : retained
                  ? `Attached ${retained} of ${items.length} selected items.`
                  : "The selected items are no longer attached to the conversation.";
            const replaced = `Updated ${updated} existing ${updated === 1 ? "attachment" : "attachments"}.`;
            setNotice(
              updated === retained && updated === items.length
                ? replaced
                : updated
                  ? `${attached} ${replaced}`
                  : attached,
            );
          }
        }
      } else if ("rows" in snapshot && "rows" in next) {
        setSnapshot({ ...next, rows: [...snapshot.rows, ...next.rows] });
      } else if ("items" in snapshot && "items" in next) {
        setSnapshot({ ...next, items: [...snapshot.items, ...next.items] });
      }
    } catch (cause) {
      if (token !== generation.current) return;
      const message = kind === "table" ? columnError(cause) : null;
      if (message) {
        setSnapshot(null);
        setSelected(new Set());
        setError(message);
        chooseColumns(
          cause instanceof PluginToolError && cause.code === "invalid_column" ? undefined : request.columnIds,
        );
        return;
      }
      if (
        cause instanceof PluginToolError &&
        ["source_changed", "invalid_source_cursor", "page_not_found", "mcp_access_denied"].includes(cause.code)
      ) {
        setSnapshot(null);
        setSelected(new Set());
      }
      setError(cause instanceof Error ? cause.message : "The source could not be read.");
    } finally {
      if (token === generation.current) setBusy(false);
    }
  }

  function toggle(itemId: string, checked: boolean) {
    setSelected((previous) => {
      const next = new Set(previous);
      if (checked) next.add(itemId);
      else next.delete(itemId);
      return next;
    });
  }

  const canReloadColumns = !busy && !catalog;
  return (
    <section className="source-preview" aria-label={kind === "table" ? "Table preview" : "Diagram preview"}>
      <div className="document-heading">
        <h1>{snapshot?.title || source.title || "Untitled"}</h1>
        <button type="button" onClick={() => openLink(snapshot?.url ?? source.url)}>
          Open in NoteFlare ↗
        </button>
      </div>
      {kind === "table" && !choosingColumns && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            restart(filter.trim());
          }}
        >
          <label htmlFor="table-filter">Filter table</label>
          <div className="search">
            <input
              id="table-filter"
              type="search"
              value={filter}
              maxLength={200}
              onChange={(event) => setFilter(event.target.value)}
            />
            <button type="submit">Apply</button>
          </div>
        </form>
      )}
      {busy && <output>Loading source…</output>}
      {error && <p role="alert">{error}</p>}
      {notice && <output>{notice}</output>}
      {choosingColumns && (
        <>
          {catalogError && <p role="alert">{catalogError}</p>}
          {catalog ? (
            <form
              aria-label="Table preview columns"
              onSubmit={(event) => {
                event.preventDefault();
                const columnIds = [...columnSelection].sort();
                if (!columnIds.length || columnIds.length > PLUGIN_TABLE_MAX_COLUMN_SELECTION) {
                  setCatalogError(`Choose between 1 and ${PLUGIN_TABLE_MAX_COLUMN_SELECTION} columns.`);
                  return;
                }
                restart(request.filter, columnIds);
              }}
            >
              <fieldset disabled={busy}>
                <legend>Choose columns</legend>
                {catalog.columns.map(({ id: columnId, name }) => (
                  <label className="source-column-option" key={columnId}>
                    <input
                      type="checkbox"
                      name="column_ids"
                      value={columnId}
                      checked={columnSelection.has(columnId)}
                      onChange={(event) => {
                        const next = new Set(columnSelection);
                        if (event.target.checked) next.add(columnId);
                        else next.delete(columnId);
                        setColumnSelection(next);
                        setCatalogError("");
                      }}
                    />
                    {name}
                  </label>
                ))}
              </fieldset>
              <div className="source-actions">
                <button type="submit" disabled={busy}>
                  Apply columns
                </button>
                {catalog.nextCursor && (
                  <button type="button" disabled={busy} onClick={() => void loadColumns(catalog)}>
                    More columns
                  </button>
                )}
              </div>
            </form>
          ) : null}
          {(snapshot || canReloadColumns) && (
            <div className="source-actions">
              {canReloadColumns && (
                <>
                  <button type="button" onClick={() => void loadColumns()}>
                    Reload columns
                  </button>
                  <button type="button" onClick={() => restart(request.filter)}>
                    Refresh source
                  </button>
                </>
              )}
              {snapshot && (
                <button type="button" onClick={cancelColumns}>
                  Cancel
                </button>
              )}
            </div>
          )}
        </>
      )}
      {!choosingColumns && snapshot && "rows" in snapshot && (
        <>
          <p>
            {snapshot.rows.length} of {snapshot.totalRows} rows
          </p>
          <section
            className="source-table-scroll"
            aria-label={`${source.title || "Source"} table`}
            // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- The scroll region needs a keyboard focus target.
            tabIndex={0}
          >
            <table className="source-table">
              <thead>
                <tr>
                  {canAttach && <th scope="col">Select</th>}
                  {snapshot.columns.map((column) => (
                    <th key={column.id} scope="col">
                      {column.name}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {snapshot.rows.map((row, index) => (
                  <tr key={row.id}>
                    {canAttach && (
                      <td>
                        <input
                          type="checkbox"
                          aria-label={`Select row ${index + 1}`}
                          checked={selected.has(row.id)}
                          onChange={(event) => toggle(row.id, event.target.checked)}
                        />
                      </td>
                    )}
                    {rowValues(snapshot.columns, row).map((value, i) => (
                      <td key={snapshot.columns[i]!.id}>{value}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        </>
      )}
      {snapshot && "items" in snapshot && (
        <DiagramRelationships diagram={snapshot} {...{ canAttach, selected, toggle }} />
      )}
      {!choosingColumns && (
        <div className="source-actions">
          {kind === "table" && request.columnIds && (
            <button
              type="button"
              ref={chooseColumnsButton}
              disabled={busy}
              onClick={() => chooseColumns(request.columnIds)}
            >
              Choose columns
            </button>
          )}
          {snapshot?.nextCursor && (
            <button type="button" disabled={busy} onClick={() => void act("more")}>
              Load more
            </button>
          )}
          {snapshot && canAttach && (
            <button type="button" disabled={busy || !selected.size} onClick={() => void act("attach")}>
              Attach selected
            </button>
          )}
          <button type="button" disabled={busy} onClick={() => restart(request.filter)}>
            Refresh source
          </button>
        </div>
      )}
    </section>
  );
}

function DiagramRelationships({
  diagram,
  canAttach,
  selected,
  toggle,
}: {
  diagram: PluginDiagram;
  canAttach: boolean;
  selected: Set<string>;
  toggle: (id: string, checked: boolean) => void;
}) {
  const { nodes, edges, relationship } = diagramLabels(diagram);
  return (
    <>
      <h2>Nodes</h2>
      <p>
        {nodes.length} of {diagram.totalNodes} nodes
      </p>
      <ul className="diagram-source-nodes">
        {nodes.map((node) => (
          <li key={node.id}>
            <strong>{node.label || node.type}</strong>
            {node.notes && <p>{node.notes}</p>}
          </li>
        ))}
      </ul>
      <h2>Relationships</h2>
      <p>
        {edges.length} of {diagram.totalEdges} relationships
      </p>
      <ul className="diagram-source-edges">
        {edges.map((edge) => (
          <li key={edge.id}>
            {canAttach ? (
              <label>
                <input
                  type="checkbox"
                  checked={selected.has(edge.id)}
                  onChange={(event) => toggle(edge.id, event.target.checked)}
                />{" "}
                {relationship(edge)}
              </label>
            ) : (
              relationship(edge)
            )}
          </li>
        ))}
      </ul>
    </>
  );
}
