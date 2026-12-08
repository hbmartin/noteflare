import type { TimelineSettings } from "./table-timeline";
import type { RelationSnapshot } from "./table-relations";
import type { ComputedValue } from "./formula";
import { CALCULATION_KINDS, type CalculationKind, type CalculationResult } from "./table-computed";
import type { ColumnType } from "./types";

/** Only deliberate table input and state errors may cross the authority boundary. */
export class TableRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
  }
}

export const TABLE_PROTOCOL_VERSION = 1;
/** Row, column, view and option ids that table storage and projection accept. */
export const TABLE_ID_PATTERN = /^[\w:-]{1,300}$/;

export function isTableIdList(value: unknown): boolean {
  if (typeof value !== "string") return false;
  try {
    const ids: unknown = JSON.parse(value);
    return Array.isArray(ids) && ids.every((id) => typeof id === "string" && TABLE_ID_PATTERN.test(id));
  } catch {
    return false;
  }
}

const TABLE_PROPERTY_CONFIG_VERSION = 1;
export function versionedPropertyConfig(input: unknown): Record<string, unknown> {
  if (input !== undefined && input !== null && (typeof input !== "object" || Array.isArray(input)))
    throw new TableRequestError("Invalid property configuration.", 422, "table_validation");
  const config = (input ?? {}) as Record<string, unknown>;
  if (config.version !== undefined && config.version !== TABLE_PROPERTY_CONFIG_VERSION)
    throw new TableRequestError("Unsupported property configuration version.", 422, "property_config_version");
  return { ...config, version: TABLE_PROPERTY_CONFIG_VERSION };
}
export function allowedCalculationKinds(property: Pick<CollaborativeColumn, "type" | "config">): CalculationKind[] {
  const type = property.type === "formula" ? property.config?.resultType : property.type;
  return CALCULATION_KINDS.filter((kind) => {
    if (["row_count", "nonempty_count", "empty_count"].includes(kind)) return true;
    if (kind === "unique_count")
      return [
        "number",
        "string",
        "boolean",
        "date",
        "text",
        "checkbox",
        "url",
        "select",
        "status",
        "created_by",
        "last_edited_by",
        "created_time",
        "last_edited_time",
      ].includes(String(type));
    if (["sum", "average", "min", "max"].includes(kind)) return type === "number";
    return ["date", "created_time", "last_edited_time"].includes(String(type));
  });
}
export { TABLE_COLUMN_TYPES } from "./table-column-types";
export type TableValue = string | number | boolean | string[] | null;
export type CollaborativeColumn = {
  id: string;
  name: string;
  type: ColumnType;
  position: number;
  revision: number;
  generation?: number;
  options: Array<{ id: string; label: string; position: number; color?: string }>;
  config?: Record<string, unknown> | undefined;
  conversion?: {
    id: string;
    type: ColumnType;
    failures: number;
    revision: number;
    generation: number;
    schemaRevision: number;
    converted: number;
    empty: number;
    total: number;
  };
};
export type CollaborativeRow = {
  id: string;
  revision?: number;
  position: number;
  cells: Record<string, TableValue>;
  cellRevisions: Record<string, number>;
  computedCells?: Record<string, ComputedValue>;
  detailPageId: string | null;
  detailCover?: { attachmentId: string; x: number; y: number } | null;
  createdAt: number;
  createdBy: string | null;
  editedAt: number;
  editedBy: string | null;
};
export type TableFilter =
  | { kind: "group"; operator: "and" | "or"; filters: TableFilter[] }
  | {
      kind: "condition";
      columnId: string;
      operator: "eq" | "neq" | "contains" | "empty" | "not_empty" | "in" | "gt" | "gte" | "lt" | "lte";
      value?: TableValue;
    };
