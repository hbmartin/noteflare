import {
  relationDefinition,
  relationRowIds,
  type RelationDefinition,
  type RelationCell,
  type RelationSnapshot,
} from "../shared/table-relations";
import { TABLE_ID_PATTERN, TableRequestError, type TableCommand } from "../shared/table-protocol";
import type { ProjectionStatement } from "./table-authority";
const SOURCE_PROJECTION = `INSERT INTO table_relation_sources(source_page_id,relation_id,target_page_id,value_json,revision,deleted) VALUES(?,?,?,?,?,0)
        ON CONFLICT(source_page_id,relation_id) DO UPDATE SET target_page_id=excluded.target_page_id,value_json=excluded.value_json,revision=excluded.revision,deleted=0 WHERE excluded.revision>=revision`;
const CELL_PROJECTION = `INSERT INTO table_relation_cells(source_page_id,relation_id,row_id,row_ids_json,revision) VALUES(?,?,?,?,?)
      ON CONFLICT(source_page_id,relation_id,row_id) DO UPDATE SET row_ids_json=excluded.row_ids_json,revision=excluded.revision WHERE excluded.revision>=revision`;
const REMOVE_ROW_PROJECTION =
  "DELETE FROM table_relation_cells WHERE source_page_id=? AND row_id IN (SELECT value FROM json_each(?)) AND revision<=?";
