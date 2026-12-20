import { z } from "zod";
import type { App } from "@modelcontextprotocol/ext-apps";
import {
  pluginModelContext,
  type AttachmentResult,
  type ContextPage,
  type ContextStatusListener,
  type SourceAttachment,
} from "./model-context";
import {
  MCP_MAX_REQUEST_BYTES,
  PREPARE_LIVE_EDITOR,
  PREPARE_SIDEBAR_SAVE,
  SIDEBAR_SAVE_STATUS,
  TABLE_COLUMNS_TOOL,
  documentResultSchema,
  openResultSchema,
  pluginToolContracts,
  pageMutationResultSchema,
  pagesResultSchema,
  searchResultSchema,
  spacesResultSchema,
  type PluginDocument,
  type PluginDiagram,
  type PluginTable,
  type PluginPages,
  type PluginSearch,
  type PluginSpaces,
  type SidebarSaveInput,
} from "../shared/plugin-contracts";

export type CreateInput = {
  space_id: string;
  parent_id?: string;
  title: string;
  markdown: string;
  operation_id: string;
};
export type SaveInput = {
  page_id: string;
  expected_revision: number;
  expected_content_epoch: number;
  operation_id: string;
  command: { type: "replace_content"; replace_content: { new_str: string } };
};
export interface PluginApi {
  spaces(): Promise<
    PluginSpaces & {
      openReviews?: Array<{ id: string; pageId: string | null; epoch: number | null; reviewUrl?: string | undefined }>;
    }
  >;
  pages(space: string, parent?: string, cursor?: string): Promise<PluginPages>;
  search(query: string, cursor?: string): Promise<PluginSearch>;
  document(id: string): Promise<PluginDocument>;
  prepareLiveEditor(pageId: string, challenge: string): Promise<{ id: string }>;
  resolve(id: string): Promise<z.infer<typeof openResultSchema>>;
  table(id: string, filter: string, cursor?: string, columnIds?: string[]): Promise<PluginTable>;
  tableColumns(
    id: string,
    cursor?: string,
  ): Promise<z.infer<(typeof pluginToolContracts)[typeof TABLE_COLUMNS_TOOL]["outputSchema"]>>;
  diagram(id: string, cursor?: string): Promise<PluginDiagram>;
  create(input: CreateInput): Promise<z.infer<typeof pageMutationResultSchema>>;
  save(input: SaveInput): Promise<z.infer<typeof pageMutationResultSchema>>;
  prepareSidebarSave(
    change: SidebarSaveInput,
  ): Promise<z.infer<(typeof pluginToolContracts)[typeof PREPARE_SIDEBAR_SAVE]["outputSchema"]>>;
  sidebarSaveStatus(
    approvalId: string,
  ): Promise<z.infer<(typeof pluginToolContracts)[typeof SIDEBAR_SAVE_STATUS]["outputSchema"]>>;
  context(page: ContextPage | null, selectedText?: string, onStatus?: ContextStatusListener): Promise<void>;
  canAttach(): boolean;
  attach(items: SourceAttachment[]): Promise<AttachmentResult>;
  link(url: string): Promise<void>;
}
export class PluginToolError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly retryable: boolean,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "PluginToolError";
  }
}

export function requestFits(name: string, args: unknown) {
  // Leave room for the host's protocol metadata as well as the JSON-RPC envelope.
  return (
    new TextEncoder().encode(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    ).length <=
    MCP_MAX_REQUEST_BYTES - 2048
  );
}

