import { comparisonLines, comparisonUrl } from "./document-changes";
import { digestExcerpts, type DigestComparison } from "../shared/block-diff";
import type { Task } from "../shared/tasks";

import type { Notification } from "../shared/types";
import type { SearchResponse } from "../shared/types";
import type { MentionCursor } from "./mentions-inbox";
import { ACTIVITY_LABELS, type ChannelEventType } from "../shared/activity";
import { TASK_STATUS_LABELS, type TaskStatus } from "../shared/tasks";

export type DigestPage = {
  pageId: string;
  eventIds?: string[];
  title: string;
  excerpt: string;
  actors: string[];
  actorCount: number;
  eventTypes: ChannelEventType[];
  unresolvedThreads: number;
  taskStatus: TaskStatus | null;
  changedAt: number;
  departure: boolean;
  available: boolean;
  fileId?: string;
  comparison?: DigestComparison;
};
export function digestBlocks(pages: DigestPage[], origin: string, mappingId: string, rich = true) {
  const blocks: unknown[] = [{ type: "header", text: { type: "plain_text", text: "NoteFlare daily digest" } }];
  for (const page of pages.slice(0, 10)) {
    const title = page.available ? digestText(page.title, 300) : "A page is no longer available";
    const heading =
      page.available && !page.departure
        ? `*<${origin}/?page=${encodeURIComponent(page.pageId)}|${title}>*`
        : `*${title}*`;
    const changes = page.departure
      ? page.eventTypes.includes("page_archived")
        ? "Page archived"
        : "Page left this mapping"
      : page.eventTypes.length
        ? page.eventTypes.map((t) => ACTIVITY_LABELS[t]).join(" · ")
        : "No new activity";
    const actors = page.actors
      .slice(0, 5)
      .map((n) => digestText(Array.from(n).slice(0, 80).join(""), 120))
      .join(", ");
    const extra = page.actorCount > 5 ? ` and ${page.actorCount - 5} others` : "";
    const metadata = [
      digestText(changes, 300),
      actors ? `${actors}${extra}` : "",
      page.taskStatus ? TASK_STATUS_LABELS[page.taskStatus] : "",
      `${page.unresolvedThreads} unresolved thread${page.unresolvedThreads === 1 ? "" : "s"}`,
    ]
      .filter(Boolean)
      .join(" · ");
    const comparison = page.comparison && !page.departure && page.available ? page.comparison : null;
    const full =
      comparison?.first && comparison.last
        ? `\n<${comparisonUrl(origin, page.pageId, comparison)}|Open full comparison>`
        : "";
    let section = `${heading}\n${metadata}`;
    if (comparison) {
      section += `\n${digestText(comparisonLines(comparison)[0]!, 300)}`;
      for (const change of comparison.diff ? digestExcerpts(comparison.diff) : []) {
        const labels =
          change.kind === "added"
            ? [`Added: ${change.after}`]
            : change.kind === "removed"
              ? [`Removed: ${change.before}`]
              : [`Before: ${change.before}`, `After: ${change.after}`];
        let excerpt = `\n${labels.map((line) => digestText(line, 600)).join("\n")}`;
        if (change.kind !== "removed")
          excerpt += `\n<${origin}/?page=${encodeURIComponent(page.pageId)}#block=${encodeURIComponent(change.id)}|Open ${change.kind} block>`;
        if (section.length + excerpt.length + full.length > 3000) break;
        section += excerpt;
      }
    }
    if (!comparison?.diff && page.excerpt && !page.departure) section += `\n${digestText(page.excerpt, 300)}`;
    section += full;
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        verbatim: true,
        text: section,
      },
    });
    if (rich && page.fileId && !page.departure && page.available)
      blocks.push({
        type: "image",
        slack_file: { id: page.fileId },
        alt_text: Array.from(`Diagram: ${page.title}`).slice(0, 1000).join(""),
      });
  }
  blocks.push({
    type: "context",
    elements: [
      {
        type: "mrkdwn",
        verbatim: true,
        text: `<${origin}/?view=activity&mapping=${encodeURIComponent(mappingId)}|Open activity and open work in NoteFlare>`,
      },
    ],
  });
  return blocks;
}

