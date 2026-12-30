import { z } from "zod";
import { ID_PATTERN, PAGE_TITLE_MAX } from "./validation.ts";
import { TABLE_COLUMN_TYPES } from "./table-column-types.ts";
import type { NotificationEventType } from "./types.ts";

export const PLUGIN_UI_URI = "ui://noteflare/v1/editor.html";
export const PLUGIN_DIAGRAM_UI_URI = "ui://noteflare/v1/diagram.html";
export const MCP_MAX_REQUEST_BYTES = 64 * 1024;
export const PLUGIN_CONTEXT_MAX_CHARS = 8_000;
export const MENTION_SEARCH_TOOL = "search_noteflare_mentions";
export const TABLE_COLUMNS_TOOL = "list_noteflare_table_columns";
export const PREPARE_SIDEBAR_SAVE = "prepare_noteflare_save";
export const SIDEBAR_SAVE_STATUS = "get_noteflare_save_status";
export const PLUGIN_TABLE_MAX_COLUMN_SELECTION = 200;

export function isModelTool(name: string) {
  return ![MENTION_SEARCH_TOOL, TABLE_COLUMNS_TOOL, PREPARE_SIDEBAR_SAVE, SIDEBAR_SAVE_STATUS].includes(name);
}

const chatgptLinks = z.object({ web: z.url(), desktop: z.url(), ios: z.url() });
const pageIdentity = { id: z.string(), title: z.string(), url: z.url(), chatgptLinks: chatgptLinks.optional() };
const pluginSourceSchema = z.object({
  ...pageIdentity,
  kind: z.enum(["diagram", "table"]),
  spaceId: z.string().optional(),
});
const writeAccessSchema = z.object({
  markdownWritesEnabled: z.boolean(),
  connector: z.object({
    direct: z.boolean(),
    sidebarReview: z.boolean(),
    conversationReview: z.boolean(),
  }),
});
export const pluginFileInputSchema = z.object({
  file: z.object({ name: z.string().min(1).max(255), resourceUri: z.string().min(1).max(4096) }),
});
export type PluginSource = z.infer<typeof pluginSourceSchema>;
export const documentResultSchema = z.object({
  ...pageIdentity,
  revision: z.number().int().nonnegative(),
  contentEpoch: z.number().int().nonnegative(),
  spaceId: z.string(),
  parentId: z.string().nullable(),
  markdown: z.string(),
  truncated: z.boolean(),
  unknownBlockIds: z.array(z.string()),
  canEdit: z.boolean(),
  writeAccess: writeAccessSchema.extend({ memberCanEdit: z.boolean(), locked: z.boolean() }).optional(),
  offset: z.number().int().nonnegative().optional(),
  nextOffset: z.number().int().nonnegative().nullable().optional(),
  textLength: z.number().int().nonnegative().optional(),
  complete: z.boolean().optional(),
  sequence: z.number().int().nonnegative().optional(),
  nextCursor: z.string().nullable().optional(),
});
export type PluginDocument = z.infer<typeof documentResultSchema>;

export const pageMutationResultSchema = z.object({
  ...pageIdentity,
  revision: z.number().int().nonnegative(),
  operationId: z.string(),
});
const commentResultSchema = z.object({
  threadId: z.string(),
  commentId: z.string(),
  pageId: z.string(),
  url: z.string().url(),
});
export const searchResultSchema = z.object({
  pages: z.array(
    z.object({
      ...pageIdentity,
      kind: z.enum(["document", "diagram", "table"]),
      spaceId: z.string().optional(),
      snippet: z.string(),
      spaceName: z.string().optional(),
      updatedAt: z.number().optional(),
      breadcrumbs: z.array(z.object({ id: z.string(), title: z.string() })).optional(),
      breadcrumbsTruncated: z.boolean().optional(),
      contributorLastEditedAt: z.number().optional(),
    }),
  ),
  nextCursor: z.string().nullable(),
  contributor: z.object({ id: z.string(), name: z.string(), historySince: z.number().nullable() }).optional(),
});
export type PluginSearch = z.infer<typeof searchResultSchema>;

