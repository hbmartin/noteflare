import type { FormField } from "./public-forms";
import type { CollaborativeColumn } from "./table-protocol";

/** Where a form's responses are posted in Slack, and what the channel can see and do there. */
export type FormSlack = {
  channelId: string;
  /** Claim adds the person who clicked to this property. */
  personColumnId: string | null;
  /** The menu that everyone with edit access can use to move a response along. */
  statusColumnId: string | null;
  /** Answers that the channel may read. All others stay in NoteFlare. */
  visibleColumnIds: string[];
};

export const FORM_SLACK_ANSWERS = 10;
const STATUS_OPTIONS = 100;

export const canClaimWith = (column: CollaborativeColumn) => column.type === "person" && !column.conversion;
/** Slack menus hold at most 100 choices and cannot be empty. */
export const canTrackWith = (column: CollaborativeColumn) =>
  (column.type === "status" || column.type === "select") &&
  !column.conversion &&
  column.options.length > 0 &&
  column.options.length <= STATUS_OPTIONS;

export function formSlack(input: unknown, columns: CollaborativeColumn[], fields: FormField[]): FormSlack {
  if (!input || typeof input !== "object") throw new Error("Choose a Slack channel.");
  const { channelId, personColumnId, statusColumnId, visibleColumnIds } = input as Record<string, unknown>;
  if (typeof channelId !== "string" || !channelId) throw new Error("Choose a Slack channel.");
  const property = (value: unknown, usable: (column: CollaborativeColumn) => boolean, problem: string) => {
    if (value === null || value === undefined || value === "") return null;
    const column = columns.find((candidate) => candidate.id === value);
    if (!column || !usable(column)) throw new Error(problem);
    return column.id;
  };
  const visible = Array.isArray(visibleColumnIds) ? [...new Set(visibleColumnIds as unknown[])] : [];
  if (visible.length > FORM_SLACK_ANSWERS) throw new Error(`Show at most ${FORM_SLACK_ANSWERS} answers in Slack.`);
  if (visible.some((id) => !fields.some((field) => field.columnId === id)))
    throw new Error("Slack can only show answers to this form's own fields.");
  return {
    channelId,
    personColumnId: property(personColumnId, canClaimWith, "Choose a person property for Claim."),
    statusColumnId: property(statusColumnId, canTrackWith, "Choose a status or select property with 1 to 100 options."),
    visibleColumnIds: visible as string[],
  };
}