const SLACK_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", "|": "¦" };
const SLACK_FORMATTING: Record<string, string> = { "*": "∗", _: "＿", "~": "～", "`": "ˋ" };

/** Bounds the escaped output rather than the source, because Slack counts the escapes. */
function boundedEscape(value: string, max: number, replacements: Record<string, string>) {
  let result = "";
  for (const char of value) {
    const escaped = replacements[char] ?? char;
    if (result.length + escaped.length > max) break;
    result += escaped;
  }
  return result;
}

/** Page content that must not format the message or its surroundings. */
export function digestText(value: string, max: number) {
  return boundedEscape(value, max, { ...SLACK_ESCAPES, ...SLACK_FORMATTING });
}

/** Text a member wrote for Slack, which keeps its own formatting. */
export function safeSlackText(value: string, max = 3000) {
  return boundedEscape(value, max, SLACK_ESCAPES);
}

export function slackLabel(value: string) {
  const characters = Array.from(value);
  return characters.length <= 75 ? value : `${characters.slice(0, 74).join("")}…`;
}

export const plain = (text: string) => ({ type: "plain_text", text: text.slice(0, 150) });
const optionLabel = (text: string) => plain(slackLabel(text));
export const button = (actionId: string, text: string, value: string) => ({
  type: "button",
  action_id: actionId,
  text: plain(slackLabel(text)),
  value,
});

export function threadRootBlocks(input: {
  heading: string;
  body: string;
  url: string;
  linkId: string;
  resolved: boolean;
  muted: boolean;
  shareActive: boolean;
  shareEligible: boolean;
}) {
  const actions = [
    button(
      input.resolved ? "noteflare_thread_reopen" : "noteflare_thread_resolve",
      input.resolved ? "Reopen" : "Resolve",
      input.linkId,
    ),
    button("noteflare_page_watch", "Watch", input.linkId),
    button("noteflare_page_unwatch", "Unwatch", input.linkId),
    button(
      input.muted ? "noteflare_mapping_unmute" : "noteflare_mapping_mute",
      input.muted ? "Unmute" : "Mute",
      input.linkId,
    ),
    {
      type: "static_select",
      action_id: "noteflare_mapping_snooze",
      placeholder: plain("Snooze"),
      options: [1, 8, 24].map((hours) => ({
        text: optionLabel(`${hours} hour${hours === 1 ? "" : "s"}`),
        value: `${input.linkId}:${hours}`,
      })),
    },
    ...(input.shareEligible
      ? [
          button(
            input.shareActive ? "noteflare_share_view" : "noteflare_share_create",
            input.shareActive ? "View share" : "Create share",
            input.linkId,
          ),
        ]
      : []),
  ];
  return [
    { type: "section", text: { type: "mrkdwn", verbatim: true, text: input.heading.slice(0, 3000) } },
    { type: "section", text: { type: "mrkdwn", verbatim: true, text: input.body.slice(0, 3000) } },
    { type: "context", elements: [{ type: "mrkdwn", verbatim: true, text: `<${input.url}|Open in NoteFlare>` }] },
    { type: "actions", elements: actions },
  ];
}

/** The one reply that tells people their thread is saved, and lets them resolve it. */
export function discussionNotice(input: { title: string; url: string; linkId: string; resolved: boolean }) {
  const page = digestLink(input.url, input.title);
  const text = input.resolved
    ? `This thread is resolved on ${page}. New replies are still saved there.`
    : `Replies in this thread are saved as comments on ${page}. Comments added there appear here too.`;
  return {
    text,
    blocks: [
      { type: "section", text: { type: "mrkdwn", verbatim: true, text } },
      {
        type: "context",
        elements: [plain("Only replies from people who have connected their NoteFlare account are saved.")],
      },
      {
        type: "actions",
        elements: [
          button(
            input.resolved ? "noteflare_thread_reopen" : "noteflare_thread_resolve",
            input.resolved ? "Reopen" : "Resolve",
            input.linkId,
          ),
        ],
      },
    ],
  };
}