const fail = (message: string): never => {
  throw new TableRequestError(message, 409, "relation_conflict");
};
/** Forward values live in the source authority. D1 holds replaceable reverse lookup inputs. */
export class CanonicalRelations {
  constructor(private readonly sql: SqlStorage) {
    sql.exec(`CREATE TABLE IF NOT EXISTS relation_definitions(id TEXT PRIMARY KEY,value TEXT NOT NULL,deleted INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS relation_cells(relation_id TEXT NOT NULL,row_id TEXT NOT NULL,value TEXT NOT NULL,revision INTEGER NOT NULL,PRIMARY KEY(relation_id,row_id));
      CREATE TABLE IF NOT EXISTS relation_stats(id INTEGER PRIMARY KEY,reference_count INTEGER NOT NULL);
      INSERT OR IGNORE INTO relation_stats SELECT 1,COALESCE(sum(json_array_length(value)),0) FROM relation_cells;`);
  }
  definitions() {
    return this.sql
      .exec<{ value: string }>("SELECT value FROM relation_definitions WHERE deleted=0 ORDER BY id")
      .toArray()
      .map((row) => JSON.parse(row.value) as RelationDefinition);
  }
  definition(id: string) {
    const value = this.definitions().find((def) => def.id === id);
    if (!value) return fail("The relation no longer exists.");
    return value;
  }
  snapshot(rowIds?: string[]): RelationSnapshot {
    const cells = this.sql
      .exec<{ relation_id: string; row_id: string; value: string; revision: number }>(
        `SELECT * FROM relation_cells ${rowIds ? "WHERE row_id IN (SELECT value FROM json_each(?))" : ""} ORDER BY relation_id,row_id`,
        ...(rowIds ? [JSON.stringify(rowIds)] : []),
      )
      .toArray();
    return {
      definitions: this.definitions(),
      cells: cells.map((row) => ({
        relationId: row.relation_id,
        rowId: row.row_id,
        rowIds: JSON.parse(row.value) as string[],
        revision: row.revision,
      })),
    };
  }
  cell(relationId: string, rowId: string): RelationCell | undefined {
    const stored = this.sql
      .exec<{ value: string; revision: number }>(
        "SELECT value,revision FROM relation_cells WHERE relation_id=? AND row_id=?",
        relationId,
        rowId,
      )
      .toArray()[0];
    return stored && { relationId, rowId, rowIds: JSON.parse(stored.value) as string[], revision: stored.revision };
  }
  apply(
    command: TableCommand,
    revision: number,
    pageId: string,
    projection: ProjectionStatement[],
  ): Record<string, unknown> {
    const p = command.payload;
    if (command.kind === "define_relation") {
      const definition = relationDefinition(p.definition, revision);
      const previous = this.sql
        .exec<{ value: string; deleted: number }>("SELECT * FROM relation_definitions WHERE id=?", definition.id)
        .toArray()[0];
      if (previous && (previous.deleted || JSON.parse(previous.value).revision !== p.revision))
        return fail("The relation changed. Review it before saving.");
      if (previous && JSON.parse(previous.value).targetPageId !== definition.targetPageId)
        return fail("Create a new relation to change its target table.");
      if (!previous && this.definitions().length >= 20) return fail("This table has reached its relation limit.");
      if (
        !definition.multiple &&
        this.snapshot().cells.some((cell) => cell.relationId === definition.id && cell.rowIds.length > 1)
      )
        return fail("Unlink extra rows before choosing a single relation.");
      this.sql.exec(
        "INSERT INTO relation_definitions VALUES(?,?,0) ON CONFLICT(id) DO UPDATE SET value=excluded.value",
        definition.id,
        JSON.stringify(definition),
      );
      projection.push(this.definitionProjection(pageId, definition));
      return { definition };
    }
    if (command.kind === "set_relation") {
      const definition = this.definition(String(p.relationId)),
        rowId = String(p.rowId);
      const previous = this.cell(definition.id, rowId);
      if (p.revision !== (previous?.revision ?? 0)) return fail("The related rows changed. Review them before saving.");
      const rowIds = relationRowIds(p.rowIds, definition.multiple);
      const cell: RelationCell = { relationId: definition.id, rowId, rowIds, revision };
      const countChange = rowIds.length - (previous?.rowIds.length ?? 0);
      const total = this.sql
        .exec<{ reference_count: number }>("SELECT reference_count FROM relation_stats WHERE id=1")
        .one().reference_count;
      if (total + countChange > 100_000) return fail("This table has reached its 100,000-reference limit.");
      this.sql.exec("UPDATE relation_stats SET reference_count=reference_count+? WHERE id=1", countChange);
      this.saveCell(pageId, cell, projection);
      return { cell };
    }
    if (command.kind === "delete_relation") {
      const definition = this.definition(String(p.relationId));
      if (p.revision !== definition.revision) return fail("The relation changed. Review it before deleting.");
      this.sql.exec("UPDATE relation_definitions SET deleted=1 WHERE id=?", definition.id);
      this.sql.exec(
        "UPDATE relation_stats SET reference_count=reference_count-(SELECT COALESCE(sum(json_array_length(value)),0) FROM relation_cells WHERE relation_id=?) WHERE id=1",
        definition.id,
      );
      this.sql.exec("DELETE FROM relation_cells WHERE relation_id=?", definition.id);
      projection.push({
        sql: "UPDATE table_relation_sources SET deleted=1,revision=? WHERE source_page_id=? AND relation_id=? AND revision<=?",
        binds: [revision, pageId, definition.id, revision],
      });
      return { deleted: definition.id };
    }
    throw new TableRequestError("Unsupported relation command.", 422, "relation_validation");
  }
  removeRows(
    pageId: string,
    rowIds: ReadonlySet<string>,
    revision: number,
    projection: ProjectionStatement[],
    dependencyRelations: ReadonlySet<string>,
  ) {
    if (!rowIds.size) return;
    const removedIds = JSON.stringify([...rowIds]);
    let removed = this.sql
      .exec<{ count: number }>(
        "SELECT COALESCE(sum(json_array_length(value)),0) count FROM relation_cells WHERE row_id IN (SELECT value FROM json_each(?))",
        removedIds,
      )
      .one().count;
    // A recreated row has no outgoing cells. Remove older projection cells too, including legacy empty entries.
    projection.push({ sql: REMOVE_ROW_PROJECTION, binds: [pageId, removedIds, revision] });
    this.sql.exec("DELETE FROM relation_cells WHERE row_id IN (SELECT value FROM json_each(?))", removedIds);
    if (dependencyRelations.size) {
      const incoming = this.sql
        .exec<{ relation_id: string; row_id: string; value: string }>(
          `SELECT rc.relation_id,rc.row_id,rc.value FROM relation_cells rc
         JOIN relation_definitions d ON d.id=rc.relation_id AND d.deleted=0
         WHERE json_extract(d.value,'$.targetPageId')=?
           AND rc.relation_id IN (SELECT value FROM json_each(?))
           AND EXISTS (SELECT 1 FROM json_each(rc.value) WHERE value IN (SELECT value FROM json_each(?)))`,
          pageId,
          JSON.stringify([...dependencyRelations]),
          removedIds,
        )
        .toArray();
      for (const cell of incoming) {
        const previous = JSON.parse(cell.value) as string[];
        const remaining = previous.filter((target) => !rowIds.has(target));
        removed += previous.length - remaining.length;
        this.saveCell(
          pageId,
          { relationId: cell.relation_id, rowId: cell.row_id, rowIds: remaining, revision },
          projection,
        );
      }
    }
    this.sql.exec("UPDATE relation_stats SET reference_count=reference_count-? WHERE id=1", removed);
  }
  headerProjection(pageId: string): ProjectionStatement[] {
    return [
      { sql: "DELETE FROM table_relation_cells WHERE source_page_id=?", binds: [pageId] },
      { sql: "DELETE FROM table_relation_sources WHERE source_page_id=?", binds: [pageId] },
      ...this.definitions().map((definition) => this.definitionProjection(pageId, definition)),
    ];
  }
  rowProjection(pageId: string, rowId: string) {
    return this.snapshot([rowId]).cells.map((cell) => this.cellProjection(pageId, cell));
  }
  private definitionProjection(pageId: string, definition: RelationDefinition): ProjectionStatement {
    return {
      sql: SOURCE_PROJECTION,
      binds: [pageId, definition.id, definition.targetPageId, JSON.stringify(definition), definition.revision],
    };
  }
  private saveCell(pageId: string, cell: RelationCell, projection: ProjectionStatement[]) {
    this.sql.exec(
      "INSERT OR REPLACE INTO relation_cells VALUES(?,?,?,?)",
      cell.relationId,
      cell.rowId,
      JSON.stringify(cell.rowIds),
      cell.revision,
    );
    projection.push(this.cellProjection(pageId, cell));
  }
  private cellProjection(pageId: string, cell: RelationCell): ProjectionStatement {
    return {
      sql: CELL_PROJECTION,
      binds: [pageId, cell.relationId, cell.rowId, JSON.stringify(cell.rowIds), cell.revision],
    };
  }
}

function tableIdList(value: unknown) {
  if (typeof value !== "string") return false;
  try {
    const ids: unknown = JSON.parse(value);
    return Array.isArray(ids) && ids.every((id) => typeof id === "string" && TABLE_ID_PATTERN.test(id));
  } catch {
    return false;
  }
}

export function relationProjectionIsPure(statement: ProjectionStatement, pageId: string) {
  return (
    (((statement.sql === SOURCE_PROJECTION && statement.binds.length === 5) ||
      (statement.sql === CELL_PROJECTION && statement.binds.length === 5)) &&
      statement.binds[0] === pageId) ||
    (statement.sql ===
      "UPDATE table_relation_sources SET deleted=1,revision=? WHERE source_page_id=? AND relation_id=? AND revision<=?" &&
      statement.binds.length === 4 &&
      statement.binds[1] === pageId) ||
    (statement.sql === REMOVE_ROW_PROJECTION &&
      statement.binds.length === 3 &&
      statement.binds[0] === pageId &&
      tableIdList(statement.binds[1]) &&
      Number.isSafeInteger(statement.binds[2]))
  );
}
