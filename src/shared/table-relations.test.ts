import { describe, expect, it } from "vitest";
import type { TableFilter, TableValue } from "./table-protocol";
import {
  relationRowIds,
  relationDefinition,
  rollupRelation,
  filterRelatedRows,
  type RelationInput,
} from "./table-relations";
const input: RelationInput = {
  pageId: "table",
  generation: 2,
  revision: 17,
  nextCursor: null,
  columns: [
    { id: "n", name: "Number", type: "number", position: 0, revision: 1, options: [] },
    { id: "done", name: "Done", type: "checkbox", position: 1, revision: 1, options: [] },
    { id: "date", name: "Date", type: "date", position: 2, revision: 1, options: [] },
  ],
  rows: [
    {
      id: "a",
      position: 0,
      cells: { n: 2, done: false, date: "2026-01-02" },
      cellRevisions: {},
      detailPageId: null,
      createdAt: 1,
      createdBy: null,
      editedAt: 1,
      editedBy: null,
    },
    {
      id: "b",
      position: 1,
      cells: { n: 4, done: true, date: "2026-01-01" },
      cellRevisions: {},
      detailPageId: null,
      createdAt: 1,
      createdBy: null,
      editedAt: 1,
      editedBy: null,
    },
  ],
};
describe("one-hop table relations", () => {
  it("uses bounded, ordered sets with single-value cardinality", () => {
    expect(relationRowIds(["b", "a", "a"])).toEqual(["a", "b"]);
    expect(() => relationRowIds(["a", "b"], false)).toThrow("accepts one row");
    expect(() => relationRowIds(Array.from({ length: 101 }, (_, index) => String(index)))).toThrow(
      /valid|complex|ordinary|versioned/,
    );
    expect(() => relationDefinition({ version: 2 }, 1)).toThrow(/valid|complex|ordinary|versioned/);
  });
  it("computes complete inputs with source stamps and defined empty-set behavior", () => {
    expect(rollupRelation(["a", "b"], input, "n", "average")).toEqual({
      value: 3,
      state: "current",
      source: { generation: 2, revision: 17 },
    });
    expect(rollupRelation([], input, "n", "sum").value).toBe(0);
    expect(rollupRelation([], input, "n", "average").value).toBeNull();
    expect(rollupRelation(["a", "b"], input, "done", "checked_percent").value).toBe(50);
    expect(rollupRelation(["a", "b"], input, "date", "min").value).toBe("2026-01-01");
    expect(rollupRelation(["missing"], input, "n", "sum").state).toBe("unavailable");
    expect(rollupRelation(["a"], null, "n", "sum").state).toBe("unavailable");
    expect(rollupRelation(["a"], input, "done", "sum").state).toBe("invalid");
  });
  it("filters over the complete linked set and rejects unsupported dependency chains", () => {
    expect(
      filterRelatedRows(["a", "b"], input, { kind: "condition", columnId: "done", operator: "eq", value: true }),
    ).toEqual(["b"]);
    expect(filterRelatedRows(["b"], input, { kind: "condition", columnId: "n", operator: "gt", value: 1 })).toEqual([
      "b",
    ]);
    expect(() => filterRelatedRows([], input, { kind: "condition", columnId: "missing", operator: "empty" })).toThrow(
      /valid|complex|ordinary|versioned/,
    );
    const deep = {
      kind: "group" as const,
      operator: "and" as const,
      filters: Array.from({ length: 101 }, () => ({
        kind: "condition" as const,
        columnId: "n",
        operator: "empty" as const,
      })),
    };
    expect(() => filterRelatedRows([], input, deep)).toThrow(/valid|complex|ordinary|versioned/);
  });
});

const definition = { version: 1, id: "rel:1-a", targetPageId: "Table-1", name: "  Related rows  ", multiple: true };
const count = { id: "count", name: " Total ", kind: "rollup", operation: "count" };
const condition = (
  operator: Extract<TableFilter, { kind: "condition" }>["operator"],
  columnId: string,
  value?: TableValue,
): TableFilter => ({ kind: "condition", columnId, operator, ...(value === undefined ? {} : { value }) });