export type SlackPageCard = {
  title: string;
  kind: string;
  excerpt: string;
  spaceName: string;
  editorName: string | null;
  updatedAt: number;
  task: { status: TaskStatus; assigneeName: string | null; dueDate: string | null } | null;
};

export const PAGE_KIND_LABELS: Record<string, string> = { document: "Document", table: "Table", diagram: "Diagram" };

/** Slack renders the date in each viewer's own time zone. */
/** A date each reader sees in their own timezone. */
export function slackDate(milliseconds: number, precision: "date" | "time" = "date") {
  return `<!date^${Math.floor(milliseconds / 1000)}^{date_short_pretty}${precision === "time" ? " at {time}" : ""}|${new Date(milliseconds).toISOString().slice(0, 10)}>`;
}

/** The one preview of a NoteFlare page in Slack: link previews, refreshed previews and shared posts. */
export function pageCardBlocks(
  card: SlackPageCard,
  options: { url: string; revoked?: boolean; publicShare?: { referenceId: string; active: boolean } },
) {
  const details = [
    card.task ? "Task" : (PAGE_KIND_LABELS[card.kind] ?? "Page"),
    digestText(card.spaceName, 100),
    ...(card.task
      ? [
          `*${TASK_STATUS_LABELS[card.task.status]}*`,
          card.task.assigneeName ? `Assigned to ${digestText(card.task.assigneeName, 100)}` : "Unassigned",
          ...(card.task.dueDate ? [`Due ${digestText(card.task.dueDate, 20)}`] : []),
        ]
      : []),
    card.editorName
      ? `Edited by ${digestText(card.editorName, 100)} ${slackDate(card.updatedAt)}`
      : `Edited ${slackDate(card.updatedAt)}`,
  ];
  // Someone withdrew this link, so its preview stops showing what the page contains.
  const excerpt = options.revoked ? "" : digestText(card.excerpt.trim(), 300);
  return [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        verbatim: true,
        text: `*${digestLink(options.url, card.title)}*${excerpt ? `\n${excerpt}` : ""}`,
      },
      ...(options.publicShare
        ? {
            accessory: {
              type: "overflow",
              action_id: "noteflare_unfurl_menu",
              options: [
                {
                  text: plain(options.publicShare.active ? "View public share" : "Create public share"),
                  value: `${options.publicShare.active ? "share_view" : "share_create"}:${options.publicShare.referenceId}`,
                },
              ],
            },
          }
        : {}),
    },
    {
      type: "context",
      elements: [
        { type: "mrkdwn", verbatim: true, text: options.revoked ? "Public access was revoked." : details.join(" · ") },
      ],
    },
  ];
}

/** A preview whose page can be shared publicly, with the state of that share. */
export function sharedPageBlocks(
  card: SlackPageCard,
  options: { url: string; pageUrl: string; referenceId: string; share: "active" | "revoked" | "none" },
) {
  const revoked = options.share === "revoked";
  return pageCardBlocks(card, {
    // A revoked link no longer opens. The owner menu returns its replacement privately.
    url: revoked ? options.pageUrl : options.url,
    revoked,
    // Diagrams have previews but no public shares.
    ...(card.kind === "diagram"
      ? {}
      : { publicShare: { referenceId: options.referenceId, active: options.share === "active" } }),
  });
}