export const spacesResultSchema = z.object({
  workspace: z.object({ id: z.string(), name: z.string() }),
  scopes: z.array(z.string()),
  writeAccess: writeAccessSchema.optional(),
  spaces: z.array(
    z.object({ id: z.string(), name: z.string(), canEdit: z.boolean(), memberCanCreate: z.boolean().optional() }),
  ),
});
export type PluginSpaces = z.infer<typeof spacesResultSchema>;
export const pagesResultSchema = z.object({
  pages: z.array(
    z.object({
      ...pageIdentity,
      kind: z.enum(["document", "diagram", "table"]),
      parentId: z.string().nullable(),
      spaceId: z.string(),
      canEdit: z.boolean(),
    }),
  ),
  nextCursor: z.string().nullable(),
});
export type PluginPages = z.infer<typeof pagesResultSchema>;
export const openResultSchema = z.object({
  workspace: z.object({ id: z.string(), name: z.string() }),
  initialPageId: z.string().nullable(),
  linkedPage: pluginSourceSchema.nullable(),
});

const deletionOption = { allow_deleting_content: z.boolean().optional() };
const markdownCommandSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("replace_content"),
    replace_content: z.object({ new_str: z.string(), ...deletionOption }),
  }),
  z.object({
    type: z.literal("update_content"),
    update_content: z.object({
      content_updates: z
        .array(
          z.object({
            old_str: z.string().min(1),
            new_str: z.string(),
            replace_all_matches: z.boolean().optional(),
          }),
        )
        .min(1)
        .max(100),
      replace_all_matches: z.boolean().optional(),
      ...deletionOption,
    }),
  }),
  z.object({
    type: z.literal("insert_content"),
    insert_content: z.object({
      content: z.string(),
      after: z.string().min(1).optional(),
      position: z.object({ type: z.enum(["start", "end"]) }).optional(),
      ...deletionOption,
    }),
  }),
  z.object({
    type: z.literal("replace_content_range"),
    replace_content_range: z.object({ content_range: z.string().min(1), content: z.string(), ...deletionOption }),
  }),
]);

