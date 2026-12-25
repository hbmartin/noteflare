import { describe, expect, it } from "vitest";
import type { CollaborativeColumn, CollaborativeRow, TableValue, TableView } from "../shared/table-protocol";
import { tableBlocks } from "./slack-table-blocks";

const column = (id: string, type: CollaborativeColumn["type"], options: string[] = []): CollaborativeColumn => ({
  id,
  name: id,
  type,
  position: 0,
  revision: 1,
  options: options.map((label, position) => ({ id: `${label}-id`, label, position })),
});
const row = (cells: Record<string, TableValue>, more: Partial<CollaborativeRow> = {}): CollaborativeRow => ({
  id: "row",
  position: 0,
  cells,
  cellRevisions: {},
  detailPageId: null,
  createdAt: Date.UTC(2026, 11, 24, 9, 30),
  createdBy: "ada",
  editedAt: Date.UTC(2026, 11, 24, 10, 0),
  editedBy: "gone",
  ...more,
});
function draw(
  columns: CollaborativeColumn[],
  rows: CollaborativeRow[],
  more: { rowCount?: number; view?: Partial<TableView> } = {},
) {
  const { blocks, text } = tableBlocks(
    {
      columns,
      rows,
      rowCount: more.rowCount ?? rows.length,
      view: { name: "Open *work*", visibleColumnIds: columns.map(({ id }) => id), ...more.view } as TableView,
      people: [{ id: "ada", name: "Ada", active: true }],
    },
    { title: "Launch", url: "https://notes.example.test/?page=table", updatedAt: Date.UTC(2026, 11, 24, 10, 0) },
  );
  const table = blocks.find((block) => block.type === "data_table") as
    | { rows: Array<Array<{ type: string; text: string }>> }
    | undefined;
  return { text, context: JSON.stringify(blocks.at(-1)), rows: table?.rows ?? [], blocks: JSON.stringify(blocks) };
}

describe("a table in Slack", () => {
  it("shows every property as people read it", () => {
    const { rows } = draw(
      [
        column("text", "text"),
        column("number", "number"),
        column("checkbox", "checkbox"),
        column("date", "date"),
        column("select", "select", ["High"]),
        column("tags", "multi_select", ["Red", "Blue"]),
        column("person", "person"),
        column("formula", "formula"),
        column("broken", "formula"),
        column("created", "created_time"),
        column("creator", "created_by"),
        column("editor", "last_edited_by"),
        column("empty", "text"),
      ],
      [
        row(
          {
            text: "Two\nlines",
            number: 0,
            checkbox: false,
            date: "2026-12-31",
            select: "High-id",
            tags: ["Red-id", "Blue-id", "old-id"],
            person: ["ada", "gone"],
          },
          {
            computedCells: {
              formula: { version: 1, value: 1.5, source: {} as never },
              broken: { version: 1, value: { __err: "type" as never, msg: "Bad", v: 1 }, source: {} as never },
            },
          },
        ),
      ],
    );
    expect(rows[1]!.map((cell) => cell.text)).toEqual([
      "Two lines",
      "0",
      "No",
      "2026-12-31",
      "High",
      "Red, Blue, Deleted option",
      "Ada, Former member",
      "1.5",
      "Formula error",
      "2026-12-24 09:30 UTC",
      "Ada",
      "Former member",
      "–",
    ]);
  });

  it("follows the view's property order and says how many rows there are", () => {
    const shown = draw([column("a", "text"), column("b", "text")], [row({ a: "1", b: "2" })], {
      view: { visibleColumnIds: ["b", "removed", "a"] },
    });
    expect(shown.rows).toMatchObject([
      [{ text: "b" }, { text: "a" }],
      [{ text: "2" }, { text: "1" }],
    ]);
    expect(shown.context).toContain("1 row ");
    expect(shown.context).not.toContain("*work*");
    expect(shown.text).toBe("Launch: Open *work*");
  });

  it("stays inside Slack's limits and says what is missing", () => {
    const columns = Array.from({ length: 25 }, (_, index) => column(`c${index}`, "text"));
    const wide = draw(columns, [row({ c0: "x".repeat(500) })]);
    expect(wide.rows[0]).toHaveLength(20);
    expect(wide.rows[1]![0]!.text).toHaveLength(200);
    expect(wide.context).toContain("First 20 of 25 properties");

    const many = draw(
      [column("a", "text")],
      Array.from({ length: 250 }, () => row({ a: "short" })),
      { rowCount: 900 },
    );
    expect(many.rows).toHaveLength(201);
    expect(many.context).toContain("First 200 of 900 rows");

    const heavy = draw(
      columns.slice(0, 5),
      Array.from({ length: 200 }, () => row({ c0: "x".repeat(200), c1: "y".repeat(200) })),
    );
    const characters = heavy.rows.flat().reduce((total, cell) => total + cell.text.length, 0);
    expect(characters).toBeLessThanOrEqual(18_000);
    expect(heavy.context).toContain(`First ${heavy.rows.length - 1} of 200 rows`);
  });

  it("shows a sentence for an empty view, because Slack refuses a table without rows", () => {
    const empty = draw([column("a", "text")], []);
    expect(empty.rows).toEqual([]);
    expect(empty.blocks).toContain("No rows yet");
  });

  it("keeps every property hidden when the view hides them all", () => {
    const hidden = draw([column("a", "text")], [row({ a: "Salary" }), row({ a: "Bonus" })], {
      view: { visibleColumnIds: [] },
    });
    expect(hidden.rows).toEqual([]);
    expect(hidden.blocks).toContain("This view hides every property");
    expect(hidden.blocks).not.toContain("Salary");
    expect(hidden.context).toContain("2 rows");
  });
});