/** Introduces a page that a member shared from Slack search. */
export function sharedByBlocks(input: { slackUserId: string; note: string }) {
  return [
    ...(input.note
      ? [{ type: "section", text: { type: "mrkdwn", verbatim: true, text: safeSlackText(input.note) } }]
      : []),
    {
      type: "context",
      elements: [{ type: "mrkdwn", verbatim: true, text: `<@${input.slackUserId}> shared a page from NoteFlare` }],
    },
  ];
}

export function shareModal(input: { id: string; title: string; noteMax: number }) {
  return {
    type: "modal",
    callback_id: "noteflare_share_post",
    private_metadata: input.id,
    title: plain("Share to channel"),
    submit: plain("Share"),
    close: plain("Back"),
    blocks: [
      { type: "section", text: { type: "mrkdwn", verbatim: true, text: `*${digestText(input.title, 300)}*` } },
      {
        type: "input",
        block_id: "channel",
        label: plain("Channel"),
        hint: plain("Everyone in the channel sees the page title and a short preview."),
        element: {
          type: "conversations_select",
          action_id: "value",
          default_to_current_conversation: true,
          filter: { include: ["public", "private"], exclude_external_shared_channels: true, exclude_bot_users: true },
        },
      },
      {
        type: "input",
        block_id: "note",
        optional: true,
        label: plain("Note"),
        element: { type: "plain_text_input", action_id: "value", multiline: true, max_length: input.noteMax },
      },
    ],
  };
}

export function shareStatusModal(text: string) {
  return {
    type: "modal",
    callback_id: "noteflare_share_status",
    title: plain("Share to channel"),
    close: plain("Back"),
    blocks: [{ type: "section", text: { type: "plain_text", text: text.slice(0, 3000) } }],
  };
}

export const SNOOZE_OPTIONS = [
  ["hour", "1 hour"],
  ["tomorrow", "Tomorrow at 9:00"],
  ["monday", "Next Monday at 9:00"],
] as const;

/** The block ID carries the notification, so every control in the message identifies the same one. */
export function personalActionBlocks(
  notificationId: string,
  actions: { reply: boolean; resolve: boolean; done: boolean; snooze: boolean },
) {
  const elements = [
    ...(actions.reply ? [button("noteflare_dm_reply", "Reply", "reply")] : []),
    ...(actions.resolve ? [button("noteflare_dm_resolve", "Resolve", "resolve")] : []),
    ...(actions.done ? [button("noteflare_dm_done", "Mark done", "done")] : []),
    ...(actions.snooze
      ? [
          {
            type: "static_select",
            action_id: "noteflare_dm_snooze",
            placeholder: plain("Snooze"),
            options: SNOOZE_OPTIONS.map(([value, label]) => ({ text: plain(label), value })),
          },
        ]
      : []),
  ];
  return elements.length ? [{ type: "actions", block_id: notificationId, elements }] : [];
}

export const REPLY_MODAL_CALLBACK = "noteflare_dm_reply";

export function replyModal(input: { metadata: string; context: string; excerpt: string; maxLength: number }) {
  const quote = digestText(input.excerpt.trim(), 1500)
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
  return {
    type: "modal",
    callback_id: REPLY_MODAL_CALLBACK,
    private_metadata: input.metadata,
    title: plain("Reply"),
    submit: plain("Send reply"),
    close: plain("Cancel"),
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          verbatim: true,
          text: `${digestText(input.context, 500)}${input.excerpt.trim() ? `\n${quote}` : ""}`,
        },
      },
      {
        type: "input",
        block_id: "reply",
        label: plain("Your reply"),
        hint: plain("Posts as you in the NoteFlare comment thread."),
        element: { type: "plain_text_input", action_id: "value", multiline: true, max_length: input.maxLength },
      },
    ],
  };
}

export function replyStatusModal(text: string) {
  return {
    type: "modal",
    callback_id: "noteflare_dm_status",
    title: plain("Reply"),
    close: plain("Close"),
    blocks: [{ type: "section", text: { type: "plain_text", text: text.slice(0, 3000) } }],
  };
}