describe("relation definition contract", () => {
  it("returns bounded row IDs with no duplicates and preserves supported ID characters", () => {
    const limit = Array.from({ length: 100 }, (_, index) => `row_${index}:A-1`);
    expect(relationRowIds(limit.toReversed())).toEqual(limit.toSorted());
    expect(relationRowIds(["x".repeat(300), "x".repeat(300)], false)).toEqual(["x".repeat(300)]);
    for (const ids of [null, "row", [42], [""], ["with space"], ["quoted!"], ["x".repeat(301)]]) {
      expect(() => relationRowIds(ids)).toThrow(
        expect.objectContaining({
          status: 422,
          code: "relation_validation",
          message: "Choose at most 100 valid row references.",
        }),
      );
    }
  });

  it("normalizes names with stable revision, identity, cardinality, and derived property shape", () => {
    const filter = condition("empty", "date");
    expect(relationDefinition(definition, 35)).toEqual({
      ...definition,
      name: "Related rows",
      revision: 35,
      derived: [],
    });
    expect(
      relationDefinition(
        {
          ...definition,
          multiple: false,
          derived: [
            count,
            { id: "sum", name: " Sum ", kind: "rollup", columnId: "n", operation: "sum" },
            { id: "filtered", name: " Dated rows ", kind: "filtered_rows", filter },
          ],
        },
        41,
      ),
    ).toEqual({
      ...definition,
      name: "Related rows",
      multiple: false,
      revision: 41,
      derived: [
        { ...count, name: "Total" },
        { id: "sum", name: "Sum", kind: "rollup", columnId: "n", operation: "sum" },
        { id: "filtered", name: "Dated rows", kind: "filtered_rows", filter },
      ],
    });
    for (const operation of ["average", "min", "max", "checked_percent", "nonempty_count"]) {
      expect(relationDefinition({ ...definition, derived: [{ ...count, operation }] }, 1).derived).toEqual([
        { ...count, name: "Total", operation },
      ]);
    }
    expect(
      relationDefinition(
        {
          ...definition,
          id: "x".repeat(300),
          targetPageId: "Z".repeat(100),
          name: "x".repeat(100),
          derived: Array.from({ length: 20 }, (_, i) => ({ ...count, id: `value-${i}` })),
        },
        1,
      ).derived,
    ).toHaveLength(20);
  });

  it("rejects invalid identity, shape, duplicate derived IDs, and oversized definitions", () => {
    for (const value of [undefined, null, true, "rel", []])
      expect(() => relationDefinition(value, 1)).toThrow("Choose a valid relation definition.");
    for (const invalid of [
      { version: "1" },
      { id: 1 },
      { id: "bad id" },
      { id: "x".repeat(301) },
      { targetPageId: 1 },
      { targetPageId: "wrong_target" },
      { targetPageId: "x".repeat(101) },
      { name: 1 },
      { name: " " },
      { name: "x".repeat(101) },
      { multiple: "yes" },
    ]) {
      expect(() => relationDefinition({ ...definition, ...invalid }, 1)).toThrow(
        "Choose a versioned target, name, and cardinality.",
      );
    }
    for (const derived of [
      false,
      Array.from({ length: 21 }, () => ({ ...count })),
      [{ ...count, unused: "x".repeat(64_001) }],
    ]) {
      expect(() => relationDefinition({ ...definition, derived }, 1)).toThrow(
        "Choose at most 20 bounded derived properties.",
      );
    }
    const define = (item: unknown) => relationDefinition({ ...definition, derived: [item] }, 1);
    for (const value of [null, 42, false]) expect(() => define(value)).toThrow("Invalid derived property.");
    for (const invalid of [
      { id: 2 },
      { id: "bad id" },
      { id: "x".repeat(301) },
      { name: 3 },
      { name: " " },
      { name: "x".repeat(101) },
    ]) {
      expect(() => define({ ...count, ...invalid })).toThrow("Name the derived property.");
    }
    expect(() => define({ ...count, columnId: 1 })).toThrow("Choose a target property.");
    for (const invalid of [
      { operation: "median" },
      { kind: "filtered_rows" },
      { kind: "filtered_rows", filter: "invalid" },
      { kind: "other" },
    ]) {
      expect(() => define({ ...count, ...invalid })).toThrow("Choose a supported one-hop calculation.");
    }
    expect(() => relationDefinition({ ...definition, derived: [count, count] }, 1)).toThrow(
      "Derived property IDs must be unique.",
    );
  });
});

