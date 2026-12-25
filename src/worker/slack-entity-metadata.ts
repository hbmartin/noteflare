import { TASK_STATUSES, TASK_STATUS_LABELS, type Task, type TaskStatus } from "../shared/tasks";
import { PAGE_TITLE_MAX } from "../shared/validation";
import { PAGE_KIND_LABELS, type SlackPageCard } from "./slack-blocks";
import type { SlackPageDetails } from "./slack-page-card";

/** A NoteFlare page as a Slack Work Object: the preview in a message, and the panel that opens from it. */
export type SlackEntity = {
  app_unfurl_url?: string;
  url: string;
  external_ref: { id: string };
  entity_type: string;
  entity_payload: Record<string, unknown>;
  entity_comments?: { count: number; latest_timestamp?: number };
};
export type SlackUserField = { user_id: string } | { text: string };

const PREVIEW_EXCERPT_MAX = 300;
const PANEL_EXCERPT_MAX = 2_500;
const USER = "slack#/types/user";
const STATUS_COLORS: Record<TaskStatus, string> = { todo: "gray", doing: "blue", done: "green" };
const STATUS_VALUE = new RegExp(`^(${TASK_STATUSES.join("|")}):([0-9a-f]{32})$`);
const FIELD_ORDER = [
  "status",
  "assignee",
  "due_date",
  "description",
  "space",
  "public_link",
  "last_modified_by",
  "date_updated",
  "created_by",
  "date_created",
];
const UNASSIGNED = "unassigned";
const MEMBER_OPTION = "member:";
/** A Slack menu holds at most this many options. */
const OPTIONS_MAX = 100;

const seconds = (milliseconds: number) => Math.floor(milliseconds / 1000);
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
export const slackUserField = (slackId: string | null | undefined, name: string): SlackUserField =>
  slackId ? { user_id: slackId } : { text: name };

/** The people who can be given the task, and the saved copy of it that the form shows. */
export type SlackTaskForm = { id: string; task: Task; people: ReadonlyArray<{ id: string; name: string }> };

/**
 * Nothing in a saved form says which version of the task it was filled from. The status options therefore carry the
 * saved copy's ID. Slack may leave the status out when it was not changed.
 */
export const statusValue = (status: TaskStatus, formId: string) => `${status}:${formId}`;
export function parseStatusValue(value: unknown) {
  const match = typeof value === "string" ? STATUS_VALUE.exec(value) : null;
  return match ? { status: match[1] as TaskStatus, formId: match[2]! } : null;
}

const assigneeValue = (userId: string | null) => (userId === null ? UNASSIGNED : `${MEMBER_OPTION}${userId}`);
/** The chosen member, null for nobody, or undefined when the value is not one of our options. */
export function parseAssigneeValue(value: unknown) {
  if (value === UNASSIGNED) return null;
  return typeof value === "string" && value.startsWith(MEMBER_OPTION) ? value.slice(MEMBER_OPTION.length) : undefined;
}

/**
 * Slack sends the choice from a fixed menu when the form is saved. It does not promise that for a menu whose options are
 * loaded while typing. A team too large for a fixed menu gets Slack's own list of people instead.
 */
function assigneeEdit({ task, people }: SlackTaskForm) {
  const edit = { enabled: true, optional: true };
  if (people.length >= OPTIONS_MAX)
    return { ...edit, hint: { type: "plain_text", text: "To remove the assignee, open the task in NoteFlare." } };
  const listed = task.assigneeId === null || people.some(({ id }) => id === task.assigneeId);
  return {
    ...edit,
    hint: { type: "plain_text", text: "Choose Unassigned to remove the assignee." },
    select: {
      ...(listed ? { current_value: assigneeValue(task.assigneeId) } : {}),
      static_options: [{ id: null, name: "Unassigned" }, ...people].map(({ id, name }) => ({
        value: assigneeValue(id),
        text: { type: "plain_text", text: clip(name.trim(), 75) || "Member" },
      })),
    },
  };
}

function taskFields(card: SlackPageCard, details: SlackPageDetails, form?: SlackTaskForm) {
  const task = card.task!;
  const status = form?.task.status ?? task.status;
  const assigneeName = form ? form.task.assigneeName : task.assigneeName;
  // The form's copy is read a moment later, so it can name someone else than the page's details do.
  const assigneeSlackId = !form || form.task.assigneeId === details.assigneeId ? details.assigneeSlackId : null;
  const dueDate = form ? form.task.dueDate : task.dueDate;
  return {
    status: {
      value: TASK_STATUS_LABELS[status],
      tag_color: STATUS_COLORS[status],
      ...(form
        ? {
            edit: {
              enabled: true,
              select: {
                current_value: statusValue(status, form.id),
                static_options: TASK_STATUSES.map((option) => ({
                  value: statusValue(option, form.id),
                  text: { type: "plain_text", text: TASK_STATUS_LABELS[option] },
                })),
              },
            },
          }
        : {}),
    },
    assignee: {
      type: USER,
      user: assigneeName ? slackUserField(assigneeSlackId, assigneeName) : { text: "Unassigned" },
      ...(form ? { edit: assigneeEdit(form) } : {}),
    },
    ...(dueDate || form
      ? {
          due_date: {
            type: "slack#/types/date",
            ...(dueDate ? { value: dueDate } : {}),
            ...(form ? { edit: { enabled: true, optional: true } } : {}),
          },
        }
      : {}),
  };
}