export type SearchModalFilters = {
  query: string;
  spaceId?: string;
  tagIds?: string[];
  kind?: string;
  archive?: string;
  offset: number;
};

export function searchModal(
  sessionId: string,
  filters: SearchModalFilters,
  origin: string,
  result?: SearchResponse,
  error?: string,
  revision = 0,
  notice?: string,
) {
  const filterBlocks: unknown[] = [
    {
      type: "input",
      block_id: "query",
      optional: true,
      label: plain("Query"),
      element: { type: "plain_text_input", action_id: "value", max_length: 200, initial_value: filters.query },
    },
    {
      type: "input",
      block_id: "space",
      optional: true,
      label: plain("Space"),
      element: {
        type: "external_select",
        action_id: "value",
        min_query_length: 0,
        placeholder: plain("Any accessible space"),
        ...(filters.spaceId ? { initial_option: { text: optionLabel(filters.spaceId), value: filters.spaceId } } : {}),
      },
    },
    {
      type: "input",
      block_id: "tags",
      optional: true,
      label: plain("Tags"),
      element: {
        type: "multi_external_select",
        action_id: "value",
        min_query_length: 0,
        max_selected_items: 20,
        placeholder: plain("Any tag"),
        ...(filters.tagIds?.length
          ? { initial_options: filters.tagIds.map((id) => ({ text: optionLabel(id), value: id })) }
          : {}),
      },
    },
    {
      type: "input",
      block_id: "kind",
      optional: true,
      label: plain("Page kind"),
      element: {
        type: "static_select",
        action_id: "value",
        placeholder: plain("Any kind"),
        options: ["document", "table", "diagram"].map((kind) => ({ text: optionLabel(kind), value: kind })),
        ...(filters.kind ? { initial_option: { text: optionLabel(filters.kind), value: filters.kind } } : {}),
      },
    },
    {
      type: "input",
      block_id: "archive",
      optional: true,
      label: plain("Archive state"),
      element: {
        type: "static_select",
        action_id: "value",
        placeholder: plain("Active"),
        options: ["active", "archived", "all"].map((archive) => ({ text: optionLabel(archive), value: archive })),
        ...(filters.archive ? { initial_option: { text: optionLabel(filters.archive), value: filters.archive } } : {}),
      },
    },
    { type: "actions", block_id: "search_action", elements: [button("noteflare_search_run", "Search", sessionId)] },
  ];
  const resultBlocks: unknown[] = error
    ? [{ type: "section", text: { type: "mrkdwn", text: safeSlackText(error, 300) } }]
    : result
      ? result.results.length
        ? result.results.map((item) => ({
            type: "section",
            text: {
              type: "mrkdwn",
              verbatim: true,
              text: `*<${origin}/?page=${encodeURIComponent(item.page.id)}|${safeSlackText(item.page.title, 180)}>* · ${safeSlackText(item.space.name, 100)}\n${safeSlackText(item.snippet.text, 240)}`,
            },
            ...(item.page.archivedAt === null
              ? { accessory: button("noteflare_share_open", "Share", item.page.id) }
              : {}),
          }))
        : [{ type: "section", text: { type: "plain_text", text: "No accessible pages matched." } }]
      : [
          {
            type: "section",
            text: {
              type: "plain_text",
              text: "Searching… If results do not load, close this modal and reopen /notes.",
            },
          },
        ];
  const nav =
    result && (filters.offset > 0 || result.hasMore)
      ? [
          {
            type: "actions",
            block_id: "search_navigation",
            elements: [
              ...(filters.offset > 0 ? [button("noteflare_search_previous", "Previous", sessionId)] : []),
              ...(result.hasMore ? [button("noteflare_search_next", "Next", sessionId)] : []),
            ],
          },
        ]
      : [];
  return {
    type: "modal",
    callback_id: "noteflare_search",
    private_metadata: `${sessionId}:${revision}`,
    title: plain("Search NoteFlare"),
    close: plain("Close"),
    submit: plain("Done"),
    blocks: [
      ...filterBlocks,
      ...(notice ? [{ type: "context", elements: [plain(notice)] }] : []),
      ...resultBlocks,
      ...nav,
    ],
  };
}