export type TableView = {
  id: string;
  name: string;
  kind: "grid" | "board" | "calendar" | "gallery" | "timeline";
  revision: number;
  ownerId: string | null;
  columnId: string | null;
  filters: TableFilter | null;
  sorts: Array<{ columnId: string; direction: "asc" | "desc" }>;
  visibleColumnIds: string[];
  invalid?: boolean;
  calculations?: Record<string, CalculationKind>;
  gallery?: { preview: "pageCover" | "none"; cardSize: "small" | "medium" | "large" };
  /** Timeline views start bars at `columnId` and may end them at another date property. */
  timeline?: TimelineSettings;
};
export type TableCommand = {
  operationId: string;
  expectedRevision?: number;
  kind:
    | "define_relation"
    | "set_relation"
    | "delete_relation"
    | "create_column"
    | "update_column"
    | "delete_column"
    | "add_option"
    | "delete_option"
    | "attach_row_page"
    | "create_row"
    | "update_cells"
    | "delete_row"
    | "save_view"
    | "delete_view"
    | "move_row"
    | "reschedule_rows"
    | "prepare_type"
    | "commit_type"
    | "cancel_type"
    | "bulk";
  payload: Record<string, unknown>;
};
export type TableCommandResult = {
  /** Absent on legacy receipts; never infer their generation from current registry state. */
  generation?: number;
  revision: number;
  operationId: string;
  replayed: boolean;
  result: Record<string, unknown>;
  projectionPending: boolean;
};
export type TableQueryResult = {
  relations?: RelationSnapshot;
  protocolVersion: number;
  taskList?: boolean;
  canEdit?: boolean;
  pageId: string;
  generation: number;
  revision: number;
  projectedRevision: number;
  columns: CollaborativeColumn[];
  views: TableView[];
  view: TableView | null;
  rows: CollaborativeRow[];
  rowCount: number;
  groupCounts: Record<string, number>;
  nextCursor: string | null;
  timelineAnchor?: string;
  invalidView: boolean;
  calculations?: Record<string, CalculationResult>;
  people?: Array<{ id: string; name: string; active: boolean }>;
};
/** A current authorization/metadata proof, without evaluating the row query. */
export type TableQueryCoverage = Pick<
  TableQueryResult,
  | "protocolVersion"
  | "taskList"
  | "canEdit"
  | "pageId"
  | "generation"
  | "revision"
  | "projectedRevision"
  | "columns"
  | "views"
  | "view"
  | "invalidView"
  | "timelineAnchor"
  | "people"
>;
export type TableDraftRows = Pick<TableQueryResult, "pageId" | "generation" | "revision" | "columns" | "rows"> & {
  missingRowIds: string[];
};

export const metadataColumns = new Set<ColumnType>([
  "created_time",
  "created_by",
  "last_edited_time",
  "last_edited_by",
]);
export function normalizedColumnName(value: string) {
  return value.normalize("NFKC").trim().toLocaleLowerCase("en-US");
}
export function validateTableValue(column: CollaborativeColumn, input: unknown): TableValue {
  if (metadataColumns.has(column.type) || column.type === "formula")
    throw new TableRequestError("Computed properties are maintained by the server.", 422, "computed_property");
  if (input === null || input === "" || input === undefined) return null;
  if (column.type === "number") {
    if (typeof input !== "number" || !Number.isFinite(input))
      throw new TableRequestError("Enter a finite number.", 422, "table_validation");
    return input;
  }
  if (column.type === "checkbox") {
    if (typeof input !== "boolean") throw new TableRequestError("Enter a checkbox value.", 422, "table_validation");
    return input;
  }
  if (column.type === "person" || column.type === "multi_select") {
    if (!Array.isArray(input) || input.length > 100 || input.some((id) => typeof id !== "string" || id.length > 100))
      throw new TableRequestError("Enter at most 100 IDs.", 422, "table_validation");
    const ids = [...new Set(input as string[])].sort();
    if (column.type === "multi_select" && ids.some((id) => !column.options.some((option) => option.id === id)))
      throw new TableRequestError("An option no longer belongs to this property.", 422, "table_validation");
    return ids;
  }
  if (typeof input !== "string" || input.length > 10_000)
    throw new TableRequestError("Enter text of up to 10,000 characters.", 422, "table_validation");
  if ((column.type === "select" || column.type === "status") && !column.options.some((option) => option.id === input))
    throw new TableRequestError("The selected option does not belong to this property.", 422, "table_validation");
  if (column.type === "url") {
    let url: URL;
    try {
      url = new URL(input);
    } catch {
      throw new TableRequestError("Enter an absolute HTTP(S) URL.", 422, "table_validation");
    }
    if (!["http:", "https:"].includes(url.protocol))
      throw new TableRequestError("Enter an absolute HTTP(S) URL.", 422, "table_validation");
  }
  if (column.type === "date" && (!Number.isFinite(Date.parse(input)) || !/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(input)))
    throw new TableRequestError("Enter an ISO date or timestamp.", 422, "table_validation");
  return input;
}

/** Conservative equality defaults adapted from AFFiNE's MIT generate-default-values.ts,
 * source 0b69a6da21e8fd35beb85667bb8496d9b3852238. Group assignment is applied afterwards. */
export function tableFilterDefaults(
  filter: TableFilter | null,
  columns: readonly Pick<CollaborativeColumn, "id" | "type">[],
): Record<string, TableValue> {
  if (!filter || filter.kind !== "group" || filter.operator !== "and") return {};
  const counts = new Map<string, number>();
  for (const child of filter.filters)
    if (child.kind === "condition") counts.set(child.columnId, (counts.get(child.columnId) ?? 0) + 1);
  return Object.fromEntries(
    filter.filters.flatMap((child) =>
      child.kind === "condition" &&
      child.operator === "eq" &&
      child.value !== undefined &&
      columns.some(
        (column) => column.id === child.columnId && column.type !== "formula" && !metadataColumns.has(column.type),
      ) &&
      counts.get(child.columnId) === 1
        ? [[child.columnId, child.value]]
        : [],
    ),
  );
}