export type SlackEntityOptions = {
  url: string;
  /** The link as it was posted, for a preview. Without it this is the panel. */
  postedUrl?: string;
  /** Makes a task editable. */
  form?: SlackTaskForm;
  publicShare?: { referenceId: string; state: "active" | "revoked" | "none" };
};

export function slackEntity(
  { card, details }: { card: SlackPageCard; details: SlackPageDetails },
  options: SlackEntityOptions,
): SlackEntity {
  const { form, publicShare } = options;
  // Someone withdrew this link, so its preview names the page and shows nothing else about it.
  const revoked = publicShare?.state === "revoked";
  const excerpt = clip(card.excerpt.trim(), options.postedUrl ? PREVIEW_EXCERPT_MAX : PANEL_EXCERPT_MAX);
  const title = form?.task.title ?? card.title;
  const custom = [
    ...(revoked ? [] : [{ key: "space", label: "Space", type: "string", value: clip(card.spaceName, 100) }]),
    ...(publicShare && publicShare.state !== "none"
      ? [
          {
            key: "public_link",
            label: "Public link",
            type: "string",
            value: publicShare.state === "active" ? "Active" : "Revoked",
          },
        ]
      : []),
  ];
  const editor = card.editorName
    ? { type: USER, user: slackUserField(details.editorSlackId, card.editorName) }
    : undefined;
  // Diagrams have previews but no public shares.
  const shareState = card.kind === "diagram" ? undefined : publicShare;
  const pageFields = {
    ...(card.task ? taskFields(card, details, form) : {}),
    ...(excerpt ? { description: { type: "string", value: excerpt, long: true } } : {}),
    ...(details.creatorName
      ? { created_by: { type: USER, user: slackUserField(details.creatorSlackId, details.creatorName) } }
      : {}),
    date_created: { value: seconds(details.createdAt) },
    date_updated: { value: seconds(card.updatedAt) },
    ...(editor && !card.task ? { last_modified_by: editor } : {}),
  };
  const fields: Partial<typeof pageFields> = revoked ? {} : pageFields;
  const shown = new Set([...Object.keys(fields), ...custom.map(({ key }) => key)]);
  return {
    ...(options.postedUrl ? { app_unfurl_url: options.postedUrl } : {}),
    url: options.url,
    external_ref: { id: details.pageId },
    entity_type: card.task ? "slack#/entities/task" : "slack#/entities/content_item",
    entity_payload: {
      attributes: {
        title: {
          text: clip(title.trim(), PAGE_TITLE_MAX) || "Untitled",
          ...(form ? { edit: { enabled: true, text: { max_length: PAGE_TITLE_MAX } } } : {}),
        },
        display_type: card.task ? "Task" : (PAGE_KIND_LABELS[card.kind] ?? "Page"),
        product_name: "NoteFlare",
        metadata_last_modified: seconds(details.changedAt),
      },
      fields,
      custom_fields: custom,
      display_order: FIELD_ORDER.filter((key) => shown.has(key)),
      ...(shareState
        ? {
            actions: {
              overflow_actions: [
                {
                  text: shareState.state === "active" ? "View public share" : "Create public share",
                  action_id:
                    shareState.state === "active" ? "noteflare_unfurl_share_view" : "noteflare_unfurl_share_create",
                  value: shareState.referenceId,
                },
              ],
            },
          }
        : {}),
    },
    ...(revoked
      ? {}
      : {
          entity_comments: {
            count: details.comments.count,
            ...(details.comments.latestAt ? { latest_timestamp: seconds(details.comments.latestAt) } : {}),
          },
        }),
  };
}

/** Replaces a preview whose page can no longer be shown. It names nothing about the page. */
export function unavailableSlackEntity(input: { pageId: string; url: string; postedUrl: string }): SlackEntity {
  return {
    app_unfurl_url: input.postedUrl,
    url: input.url,
    external_ref: { id: input.pageId },
    entity_type: "slack#/entities/content_item",
    entity_payload: {
      attributes: { title: { text: "This NoteFlare page is no longer available." }, product_name: "NoteFlare" },
    },
  };
}
