import { describe, expect, it } from "vitest";
import {
  TABLE_COLUMN_TYPES,
  TABLE_PROTOCOL_VERSION,
  allowedCalculationKinds,
  metadataColumns,
  normalizedColumnName,
  tableFilterDefaults,
  validateTableValue,
  versionedPropertyConfig,
  type CollaborativeColumn,
} from "./table-protocol";

function column(type: CollaborativeColumn["type"]): CollaborativeColumn {
  return {
    id: "field",
    name: "Field",
    type,
    revision: 1,
    position: 0,
    options: [
      { id: "a", label: "Alpha", position: 0 },
      { id: "b", label: "Beta", position: 1 },
    ],
  };
}

describe("table property contract", () => {
  it("version-tags old and current settings, preserving the caller's fields", () => {
    expect(TABLE_PROTOCOL_VERSION).toBe(1);
    for (const value of [undefined, null, {}, { version: 1 }])
      expect(versionedPropertyConfig(value)).toEqual({ version: 1 });
    expect(versionedPropertyConfig({ unit: "days" })).toEqual({ version: 1, unit: "days" });
    for (const input of ["", "{}", false, 1, []]) {
      expect(() => versionedPropertyConfig(input)).toThrow(
        expect.objectContaining({ status: 422, code: "table_validation", message: "Invalid property configuration." }),
      );
    }
    for (const version of [null, 0, 2, "1"]) {
      expect(() => versionedPropertyConfig({ version })).toThrow(
        expect.objectContaining({
          status: 422,
          code: "property_config_version",
          message: "Unsupported property configuration version.",
        }),
      );
    }
  });

  it("lists the supported property types and normalizes width, whitespace and case", () => {
    expect(TABLE_COLUMN_TYPES).toEqual([
      "text",
      "number",
      "checkbox",
      "date",
      "select",
      "multi_select",
      "person",
      "url",
      "status",
      "created_time",
      "created_by",
      "last_edited_time",
      "last_edited_by",
      "formula",
    ]);
    expect([...metadataColumns]).toEqual(["created_time", "created_by", "last_edited_time", "last_edited_by"]);
    expect(normalizedColumnName("  ＩＴＥＭ Café  ")).toBe("item café");
  });

  it("offers calculations according to the stored or inferred result type", () => {
    const counts = ["row_count", "nonempty_count", "empty_count"];
    const distinct = [...counts, "unique_count"];
    const arithmetical = [...distinct, "sum", "average", "min", "max"];
    const chronological = [...distinct, "earliest", "latest"];
    for (const type of ["text", "checkbox", "url", "select", "status", "created_by", "last_edited_by"] as const) {
      expect(allowedCalculationKinds({ type })).toEqual(distinct);
    }
    for (const type of ["date", "created_time", "last_edited_time"] as const)
      expect(allowedCalculationKinds({ type })).toEqual(chronological);
    for (const type of ["person", "multi_select", "formula"] as const)
      expect(allowedCalculationKinds({ type })).toEqual(counts);
    expect(allowedCalculationKinds({ type: "number" })).toEqual(arithmetical);
    for (const resultType of ["string", "boolean"])
      expect(allowedCalculationKinds({ type: "formula", config: { resultType } })).toEqual(distinct);
    expect(allowedCalculationKinds({ type: "formula", config: { resultType: "number" } })).toEqual(arithmetical);
    expect(allowedCalculationKinds({ type: "formula", config: { resultType: "date" } })).toEqual(chronological);
    expect(allowedCalculationKinds({ type: "formula", config: { resultType: "null" } })).toEqual(counts);
  });

  it("clears writable properties and rejects any write to server-owned fields", () => {
    for (const type of ["text", "number", "checkbox", "multi_select", "url", "date"] as const) {
      for (const value of [null, undefined, ""]) expect(validateTableValue(column(type), value)).toBeNull();
    }
    for (const type of [...metadataColumns, "formula"] as const) {
      expect(() => validateTableValue(column(type), null)).toThrow(
        expect.objectContaining({
          status: 422,
          code: "computed_property",
          message: "Computed properties are maintained by the server.",
        }),
      );
    }
  });

  it("preserves scalar values, including false and zero, and rejects coercion", () => {
    const number = column("number");
    for (const value of [-1.25, 0, 2]) expect(validateTableValue(number, value)).toBe(value);
    for (const value of ["3", false, NaN, Infinity])
      expect(() => validateTableValue(number, value)).toThrow("Enter a finite number.");
    expect(validateTableValue(column("checkbox"), false)).toBe(false);
    expect(validateTableValue(column("checkbox"), true)).toBe(true);
    for (const value of [0, "false"])
      expect(() => validateTableValue(column("checkbox"), value)).toThrow("Enter a checkbox value.");
    const text = column("text");
    expect(validateTableValue(text, "x".repeat(10_000))).toBe("x".repeat(10_000));
    for (const value of [0, {}, "x".repeat(10_001)])
      expect(() => validateTableValue(text, value)).toThrow("Enter text of up to 10,000 characters.");
  });

  it("checks cardinality, membership and length for linked property values", () => {
    const person = column("person");
    const selected = column("multi_select");
    expect(validateTableValue(person, ["z", "A", "z"])).toEqual(["A", "z"]);
    expect(
      validateTableValue(
        person,
        Array.from({ length: 100 }, () => "a".repeat(100)),
      ),
    ).toEqual(["a".repeat(100)]);
    expect(validateTableValue(selected, [])).toEqual([]);
    expect(validateTableValue(selected, ["b", "b", "a"])).toEqual(["a", "b"]);
    for (const value of ["a", [true], ["a".repeat(101)], Array(101).fill("a")]) {
      expect(() => validateTableValue(person, value)).toThrow("Enter at most 100 IDs.");
    }
    expect(() => validateTableValue(selected, ["a", "missing"])).toThrow(
      "An option no longer belongs to this property.",
    );
    for (const type of ["select", "status"] as const) {
      expect(validateTableValue(column(type), "b")).toBe("b");
      expect(() => validateTableValue(column(type), "Beta")).toThrow(
        "The selected option does not belong to this property.",
      );
    }
  });

  it("limits links to HTTP(S) and dates to readable ISO values", () => {
    for (const url of ["https://example.test/path", "http://example.test"])
      expect(validateTableValue(column("url"), url)).toBe(url);
    for (const url of ["/relative", "not a URL", "mailto:user@example.test", "ftp://example.test"]) {
      expect(() => validateTableValue(column("url"), url)).toThrow("Enter an absolute HTTP(S) URL.");
    }
    for (const date of ["2026-12-02", "2026-12-02T23:10:05.120+01:00"])
      expect(validateTableValue(column("date"), date)).toBe(date);
    for (const date of ["2026-13-02", "2026-1-2", "December 2, 2026", "2026-12-02junk"]) {
      expect(() => validateTableValue(column("date"), date)).toThrow("Enter an ISO date or timestamp.");
    }
  });
});