export function homeView(input: {
  tasks?: Task[];
  notifications?: Notification[];
  sessionId: string;
  mentions: Array<{
    page: { id: string; title: string };
    excerpt: string;
    unread: boolean;
    actorName: string | null;
    spaceName: string;
  }>;
  firstPage: boolean;
  nextCursor: MentionCursor | null;
  origin: string;
  unavailable?: boolean;
}) {
  if (input.unavailable)
    return {
      type: "home",
      private_metadata: input.sessionId,
      blocks: [
        {
          type: "section",
          text: {
            type: "plain_text",
            text: "Your NoteFlare inbox is unavailable. Connect your account in NoteFlare Settings.",
          },
        },
      ],
    };
  const blocks: unknown[] = [
    { type: "header", text: plain("Inbox") },
    {
      type: "actions",
      elements: [
        button("noteflare_my_tasks", "My Tasks", "first"),
        button("noteflare_compose_page", "Create page", input.sessionId),
        button("noteflare_compose_task", "Create task", input.sessionId),
      ],
    },
  ];
  for (const item of input.notifications ?? [])
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        verbatim: true,
        text: `${item.readAt ? "" : "*● Unread* · "}${safeSlackText(item.actor?.name ?? "A collaborator", 80)} · ${safeSlackText(item.eventType.replaceAll("_", " "), 50)}
<${input.origin}/?page=${encodeURIComponent(item.page.id)}|${safeSlackText(item.page.title, 160)}>`,
      },
    });
  blocks.push({ type: "section", text: { type: "mrkdwn", text: "*Pages mentioning you*" } });
  for (const item of input.mentions) {
    const url = `${input.origin}/?page=${encodeURIComponent(item.page.id)}`;
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        verbatim: true,
        text: `${item.unread ? "*● Unread* · " : ""}${safeSlackText(item.actorName ?? "A collaborator", 100)} mentioned you in *<${url}|${safeSlackText(item.page.title, 150)}>* · ${safeSlackText(item.spaceName, 100)}\n${safeSlackText(item.excerpt, 250)}`,
      },
    });
  }
  if (!input.mentions.length)
    blocks.push({ type: "section", text: { type: "plain_text", text: "No accessible mentions on this page." } });
  blocks.push({
    type: "actions",
    elements: [
      ...(!input.firstPage ? [button("noteflare_home_previous", "Previous", input.sessionId)] : []),
      ...(input.nextCursor ? [button("noteflare_home_next", "Next", input.sessionId)] : []),
      button("noteflare_home_read", "Mark inbox read", input.sessionId),
    ],
  });
  blocks.push({ type: "header", text: plain("My Tasks") });
  for (const task of input.tasks ?? [])
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        verbatim: true,
        text: `<${input.origin}/?page=${encodeURIComponent(task.detailPageId)}|${safeSlackText(task.title, 160)}> · ${TASK_STATUS_LABELS[task.status]}${task.dueDate ? ` · ${task.dueDate}` : ""}`,
      },
      ...(task.editable ? { accessory: button("noteflare_edit_task", "Edit task", task.id) } : {}),
    });
  if (!input.tasks?.length) blocks.push({ type: "section", text: { type: "plain_text", text: "No assigned tasks." } });
  return { type: "home", private_metadata: input.sessionId, blocks };
}

export function digestLink(href: string, label: string) {
  const url = href.replaceAll("&", "&amp;").replaceAll("<", "%3C").replaceAll(">", "%3E").replaceAll("|", "%7C");
  return `<${url}|${digestText(label, 120)}>`;
}