const OPERATION_ID = /^[A-Za-z0-9:_-]{1,128}$/;
// March 1973 in milliseconds, or the year 5138 in seconds: any current Unix time in seconds falls below it.
const EARLIEST_MILLISECONDS = 100_000_000_000;
const createPageInput = z.object({
  space_id: z.string().regex(ID_PATTERN),
  parent_id: z.string().regex(ID_PATTERN).nullable().optional(),
  title: z.string().trim().min(1).max(PAGE_TITLE_MAX),
  markdown: z.string().max(64_000),
  operation_id: z.string().regex(OPERATION_ID),
});
const guardedUpdateFields = {
  page_id: z.string().regex(ID_PATTERN),
  operation_id: z.string().regex(OPERATION_ID),
  expected_revision: z.number().int().nonnegative(),
  expected_content_epoch: z.number().int().nonnegative(),
};
const sidebarSaveInput = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("create"), input: createPageInput }),
  z.object({
    kind: z.literal("update"),
    input: z.object({
      ...guardedUpdateFields,
      command: z.object({
        type: z.literal("replace_content"),
        replace_content: z.object({ new_str: z.string().max(64_000) }),
      }),
    }),
  }),
]);
export type SidebarSaveInput = z.infer<typeof sidebarSaveInput>;
const reviewedSaveResult = z.object({
  approvalId: z.uuid(),
  reviewUrl: z.url(),
  expiresAt: z.number().int(),
});
const reviewedSaveStatus = {
  inputSchema: z.object({ approval_id: z.uuid() }),
  outputSchema: z.object({
    state: z.enum(["pending", "approved", "declined", "expired", "failed", "saved"]),
    receipt: pageMutationResultSchema.optional(),
    errorCode: z.string().optional(),
  }),
};
const typedCells = z.record(
  z.string(),
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(z.string()),
    z.object({ __err: z.string(), msg: z.string(), v: z.literal(1) }),
  ]),
);
const diagramLink = z.object({ id: z.string(), label: z.string() });
const diagramEntity = z.discriminatedUnion("entity", [
  z.object({
    entity: z.literal("node"),
    id: z.string(),
    type: z.string(),
    label: z.string(),
    notes: z.string(),
    parentId: z.string().nullable(),
    references: z.array(diagramLink),
    mentions: z.array(diagramLink),
  }),
  z.object({
    entity: z.literal("edge"),
    id: z.string(),
    source: z.string(),
    target: z.string(),
    label: z.string(),
    arrow: z.boolean(),
  }),
]);
const snapshotIdentity = {
  ...pageIdentity,
  revision: z.number().int().nonnegative(),
  contentEpoch: z.number().int().nonnegative(),
  complete: z.boolean(),
  nextCursor: z.string().nullable(),
};
const notificationEvent = z.enum([
  "mention",
  "reply",
  "thread_resolved",
  "thread_reopened",
  "page_edit",
  "reminder",
  "task_assigned",
] as const satisfies readonly NotificationEventType[]);
export const notificationsResultSchema = z.object({
  notifications: z.array(
    z.object({
      id: z.string(),
      event: notificationEvent,
      createdAt: z.iso.datetime(),
      read: z.boolean(),
      actor: z.object({ id: z.string(), name: z.string() }).nullable(),
      page: z.object(pageIdentity),
      space: z.object({ id: z.string(), name: z.string() }),
      threadId: z.string().nullable(),
      commentId: z.string().nullable(),
      excerpt: z.string().nullable(),
    }),
  ),
  unreadCount: z.number().int().nonnegative(),
  nextOffset: z.number().int().nonnegative().nullable(),
});
export const pluginToolContracts = {
  [MENTION_SEARCH_TOOL]: {
    description: "Find accessible NoteFlare pages by title for the chat composer.",
    inputSchema: z.object({ query: z.string().trim().max(100) }),
    outputSchema: z.object({
      items: z.array(
        z.object({
          type: z.literal("resource_link"),
          uri: z.string(),
          name: z.string(),
          title: z.string(),
          mimeType: z.literal("application/json"),
        }),
      ),
    }),
  },
  [TABLE_COLUMNS_TOOL]: {
    description: "List column names and IDs for the NoteFlare table preview.",
    inputSchema: z.object({ page_id: z.string().regex(ID_PATTERN), cursor: z.string().max(2048).optional() }),
    outputSchema: z.object({
      id: z.string(),
      revision: z.number().int().nonnegative(),
      contentEpoch: z.number().int().nonnegative(),
      columns: z.array(z.object({ id: z.string(), name: z.string() })),
      nextCursor: z.string().nullable(),
    }),
  },
  fetch_table: {
    description:
      "Read typed table schema and rows, with an optional text filter or column subset. Follow nextCursor with identical arguments until complete; restart if the revision changes. Select values are option IDs from the schema. Attachment bytes and editor leases are excluded. Tables are read-only through this tool.",
    inputSchema: z.object({
      page_id: z.string().regex(ID_PATTERN),
      filter: z.string().max(200).optional(),
      column_ids: z.array(z.string().regex(ID_PATTERN)).min(1).max(PLUGIN_TABLE_MAX_COLUMN_SELECTION).optional(),
      cursor: z.string().max(2048).optional(),
    }),
    outputSchema: z.object({
      ...snapshotIdentity,
      filter: z.string(),
      totalRows: z.number().int().nonnegative(),
      columns: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          type: z.enum(TABLE_COLUMN_TYPES),
          position: z.number(),
          options: z.array(z.object({ id: z.string(), label: z.string(), position: z.number() })),
        }),
      ),
      rows: z.array(z.object({ id: z.string(), position: z.number(), cells: typedCells })),
    }),
  },
  fetch_diagram: {
    description:
      "Read diagram nodes and edges as text and relationships. Follow nextCursor with identical arguments until complete; restart if the revision, sequence, or epoch changes. References are metadata, not permission to fetch their targets. Image bytes are excluded. Diagrams are read-only through this tool.",
    inputSchema: z.object({ page_id: z.string().regex(ID_PATTERN), cursor: z.string().max(2048).optional() }),
    outputSchema: z.object({
      ...snapshotIdentity,
      sequence: z.number().int().nonnegative(),
      totalNodes: z.number().int().nonnegative(),
      totalEdges: z.number().int().nonnegative(),
      items: z.array(diagramEntity),
    }),
  },
  search_pages: {
    description:
      "Find readable pages by title or content. Omit query to list recent pages. In recent mode, contributor can be a workspace member ID or exact name and updated_since then filters that person's recorded edit time. Use identical filters and sort with nextCursor.",
    inputSchema: z.object({
      query: z.string().trim().max(200).optional(),
      space_id: z.string().regex(ID_PATTERN).optional(),
      kind: z.enum(["document", "diagram", "table"]).optional(),
      updated_since: z
        .union([
          z.iso.datetime({ offset: true }),
          z.number().int().min(EARLIEST_MILLISECONDS, "Use Unix time in milliseconds, not seconds."),
        ])
        .describe("ISO 8601 timestamp with a UTC offset, or Unix time in milliseconds (not seconds).")
        .optional(),
      sort: z.enum(["relevance", "recent"]).optional(),
      contributor: z.string().trim().min(1).max(255).optional(),
      cursor: z.string().max(2048).optional(),
    }),
    outputSchema: searchResultSchema,
  },
  fetch_page: {
    description:
      "Read a document as paginated Markdown. Follow nextCursor with the same page and limit until complete. Restart if the source changes. Use revision and contentEpoch for writes; fetch_table or fetch_diagram reads other page types.",
    inputSchema: z.object({
      page_id: z.string().regex(ID_PATTERN),
      offset: z.number().int().nonnegative().optional(),
      limit: z.number().int().min(2).max(32_000).optional(),
      cursor: z.string().max(2048).optional(),
      expected_revision: z.number().int().nonnegative().optional(),
      expected_content_epoch: z.number().int().nonnegative().optional(),
      expected_sequence: z.number().int().nonnegative().optional(),
    }),
    outputSchema: documentResultSchema,
  },
  list_spaces: {
    description:
      "Find accessible spaces and destinations. Use memberCanCreate and writeAccess to distinguish member permissions, connector review options, and the installation's write setting.",
    inputSchema: z.object({}),
    outputSchema: spacesResultSchema,
  },
  list_pages: {
    description:
      "List up to 50 children in an accessible space. Omit parent_id to list roots; use nextCursor for more pages.",
    inputSchema: z.object({
      space_id: z.string().regex(ID_PATTERN),
      parent_id: z.string().regex(ID_PATTERN).optional(),
      cursor: z.string().max(512).optional(),
    }),
    outputSchema: pagesResultSchema,
  },
  open_noteflare: {
    description:
      "Open the NoteFlare document browser and Markdown editor. Optionally pass a page ID from search or navigation. Data tools remain useful without this UI.",
    inputSchema: z.object({ page_id: z.string().regex(ID_PATTERN).optional() }),
    outputSchema: openResultSchema,
  },
  create_comment: {
    description: "Post a comment as the connected member. Reuse operation_id and identical arguments when retrying.",
    inputSchema: z.object({
      page_id: z.string().regex(ID_PATTERN),
      body: z.string().trim().min(1).max(16_000),
      block_id: z.string().regex(ID_PATTERN).optional(),
      operation_id: z.string().regex(OPERATION_ID),
    }),
    outputSchema: commentResultSchema,
  },
  create_page: {
    description:
      "Create a Markdown document in a writable space discovered with list_spaces. Reuse operation_id and identical arguments when retrying.",
    inputSchema: createPageInput,
    outputSchema: pageMutationResultSchema,
  },
  [PREPARE_SIDEBAR_SAVE]: {
    description: "Prepare a sidebar save for the member to review and approve in NoteFlare.",
    inputSchema: z.object({ change: sidebarSaveInput }),
    outputSchema: reviewedSaveResult,
  },
  [SIDEBAR_SAVE_STATUS]: {
    description: "Check the outcome of a sidebar save after the member reviews it in NoteFlare.",
    ...reviewedSaveStatus,
  },
  propose_create_page: {
    description:
      "Propose a new Markdown document for signed-in review in NoteFlare. Use an explicit space and parent (null for the space root). Share reviewUrl and reuse the same operation_id and arguments if preparation is uncertain. A proposal that expired, was declined, or failed needs a new operation_id.",
    inputSchema: createPageInput,
    outputSchema: reviewedSaveResult,
  },
  propose_append_page: {
    description:
      "Propose Markdown to append to a document for signed-in review in NoteFlare. Pass revision and contentEpoch from fetch_page. Share reviewUrl and reuse the same operation_id and arguments if preparation is uncertain. A proposal that expired, was declined, or failed needs a new operation_id.",
    inputSchema: z.object({ ...guardedUpdateFields, markdown: z.string().min(1).max(64_000) }),
    outputSchema: reviewedSaveResult,
  },
  get_operation_status: {
    description:
      "Check a conversation save proposal by approval ID. After the user approves the review, return the URL in the saved receipt. Checking status never submits a write.",
    ...reviewedSaveStatus,
  },
  list_notifications: {
    description:
      "List the connected member's NoteFlare inbox, newest first: mentions, replies, resolved threads, page edits, reminders and task assignments on pages they can still read. Archived notifications are excluded. Follow nextOffset for more.",
    inputSchema: z.object({
      unread_only: z.boolean().optional(),
      limit: z.number().int().min(1).max(100).optional(),
      offset: z.number().int().nonnegative().max(10_000).optional(),
    }),
    outputSchema: notificationsResultSchema,
  },
  update_notifications: {
    description:
      "Mark notifications from list_notifications as read, or archive them. Only the connected member's notifications on pages they can still read change; other IDs are ignored.",
    inputSchema: z.object({
      ids: z.array(z.string().regex(ID_PATTERN)).min(1).max(100),
      action: z.enum(["read", "archive"]),
    }),
    outputSchema: z.object({
      action: z.enum(["read", "archive"]),
      ids: z.array(z.string()),
      unreadCount: z.number().int().nonnegative(),
    }),
  },
  update_page: {
    description:
      "Apply a Markdown command to a writable document. Read it first and pass expected_revision and expected_content_epoch together to prevent stale edits. Reuse operation_id and identical arguments when retrying.",
    inputSchema: z
      .object({
        page_id: z.string().regex(ID_PATTERN),
        command: markdownCommandSchema,
        operation_id: z.string().regex(OPERATION_ID),
        expected_revision: z.number().int().nonnegative().optional(),
        expected_content_epoch: z.number().int().nonnegative().optional(),
      })
      .refine(
        (input) => (input.expected_revision === undefined) === (input.expected_content_epoch === undefined),
        "Provide both expected_revision and expected_content_epoch.",
      ),
    outputSchema: pageMutationResultSchema,
  },
};

export type PluginTable = z.infer<typeof pluginToolContracts.fetch_table.outputSchema>;
export type PluginDiagram = z.infer<typeof pluginToolContracts.fetch_diagram.outputSchema>;