describe("schema-aware table defaults", () => {
  it("keeps writable equality defaults and ignores computed, metadata and unknown properties", () => {
    expect(
      tableFilterDefaults(
        {
          kind: "group",
          operator: "and",
          filters: [
            { kind: "condition", columnId: "title", operator: "eq", value: "Default title" },
            { kind: "condition", columnId: "formula", operator: "eq", value: 1 },
            { kind: "condition", columnId: "creator", operator: "eq", value: "owner" },
            { kind: "condition", columnId: "unknown", operator: "eq", value: "missing" },
            { kind: "condition", columnId: "duplicate", operator: "eq", value: 1 },
            { kind: "condition", columnId: "duplicate", operator: "eq", value: 2 },
          ],
        },
        [
          { id: "title", type: "text" },
          { id: "formula", type: "formula" },
          { id: "creator", type: "created_by" },
          { id: "duplicate", type: "number" },
        ],
      ),
    ).toEqual({ title: "Default title" });
  });

  it("ignores disjunctive, nested, incomplete, and non-equality defaults", () => {
    const columns = [
      { id: "title", type: "text" },
      { id: "other", type: "text" },
    ] as const;
    const equal = { kind: "condition", columnId: "title", operator: "eq", value: "Title" } as const;
    expect(tableFilterDefaults(null, columns)).toEqual({});
    expect(tableFilterDefaults(equal, columns)).toEqual({});
    expect(tableFilterDefaults({ kind: "group", operator: "or", filters: [equal] }, columns)).toEqual({});
    expect(
      tableFilterDefaults(
        {
          kind: "group",
          operator: "and",
          filters: [
            { kind: "group", operator: "and", filters: [equal] },
            { kind: "condition", columnId: "title", operator: "eq" },
            { kind: "condition", columnId: "other", operator: "contains", value: "Other" },
          ],
        },
        columns,
      ),
    ).toEqual({});
    expect(
      tableFilterDefaults({ kind: "group", operator: "and", filters: [{ ...equal, value: null }] }, columns),
    ).toEqual({ title: null });
  });
});
