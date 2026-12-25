import type { CollaborativeColumn, CollaborativeRow, TableQueryResult, TableValue } from "../shared/table-protocol";
import { digestLink, digestText, safeSlackText, slackDate } from "./slack-blocks";

// Slack allows 201 rows with the header, 20 columns and about 20,000 characters.
export const SLACK_TABLE_ROWS = 200;
const COLUMNS = 20;
const CHARACTERS = 18_000;
const CELL_CHARACTERS = 200;
const EMPTY = "–";

export type SlackTableData = Pick<TableQueryResult, "columns" | "view" | "rows" | "rowCount" | "people">;
type Cell = { type: "raw_text"; text: string } | { type: "raw_number"; value: number; text: string };

const text = (value: string): Cell => {
  const characters = Array.from(value.replace(/\s+/g, " ").trim());
  const shown =
    characters.length > CELL_CHARACTERS ? `${characters.slice(0, CELL_CHARACTERS - 1).join("")}…` : characters.join("");
  return { type: "raw_text", text: shown || EMPTY };
};
const time = (milliseconds: number) => `${new Date(milliseconds).toISOString().slice(0, 16).replace("T", " ")} UTC`;

function cell(table: SlackTableData, column: CollaborativeColumn, row: CollaborativeRow): Cell {
  const person = (id: unknown) => table.people?.find((candidate) => candidate.id === id)?.name ?? "Former member";
  const option = (id: unknown) => column.options.find((candidate) => candidate.id === id)?.label ?? "Deleted option";
  if (column.type === "created_time") return text(time(row.createdAt));
  if (column.type === "last_edited_time") return text(time(row.editedAt));
  if (column.type === "created_by") return text(row.createdBy ? person(row.createdBy) : "");
  if (column.type === "last_edited_by") return text(row.editedBy ? person(row.editedBy) : "");
  const value: TableValue | object | undefined =
    column.type === "formula" ? (row.computedCells?.[column.id]?.value ?? null) : row.cells[column.id];
  if (value === null || value === undefined || value === "") return text("");
  if (typeof value === "number") return { type: "raw_number", value, text: String(value) };
  if (typeof value === "boolean") return text(value ? "Yes" : "No");
  if (Array.isArray(value)) return text(value.map(column.type === "person" ? person : option).join(", "));
  if (typeof value === "object") return text("Formula error");
  return text(
    column.type === "select" || column.type === "status"
      ? option(value)
      : column.type === "person"
        ? person(value)
        : value,
  );
}

/** Draws one saved view as a Slack table, saying so whenever Slack's limits leave something out. */
export function tableBlocks(table: SlackTableData, input: { title: string; url: string; updatedAt: number }) {
  const visible = table.view
    ? table.view.visibleColumnIds.flatMap((id) => table.columns.find((column) => column.id === id) ?? [])
    : table.columns;
  const columns = visible.slice(0, COLUMNS);
  const header = columns.map((column) => text(column.name));
  const rows = [header];
  let size = header.reduce((total, current) => total + current.text.length, 0);
  for (const row of table.rows.slice(0, SLACK_TABLE_ROWS)) {
    const cells = columns.map((column) => cell(table, column, row));
    size += cells.reduce((total, current) => total + current.text.length, 0);
    if (size > CHARACTERS) break;
    rows.push(cells);
  }
  // A view can hide every property. Slack needs at least one column, and hidden values must stay hidden.
  const shown = columns.length ? rows.length - 1 : 0;
  const name = table.view?.name ?? "All rows";
  const details = [
    digestText(name, 100),
    columns.length && shown < table.rowCount
      ? `First ${shown} of ${table.rowCount} rows`
      : `${table.rowCount} ${table.rowCount === 1 ? "row" : "rows"}`,
    ...(columns.length < visible.length ? [`First ${columns.length} of ${visible.length} properties`] : []),
    `Updated ${slackDate(input.updatedAt, "time")}`,
  ];
  return {
    text: safeSlackText(`${input.title}: ${name}`, 500),
    blocks: [
      {
        type: "section",
        text: { type: "mrkdwn", verbatim: true, text: `*${digestLink(input.url, input.title)}*` },
      },
      // Slack needs at least one row below the header.
      ...(shown
        ? [
            {
              type: "data_table",
              caption: Array.from(`${input.title}: ${name}`).slice(0, 200).join(""),
              page_size: 10,
              rows,
            },
          ]
        : [
            {
              type: "section",
              text: {
                type: "mrkdwn",
                verbatim: true,
                text: columns.length ? "_No rows yet_" : "_This view hides every property_",
              },
            },
          ]),
      { type: "context", elements: [{ type: "mrkdwn", verbatim: true, text: details.join(" · ") }] },
    ],
  };
}