export function pluginApi(app: App): PluginApi {
  const modelContext = pluginModelContext(app);
  app.addEventListener("hostcontextchanged", (context) => {
    if (Object.hasOwn(context, "openai/modelContext")) modelContext.changed(context["openai/modelContext"]);
  });
  modelContext.restore(app.getHostContext()?.["openai/modelContext"]);
  async function call<T>(
    name: string,
    args: Record<string, unknown>,
    schema: z.ZodType<T>,
    metadata?: (meta: unknown) => void,
  ): Promise<T> {
    if (!requestFits(name, args))
      throw new PluginToolError(
        "This document is too large to save here. Open it in NoteFlare.",
        "request_too_large",
        false,
      );
    const response = await app.callServerTool({ name, arguments: args });
    if (response.isError) {
      const error = z
        .object({ error: z.object({ code: z.string(), retryable: z.boolean() }) })
        .safeParse(response.structuredContent);
      const message = response.content.find((item) => item.type === "text");
      throw new PluginToolError(
        message?.type === "text" ? message.text : "NoteFlare could not complete this request.",
        error.success ? error.data.error.code : "tool_failed",
        error.success && error.data.error.retryable,
      );
    }
    const { _meta: toolMetadata } = response;
    metadata?.(toolMetadata);
    return schema.parse(response.structuredContent);
  }
  async function document(page_id: string): Promise<PluginDocument> {
    const first = await call("fetch_page", { page_id }, documentResultSchema);
    if (first.complete === undefined || first.complete) return first;
    const parts = [first.markdown];
    let current = first;
    // Bound host requests as well as local memory. An incomplete snapshot stays read-only.
    for (let count = 0; count < 1024 && current.nextCursor; count++) {
      const next = await call("fetch_page", { page_id, cursor: current.nextCursor }, documentResultSchema);
      if (
        next.revision !== first.revision ||
        next.contentEpoch !== first.contentEpoch ||
        next.sequence !== first.sequence ||
        next.offset !== current.nextOffset ||
        next.textLength !== first.textLength ||
        next.markdown.length === 0
      ) {
        throw new PluginToolError("The document changed while reading. Open it again.", "source_changed", true);
      }
      parts.push(next.markdown);
      current = next;
      if (next.complete) {
        const markdown = parts.join("");
        if (markdown.length !== first.textLength) break;
        return { ...first, markdown, complete: true, truncated: false, nextCursor: null, nextOffset: null };
      }
      if (parts.reduce((length, part) => length + part.length, 0) > 16 * 1024 * 1024) break;
    }
    return { ...first, canEdit: false, complete: false, truncated: true };
  }
  return {
    spaces: async () => {
      const schema = z.object({
        "noteflare/openReviews": z
          .array(
            z.object({
              id: z.uuid(),
              pageId: z.string().nullable(),
              epoch: z.number().int().nullable(),
              reviewUrl: z.httpUrl().optional(),
            }),
          )
          .max(10),
      });
      let openReviews: z.infer<typeof schema>["noteflare/openReviews"] = [];
      const spaces = await call("list_spaces", {}, spacesResultSchema, (meta) => {
        openReviews = schema.safeParse(meta).data?.["noteflare/openReviews"] ?? [];
      });
      return openReviews.length ? { ...spaces, openReviews } : spaces;
    },
    pages: (space_id, parent_id, cursor) =>
      call(
        "list_pages",
        { space_id, ...(parent_id ? { parent_id } : {}), ...(cursor ? { cursor } : {}) },
        pagesResultSchema,
      ),
    search: (query, cursor) => call("search_pages", { query, ...(cursor ? { cursor } : {}) }, searchResultSchema),
    document,
    prepareLiveEditor: (page_id, challenge) =>
      call(PREPARE_LIVE_EDITOR, { page_id, challenge }, pluginToolContracts[PREPARE_LIVE_EDITOR].outputSchema),
    resolve: (page_id) => call("open_noteflare", { page_id }, openResultSchema),
    table: (page_id, filter, cursor, column_ids) =>
      call(
        "fetch_table",
        { page_id, filter, ...(cursor ? { cursor } : {}), ...(column_ids ? { column_ids } : {}) },
        pluginToolContracts.fetch_table.outputSchema,
      ),
    tableColumns: (page_id, cursor) =>
      call(
        TABLE_COLUMNS_TOOL,
        { page_id, ...(cursor ? { cursor } : {}) },
        pluginToolContracts[TABLE_COLUMNS_TOOL].outputSchema,
      ),
    diagram: (page_id, cursor) =>
      call("fetch_diagram", { page_id, ...(cursor ? { cursor } : {}) }, pluginToolContracts.fetch_diagram.outputSchema),
    create: (input) => call("create_page", input, pageMutationResultSchema),
    save: (input) => call("update_page", input, pageMutationResultSchema),
    prepareSidebarSave: (change) =>
      call(PREPARE_SIDEBAR_SAVE, { change }, pluginToolContracts[PREPARE_SIDEBAR_SAVE].outputSchema),
    sidebarSaveStatus: (approval_id) =>
      call(SIDEBAR_SAVE_STATUS, { approval_id }, pluginToolContracts[SIDEBAR_SAVE_STATUS].outputSchema),
    context: modelContext.update,
    canAttach: () => {
      const capabilities = app.getHostCapabilities();
      return Boolean(capabilities?.experimental?.["openai/modelContext"] && capabilities.updateModelContext);
    },
    attach: modelContext.attach,
    link: async (url) => {
      if (!/^https?:\/\//i.test(url)) return;
      const response = await app.openLink({ url });
      if (response.isError) throw new Error("The link could not be opened.");
    },
  };
}