function withColumn(type: RelationInput["columns"][number]["type"], values: (TableValue | undefined)[]): RelationInput {
  return {
    ...input,
    columns: [{ ...input.columns[0]!, id: "value", type }],
    rows: values.map((value, index): RelationInput["rows"][number] => ({
      ...input.rows[0]!,
      id: String(index),
      cells: value === undefined ? {} : { value },
    })),
  };
}

describe("relation value semantics", () => {
  const current = (value: number | string | null) => ({
    value,
    state: "current",
    source: { generation: 2, revision: 17 },
  });
  const invalid = { ...current(null), state: "invalid" };

  it("keeps zero, false, and nonempty lists distinct from blank values", () => {
    const cells = withColumn("multi_select", [null, undefined, "", [], ["a"], false, 0]);
    expect(rollupRelation(["0", "1", "2", "3", "4", "5", "6"], cells, "value", "nonempty_count")).toEqual(current(3));
    expect(rollupRelation(["1", "5"], cells, undefined, "count")).toEqual(current(2));
    expect(rollupRelation([], withColumn("checkbox", []), "value", "checked_percent")).toEqual(current(null));
    expect(
      rollupRelation(["0", "1", "2"], withColumn("checkbox", [true, false, null]), "value", "checked_percent"),
    ).toEqual({ ...current(null), value: expect.closeTo(100 / 3) });
    expect(rollupRelation(["0"], withColumn("formula", [1]), "value", "nonempty_count")).toEqual(invalid);
    expect(rollupRelation(["0"], cells, "missing", "nonempty_count")).toEqual(invalid);
    expect(rollupRelation(["0"], cells, "value", "checked_percent")).toEqual(invalid);
  });

  it("computes extrema and rejects malformed, missing, and non-finite inputs", () => {
    const values = withColumn("number", [4, 9, -2]);
    expect(rollupRelation(["0", "1", "2"], values, "value", "min")).toEqual(current(-2));
    expect(rollupRelation(["0", "1", "2"], values, "value", "max")).toEqual(current(9));
    expect(rollupRelation(["0", "1", "2"], values, "value", "sum")).toEqual(current(11));
    expect(rollupRelation(["0", "1", "2"], values, "value", "average")).toEqual(current(11 / 3));
    expect(rollupRelation(["missing"], values, "value", "count")).toEqual({ ...current(null), state: "unavailable" });
    expect(rollupRelation(["missing"], null, "value", "count")).toEqual({
      value: null,
      state: "unavailable",
      source: null,
    });
    for (const value of ["2", Infinity])
      expect(rollupRelation(["0"], withColumn("number", [value]), "value", "sum")).toEqual(invalid);
    expect(
      rollupRelation(["0", "1"], withColumn("number", [Number.MAX_VALUE, Number.MAX_VALUE]), "value", "sum"),
    ).toEqual(invalid);
    const dates = withColumn("date", ["2026-01-02T01:00:00+02:00", "2026-01-02T00:00:00Z"]);
    expect(rollupRelation(["0", "1"], dates, "value", "min")).toEqual(current("2026-01-02T01:00:00+02:00"));
    expect(rollupRelation(["0", "1"], dates, "value", "max")).toEqual(current("2026-01-02T00:00:00Z"));
    for (const value of ["not a date", 2])
      expect(rollupRelation(["0"], withColumn("date", [value]), "value", "max")).toEqual(invalid);
  });

  it("filters emptiness, exact equality, membership, and case-insensitive text across the related set", () => {
    const cells = withColumn("text", [null, undefined, "", [], ["Alpha", "Beta"], "ALPHA text", "Beta", false, 0]);
    const ids = Array.from({ length: cells.rows.length }, (_, i) => String(i)).toReversed();
    const matches = (filter: TableFilter) => filterRelatedRows(ids, cells, filter);
    expect(matches(condition("empty", "value"))).toEqual(["0", "1", "2", "3"]);
    expect(matches(condition("not_empty", "value"))).toEqual(["4", "5", "6", "7", "8"]);
    expect(matches(condition("eq", "value", ["Alpha", "Beta"]))).toEqual(["4"]);
    expect(matches(condition("eq", "value", null))).toEqual(["0", "1"]);
    expect(matches(condition("neq", "value", null))).toEqual(["2", "3", "4", "5", "6", "7", "8"]);
    expect(matches(condition("eq", "value", false))).toEqual(["7"]);
    expect(matches(condition("contains", "value", "Alpha"))).toEqual(["4", "5"]);
    expect(matches(condition("contains", "value", "alpha"))).toEqual(["5"]);
    expect(matches(condition("contains", "value", ["Alpha"]))).toEqual([]);
    expect(matches(condition("in", "value", ["Beta", "other"]))).toEqual(["6"]);
    expect(matches(condition("in", "value", "Beta"))).toEqual([]);
    const filters = [condition("empty", "value"), condition("eq", "value", "Beta")];
    expect(matches({ kind: "group", operator: "and", filters })).toEqual([]);
    expect(matches({ kind: "group", operator: "or", filters })).toEqual(["0", "1", "2", "3", "6"]);
    expect(filterRelatedRows(["6"], cells, { kind: "group", operator: "or", filters })).toEqual(["6"]);
  });

  it("compares numeric bounds inclusively or exclusively and validates filter shapes before evaluating rows", () => {
    const cells = withColumn("number", [null, undefined, 2, 10, 20, "aa", "zz"]);
    expect(filterRelatedRows(["0", "1", "2", "3", "4"], cells, condition("gt", "value", 10))).toEqual(["4"]);
    expect(filterRelatedRows(["0", "1", "2", "3", "4"], cells, condition("gte", "value", 10))).toEqual(["3", "4"]);
    expect(filterRelatedRows(["0", "1", "2", "3", "4"], cells, condition("lt", "value", 10))).toEqual(["2"]);
    expect(filterRelatedRows(["0", "1", "2", "3", "4"], cells, condition("lte", "value", 10))).toEqual(["2", "3"]);
    expect(filterRelatedRows(["5", "6"], cells, condition("gt", "value", "m"))).toEqual(["6"]);
    expect(() => filterRelatedRows([], withColumn("formula", []), condition("empty", "value"))).toThrow(
      "Choose an ordinary target property.",
    );
    for (const filter of [
      { kind: "group", operator: "xor", filters: [] },
      { kind: "group", operator: "and", filters: null },
    ]) {
      expect(() => filterRelatedRows([], cells, filter as unknown as TableFilter)).toThrow("Invalid filter group.");
    }
    for (const filter of [{ kind: "other" }, { kind: "condition", columnId: "value", operator: "similar" }]) {
      expect(() => filterRelatedRows([], cells, filter as unknown as TableFilter)).toThrow("Invalid filter condition.");
    }
    let deep = condition("empty", "value");
    for (let index = 0; index < 8; index++) deep = { kind: "group", operator: "and", filters: [deep] };
    expect(filterRelatedRows(["0"], cells, deep)).toEqual(["0"]);
    expect(() => filterRelatedRows(["0"], cells, { kind: "group", operator: "and", filters: [deep] })).toThrow(
      "too complex",
    );
  });
});
