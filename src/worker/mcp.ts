import {
  openSidebarReviews,
  receiptFor,
  resolveSidebarSaveStatus,
  type SidebarSaveStatus,
} from "./sidebar-save-status";
import { backgroundUsage } from "./usage";
import {
  createMcpHandler,
  McpServer,
  MissingRequiredClientCapabilityError,
  ResourceNotFoundError,
  ResourceTemplate,
  type ClientCapabilities,
} from "@modelcontextprotocol/server";
import { getUiCapability, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { generateJitteredKeyBetween } from "fractional-indexing-jittered";
import { z } from "zod";
import { commentBlockInternalId, createCommentThread, protectedCommentBlockIds, type CommentPage } from "./comments";
import { findDocumentBlock } from "../shared/notion-blocks";
import { projectNotionMarkdown, notionMarkdownWindow } from "../shared/notion-markdown";
import { seal, unseal } from "./ai-auth";
import { MarkdownWriteError, parseWritableMarkdown } from "../shared/notion-markdown-write";
import { markdownMutations } from "../shared/notion-markdown-mutations";
import { parseMarkdownCommand } from "../shared/notion-markdown-commands";
import type { DocumentContentEnvelope } from "../shared/types";
import type { Env } from "./env";
import { HttpError, sha256 } from "./http";
import {
  MCP_DISCOVERY_SCOPES,
  MCP_PROPOSAL_SCOPES,
  MCP_SIDEBAR_SCOPES,
  mcpAccess,
  mcpBearerChallenge,
  mcpTokenGrantScopes,
  reviewGrantForMember,
  type McpAccess,
  type McpScope,
} from "./oauth";
import { requireMember } from "./auth";
import { escapeHtml } from "./html";
import {
  decideSidebarSave,
  finishSidebarSave,
  openSidebarDraft,
  readSidebarSave,
  SIDEBAR_REVIEW_PATH,
  storeSidebarSave,
  type ReviewChannel,
  type ReviewedSaveInput,
  type SidebarSave,
} from "./mcp-sidebar-saves";
import { correlationHeaders, logger } from "./observability";
import {
  editableSpaceForMember,
  effectiveSpaceRole,
  pageForMember,
  requirePageEditor,
  requirePageUnlocked,
  sidebarHiddenPageIds,
  spaceForMember,
  spacesForMember,
  type PageRow,
} from "./page-access";
import { pageStateSql } from "./page-visibility";
import { permitsContentChange } from "./page-lock";
import { pageJson } from "./page-row";
import { searchTitles } from "./search";
import { searchMcpPages, type McpSearchInput } from "./mcp-search";
import { broadcastWorkspaceEvent } from "./workspace-events";
import { sweepOutbox } from "./jobs";
import { deleteR2Prefix } from "./r2";
import { consumeFixedWindow } from "./rate-limit";
import { sourceRateLimitKey } from "./source-rate-limit";
import { refreshPageSearchV2Statements } from "./search-index";
import { webhookEventStatements } from "./webhooks";
import {
  MCP_MAX_REQUEST_BYTES,
  MENTION_SEARCH_TOOL,
  PLUGIN_DIAGRAM_UI_URI,
  PLUGIN_UI_URI,
  PREPARE_SIDEBAR_SAVE,
  SIDEBAR_SAVE_STATUS,
  TABLE_COLUMNS_TOOL,
  isModelTool,
  notificationsResultSchema,
  pluginFileInputSchema,
  pluginToolContracts,
} from "../shared/plugin-contracts";
import { listNotifications, markNotifications } from "./notifications";
import { DIAGRAM_PREVIEW_EXTENSION } from "../shared/export-format";
import { ID_PATTERN } from "../shared/validation";
import { fetchTableSource, fetchDiagramSource, listTableSourceColumns, readRoomContent } from "./ai-sources";

const MAX_MCP_BODY = MCP_MAX_REQUEST_BYTES;
const RECEIPT_TTL_MS = 30 * 24 * 60 * 60_000;
const STAGED_PAGE_TTL_MS = 24 * 60 * 60_000;
const STAGED_CLEANUP_RETRY_MS = 60_000;
export type BackgroundContext = Pick<ExecutionContext, "waitUntil">;
const TOOL_SCOPES: Record<string, readonly McpScope[]> = {
  search_pages: ["pages:read"],
  [MENTION_SEARCH_TOOL]: ["pages:read"],
  [TABLE_COLUMNS_TOOL]: ["pages:read"],
  fetch_page: ["pages:read"],
  fetch_table: ["pages:read"],
  fetch_diagram: ["pages:read"],
  create_page: ["pages:write"],
  update_page: ["pages:write"],
  [PREPARE_SIDEBAR_SAVE]: MCP_SIDEBAR_SCOPES,
  [SIDEBAR_SAVE_STATUS]: MCP_SIDEBAR_SCOPES,
  propose_create_page: MCP_PROPOSAL_SCOPES,
  propose_append_page: MCP_PROPOSAL_SCOPES,
  get_operation_status: MCP_PROPOSAL_SCOPES,
  create_comment: ["pages:read", "comments:write"],
  list_spaces: ["pages:read"],
  list_pages: ["pages:read"],
  open_noteflare: ["pages:read"],
  preview_noteflare_diagram_file: ["pages:read"],
  list_notifications: ["notifications:read"],
  update_notifications: ["notifications:write"],
};
function canPrepareSidebarSave(scopes: ReadonlySet<McpScope>) {
  return !scopes.has("pages:write") && MCP_SIDEBAR_SCOPES.every((scope) => scopes.has(scope));
}

function canEditDocuments(scopes: ReadonlySet<McpScope>, appsUi: boolean) {
  return scopes.has("pages:write") || (appsUi && canPrepareSidebarSave(scopes));
}

function writeAccessDetails(env: Env, access: McpAccess, appsUi: boolean) {
  return {
    markdownWritesEnabled: env.NOTION_MARKDOWN_WRITES_ENABLED === "true",
    connector: {
      direct: access.scopes.has("pages:write"),
      sidebarReview: appsUi && canPrepareSidebarSave(access.scopes),
      conversationReview: MCP_PROPOSAL_SCOPES.every((scope) => access.scopes.has(scope)),
    },
  };
}

function documentWriteAccess(env: Env, access: McpAccess, appsUi: boolean, page: PageRow) {
  return {
    ...writeAccessDetails(env, access, appsUi),
    memberCanEdit: page.effective_role !== "viewer",
    locked: !permitsContentChange(page),
  };
}

function jsonObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function supportsAppsUi(capabilities: unknown) {
  const declared = jsonObject(capabilities);
  if (!declared) return false;
  const mimeTypes = getUiCapability(declared as ClientCapabilities)?.mimeTypes;
  return Array.isArray(mimeTypes) && mimeTypes.includes(RESOURCE_MIME_TYPE);
}

const APPS_UI_REQUIRED = { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: [RESOURCE_MIME_TYPE] } } };

const NOTIFICATION_EXCERPT_LENGTH = 280;

function citation(env: Env, pageId: string) {
  const url = new URL(`/?page=${encodeURIComponent(pageId)}`, env.BETTER_AUTH_URL).href;
  const pluginId = env.CHATGPT_PLUGIN_ID;
  const marketplace = env.CHATGPT_PLUGIN_MARKETPLACE;
  if (!pluginId || !/^[\w.-]{1,160}$/.test(pluginId) || (marketplace && !/^[\w.-]{1,100}$/.test(marketplace)))
    return { url };
  const id = encodeURIComponent(pluginId);
  const instance = marketplace ? `${id}@${encodeURIComponent(marketplace)}` : id;
  const path = encodeURIComponent(`/pages/${pageId}`);
  const target = `/app/open_noteflare?path=${path}`;
  return {
    url,
    chatgptLinks: {
      web: `https://chatgpt.com/plugins/${id}${target}`,
      desktop: `codex://plugins/${instance}${target}`,
      ios: `chatgpt://plugins/${instance}${target}`,
    },
  };
}

const mentionResourcePrefix = "noteflare://pages/";
const sourceReaders = { document: "fetch_page", table: "fetch_table", diagram: "fetch_diagram" } as const;

async function searchMentions(request: Request, env: Env, query: string) {
  const { member } = await currentAccess(request, env, ["pages:read"]);
  const url = new URL("/api/search/titles", env.BETTER_AUTH_URL);
  url.searchParams.set("q", query);
  url.searchParams.set("limit", "10");
  const { suggestions } = await searchTitles(env.DB, member, url.href, { excludeSidebarHidden: true });
  return {
    items: suggestions.map(({ page, space }) => ({
      type: "resource_link" as const,
      uri: mentionResourcePrefix + page.id,
      name: page.title || "Untitled",
      title: `${page.title || "Untitled"} · ${space.name} · ${page.kind}`,
      mimeType: "application/json" as const,
    })),
  };
}

function result(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    structuredContent: value as Record<string, unknown>,
  };
}

export async function pruneStagedMcpPages(env: Env) {
  const rows = await env.DB.prepare(
    `SELECT id,content_epoch,import_job_id,updated_at FROM pages
      WHERE ((import_job_id GLOB 'mcp:create:*' AND updated_at<?)
        OR (import_job_id GLOB 'mcp:cleanup:*' AND updated_at<?))
        AND created_at<? ORDER BY updated_at LIMIT 10`,
  )
    .bind(Date.now() - STAGED_CLEANUP_RETRY_MS, Date.now() - STAGED_CLEANUP_RETRY_MS, Date.now() - STAGED_PAGE_TTL_MS)
    .all<{ id: string; content_epoch: number; import_job_id: string; updated_at: number }>();
  for (const row of rows.results) {
    const cleanupId = `mcp:cleanup:${row.id}`;
    const claimedAt = Date.now();
    const claimed = await env.DB.prepare(
      "UPDATE pages SET import_job_id=?,updated_at=? WHERE id=? AND import_job_id=? AND updated_at=? RETURNING id",
    )
      .bind(cleanupId, claimedAt, row.id, row.import_job_id, row.updated_at)
      .all<{ id: string }>();
    if (claimed.results.length !== 1) continue;
    try {
      const purged = await env.DOCUMENT.getByName(`${row.id}~${row.content_epoch}`).fetch(
        new Request("https://document.internal/purge", {
          method: "POST",
          headers: { "x-notes-internal": env.BETTER_AUTH_SECRET, ...correlationHeaders() },
          signal: AbortSignal.timeout(30_000),
        }),
      );
      if (!purged.ok) throw new Error(`Staged document purge returned ${purged.status}.`);
      await deleteR2Prefix(env.BUCKET, `documents/${row.id}/`);
      await env.DB.batch([
        env.DB.prepare(
          `UPDATE oauth_operation_receipts
            SET result_json=json_set(json_remove(result_json,'$.children'),'$.status','failed',
              '$.error',json_object('status',409,'code','page_creation_expired',
                'message','Staged page creation expired. Start a new operation.'))
            WHERE tool_name='create_page' AND json_extract(result_json,'$.status')='staged'
              AND json_extract(result_json,'$.pageId')=?
              AND EXISTS (SELECT 1 FROM pages WHERE id=? AND import_job_id=? AND updated_at=?)`,
        ).bind(row.id, row.id, cleanupId, claimedAt),
        env.DB.prepare("DELETE FROM pages WHERE id=? AND import_job_id=? AND updated_at=?").bind(
          row.id,
          cleanupId,
          claimedAt,
        ),
      ]);
    } catch (error) {
      logger.error(
        "mcp.staged_page.cleanup_failed",
        "mcp",
        "Staged page cleanup will be retried.",
        { pageId: row.id },
        error,
      );
      try {
        await env.DB.prepare("UPDATE pages SET updated_at=? WHERE id=? AND import_job_id=? AND updated_at=?")
          .bind(Date.now(), row.id, cleanupId, claimedAt)
          .run();
      } catch {
        // Preserve the original purge failure and continue with other staged pages.
      }
    }
  }
}

function toolError(error: unknown, bindings?: Env, scopes?: ReadonlySet<McpScope>) {
  const message =
    error instanceof HttpError || error instanceof MarkdownWriteError
      ? error.message
      : "The tool could not complete this request.";
  return {
    isError: true,
    ...(bindings && error instanceof HttpError && error.code === "mcp_access_denied"
      ? {
          _meta: {
            "mcp/www_authenticate": [
              `${mcpBearerChallenge(bindings, scopes && [...scopes].join(" "))}, error="invalid_token", error_description="Reconnect NoteFlare to continue."`,
            ],
          },
        }
      : {}),
    content: [{ type: "text" as const, text: message }],
    structuredContent: {
      error: {
        code:
          error instanceof HttpError
            ? error.code
            : error instanceof MarkdownWriteError
              ? error.code
              : "tool_unavailable",
        ...(error instanceof MarkdownWriteError && error.details !== undefined ? { details: error.details } : {}),
        retryable:
          error instanceof HttpError
            ? error.status >= 500 || error.status === 429
            : !(error instanceof MarkdownWriteError),
      },
    },
  };
}

function creationResult(receipt: unknown) {
  const value = receipt as { status?: unknown; error?: { status: HttpError["status"]; code: string; message: string } };
  if (value?.status === "failed" && value.error)
    throw new HttpError(value.error.status, value.error.code, value.error.message);
  return receipt;
}

async function mutationFailure(response: Response) {
  if (response.status === 409) {
    const conflict = await response.json<{ error?: string }>().catch((): { error?: string } => ({}));
    if (conflict.error === "revision_changed")
      return new HttpError(409, "page_changed", "The document changed. Read it again and update the request.");
    if (conflict.error === "This document is read-only.")
      return new HttpError(409, "document_read_only", "This document is read-only.");
    if (conflict.error === "duplicate_date_token")
      return new HttpError(409, "duplicate_date_token", "Move the original date token before reusing its ID.");
    if (conflict.error === "idempotency_key_reused")
      return new HttpError(409, "idempotency_key_reused", "Use a new operation ID for a different mutation.");
    if (conflict.error === "operation_id_reused")
      return new HttpError(409, "operation_id_reused", "This operation ID was used with different input.");
    if (conflict.error === "operation_receipt_unverifiable")
      return new HttpError(
        409,
        "operation_receipt_unverifiable",
        "The prior save cannot be verified in this document version. Read the current document and reconcile your edits.",
      );
    return new HttpError(409, "mutation_conflict", "The document could not be changed.");
  }
  if (response.status === 404)
    return new HttpError(404, "block_not_found", "The block is no longer available. Read the document again.");
  if (response.status === 410) return new HttpError(404, "page_not_found", "This document is no longer available.");
  if (response.status === 413) return new HttpError(413, "document_limit", "The mutation exceeds document limits.");
  if ([400, 415, 422].includes(response.status))
    return new HttpError(422, "invalid_mutation", "The block mutation is invalid.");
  if (response.status === 429)
    return new HttpError(429, "document_busy", "The document is busy. Retry with the same operation ID.");
  return new HttpError(
    503,
    "document_unavailable",
    "The document is temporarily unavailable. Retry with the same operation ID.",
  );
}

async function writableDestination(env: Env, access: McpAccess, spaceId: string, parentId: string | null) {
  await editableSpaceForMember(env, access.member, spaceId);
  if (!parentId) return;
  const parent = await pageForMember(env, access.member, parentId);
  requirePageEditor(parent);
  if (parent.space_id !== spaceId)
    throw new HttpError(422, "cross_space_parent", "The parent page belongs to another space.");
}

function requireMarkdownWrites(env: Env) {
  if (env.NOTION_MARKDOWN_WRITES_ENABLED !== "true")
    throw new HttpError(503, "markdown_writes_disabled", "Markdown writes are temporarily disabled.");
}

type CreatePageInput = {
  space_id: string;
  parent_id?: string | null | undefined;
  title: string;
  markdown: string;
  operation_id: string;
};

function createdPageChildren(markdown: string) {
  const children = parseWritableMarkdown(markdown);
  if (children.length > 100) throw new HttpError(413, "too_many_blocks", "Create up to 100 Markdown blocks at a time.");
  return children;
}

async function createPageTool(
  authorized: () => Promise<McpAccess>,
  env: Env,
  context: BackgroundContext,
  input: CreatePageInput,
) {
  let access = await authorized();
  const parentId = input.parent_id ?? null;
  await writableDestination(env, access, input.space_id, parentId);
  const inputHash = await sha256(JSON.stringify({ ...input, parent_id: parentId }));
  type Staged = { status: "staged"; pageId: string; children: ReturnType<typeof parseWritableMarkdown> };
  let receipt = await receiptFor(env, access.grantId, input.operation_id, "create_page", inputHash);
  if (receipt && (receipt as { status?: unknown }).status !== "staged") return creationResult(receipt);
  requireMarkdownWrites(env);
  if (!receipt) {
    const children = createdPageChildren(input.markdown);
    const pageId = crypto.randomUUID();
    const stageId = `mcp:create:${pageId}`;
    const previous = await env.DB.prepare(
      `SELECT position FROM pages WHERE workspace_id=? AND parent_id IS ? AND archived_at IS NULL
        ORDER BY position DESC,id DESC LIMIT 1`,
    )
      .bind(access.member.workspace.id, parentId)
      .first<{ position: string }>();
    const position = generateJitteredKeyBetween(previous?.position ?? null, null);
    const staged: Staged = { status: "staged", pageId, children };
    const timestamp = Date.now();
    access = await authorized();
    await writableDestination(env, access, input.space_id, parentId);
    try {
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO pages
            (id,workspace_id,space_id,parent_id,kind,position,title,import_job_id,
             created_by,updated_by,created_at,updated_at)
           VALUES (?,?,?,?,'document',?,?,?,?,?,?,?)`,
        ).bind(
          pageId,
          access.member.workspace.id,
          input.space_id,
          parentId,
          position,
          input.title,
          stageId,
          access.member.user.id,
          access.member.user.id,
          timestamp,
          timestamp,
        ),
        receiptStatement(env, access.grantId, input.operation_id, "create_page", inputHash, staged),
      ]);
      receipt = staged;
    } catch (error) {
      receipt = await receiptFor(env, access.grantId, input.operation_id, "create_page", inputHash);
      if (!receipt) throw error;
    }
  }
  if ((receipt as { status?: unknown }).status !== "staged") return creationResult(receipt);
  const staged = receipt as Staged;
  const stageId = `mcp:create:${staged.pageId}`;
  const stage = await env.DB.prepare("SELECT content_epoch,import_job_id FROM pages WHERE id=? AND workspace_id=?")
    .bind(staged.pageId, access.member.workspace.id)
    .first<{ content_epoch: number; import_job_id: string | null }>();
  if (!stage || stage.import_job_id !== stageId)
    throw new HttpError(409, "page_create_unknown", "The page creation outcome could not be verified.");
  const reserved = await env.DB.prepare(
    "UPDATE pages SET updated_at=? WHERE id=? AND workspace_id=? AND import_job_id=? RETURNING id",
  )
    .bind(Date.now(), staged.pageId, access.member.workspace.id, stageId)
    .all<{ id: string }>();
  if (reserved.results.length !== 1)
    throw new HttpError(409, "page_create_unknown", "The staged page was changed before content could be saved.");
  access = await authorized();
  await writableDestination(env, access, input.space_id, parentId);
  let sequence = 0;
  if (staged.children.length) {
    const operationId = `mcp:${access.grantId}:${input.operation_id}`;
    const response = await env.DOCUMENT.getByName(`${staged.pageId}~${stage.content_epoch}`).fetch(
      new Request("https://document.internal/api-mutate", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-notes-internal": env.BETTER_AUTH_SECRET,
          ...correlationHeaders(),
        },
        body: JSON.stringify({
          actorId: access.member.user.id,
          operations: [{ type: "append_children", children: staged.children, position: { type: "end" } }],
          suppressExternalEffects: true,
          operationId,
        }),
      }),
    );
    if (!response.ok) {
      const error = await mutationFailure(response);
      if (error.status < 500 && error.status !== 429) {
        await env.DB.prepare(
          "UPDATE oauth_operation_receipts SET result_json=? WHERE grant_id=? AND operation_id=? AND input_hash=? AND json_extract(result_json,'$.status')='staged'",
        )
          .bind(
            JSON.stringify({
              status: "failed",
              pageId: staged.pageId,
              error: { status: error.status, code: error.code, message: error.message },
            }),
            access.grantId,
            input.operation_id,
            inputHash,
          )
          .run();
      }
      throw error;
    }
    sequence = (await response.json<{ sequence: number }>()).sequence;
  }
  access = await authorized();
  await writableDestination(env, access, input.space_id, parentId);
  const value = {
    id: staged.pageId,
    title: input.title,
    url: new URL(`/?page=${staged.pageId}`, env.BETTER_AUTH_URL).href,
    revision: sequence,
    operationId: input.operation_id,
  };
  const timestamp = Date.now();
  try {
    const published = await env.DB.batch([
      env.DB.prepare(
        `UPDATE oauth_operation_receipts SET result_json=?
         WHERE grant_id=? AND operation_id=? AND input_hash=?
           AND EXISTS (SELECT 1 FROM pages WHERE id=? AND import_job_id=?)`,
      ).bind(JSON.stringify(value), access.grantId, input.operation_id, inputHash, staged.pageId, stageId),
      env.DB.prepare(
        `UPDATE pages SET import_job_id=NULL WHERE id=? AND import_job_id=?
          AND EXISTS (SELECT 1 FROM oauth_operation_receipts
            WHERE grant_id=? AND operation_id=? AND input_hash=? AND result_json=?) RETURNING id`,
      ).bind(staged.pageId, stageId, access.grantId, input.operation_id, inputHash, JSON.stringify(value)),
      ...refreshPageSearchV2Statements(env.DB, staged.pageId),
      env.DB.prepare(
        `INSERT INTO subscriptions(id,workspace_id,user_id,resource_type,resource_id,created_by,created_at)
         SELECT ?,workspace_id,?,'page',id,?,? FROM pages WHERE id=? AND ${pageStateSql({ page: "", archived: "include" })}`,
      ).bind(
        `page:${staged.pageId}:${access.member.user.id}`,
        access.member.user.id,
        access.member.user.id,
        timestamp,
        staged.pageId,
      ),
      ...webhookEventStatements(env.DB, {
        workspaceId: access.member.workspace.id,
        type: "page.created",
        entityType: "page",
        entityId: staged.pageId,
        pageId: staged.pageId,
        contentEpoch: stage.content_epoch,
        publishedOnly: true,
        actorId: access.member.user.id,
        sourceKey: `page.created:${staged.pageId}`,
        createdAt: timestamp,
      }),
    ]);
    if (published[0]?.meta.changes !== 1 || published[1]?.results.length !== 1)
      throw new HttpError(409, "page_create_unknown", "The staged page was changed before publication.");
  } catch (error) {
    const committed = await receiptFor(env, access.grantId, input.operation_id, "create_page", inputHash);
    if (!committed || (committed as { status?: unknown }).status === "staged") throw error;
    return creationResult(committed);
  }
  const page = await pageForMember(env, access.member, staged.pageId);
  await broadcastWorkspaceEvent(env, access.member.workspace.id, {
    type: "pages-upserted",
    pages: [pageJson(page)],
  }).catch((error: unknown) => {
    logger.warn("mcp.page_event.failed", "mcp", "Page event delivery failed.", { pageId: page.id }, error);
  });
  backgroundUsage(context, env, "outbox.sweep", {}, (bindings) =>
    sweepOutbox(bindings).catch((error: unknown) => {
      logger.warn(
        "mcp.page_webhook.failed",
        "mcp",
        "Page webhook delivery will be retried.",
        { pageId: page.id },
        error,
      );
    }),
  );
  return value;
}

async function roomContent(env: Env, access: McpAccess, page: PageRow) {
  return readRoomContent<DocumentContentEnvelope>(env, access.member, page);
}

async function roomMutationReceipt(env: Env, page: PageRow, operationId: string, inputHash?: string) {
  const url = new URL("https://document.internal/api-mutate-receipt");
  url.searchParams.set("operationId", operationId);
  if (inputHash) url.searchParams.set("mcpInputHash", inputHash);
  const response = await env.DOCUMENT.getByName(`${page.id}~${page.content_epoch}`).fetch(
    new Request(url, { headers: { "x-notes-internal": env.BETTER_AUTH_SECRET, ...correlationHeaders() } }),
  );
  if (response.status === 404) return null;
  if (response.status === 409) throw await mutationFailure(response);
  if (!response.ok) throw new HttpError(503, "receipt_unavailable", "The document receipt is unavailable.");
  return response.json<{ found: true; sequence: number }>();
}

async function updatePageTool(
  authorized: () => Promise<McpAccess>,
  env: Env,
  input: {
    page_id: string;
    command: Record<string, unknown>;
    operation_id: string;
    expected_revision?: number | undefined;
    expected_content_epoch?: number | undefined;
  },
) {
  let access = await authorized();
  let page = await pageForMember(env, access.member, input.page_id);
  requirePageEditor(page);
  requirePageUnlocked(page);
  if (page.kind !== "document") throw new HttpError(422, "document_required", "This page is not a document.");
  const inputHash = await sha256(JSON.stringify(input));
  const cached = await receiptFor(env, access.grantId, input.operation_id, "update_page", inputHash);
  if (cached) return cached;
  const operationId = `mcp:v2:${access.grantId}:${input.operation_id}`;
  const complete = async (sequence: number) => {
    access = await authorized();
    page = await pageForMember(env, access.member, input.page_id);
    requirePageEditor(page);
    const value = {
      id: page.id,
      title: page.title,
      url: new URL(`/?page=${page.id}`, env.BETTER_AUTH_URL).href,
      revision: sequence,
      operationId: input.operation_id,
    };
    try {
      await receiptStatement(env, access.grantId, input.operation_id, "update_page", inputHash, value).run();
    } catch (error) {
      const committed = await receiptFor(env, access.grantId, input.operation_id, "update_page", inputHash);
      if (!committed) throw error;
      return committed;
    }
    return value;
  };
  const prior =
    (await roomMutationReceipt(env, page, operationId, inputHash)) ??
    (await roomMutationReceipt(env, page, `mcp:${access.grantId}:${input.operation_id}`));
  if (prior) return complete(prior.sequence);
  requireMarkdownWrites(env);
  const envelope = await roomContent(env, access, page);
  if (
    input.expected_revision !== undefined &&
    (input.expected_revision !== envelope.sequence || input.expected_content_epoch !== envelope.contentEpoch)
  )
    throw new HttpError(
      409,
      "page_changed",
      "The document changed. Your draft was not saved. Read the current document and reconcile your edits.",
    );
  const projection = projectNotionMarkdown(
    envelope.document,
    new Map(),
    {
      pageHref: (id) => new URL(`/?page=${encodeURIComponent(id)}`, env.BETTER_AUTH_URL).href,
    },
    [],
    { complete: true },
  );
  const command = parseMarkdownCommand(input.command, projection.markdown);
  const protectedIds = await protectedCommentBlockIds(env, page.id, envelope.document);
  const operations = markdownMutations(
    envelope.document,
    projection,
    command.edits,
    command.allowDeletingContent,
    protectedIds,
  );
  if (!operations.length) return complete(envelope.sequence);
  access = await authorized();
  page = await pageForMember(env, access.member, input.page_id);
  requirePageEditor(page);
  requirePageUnlocked(page);
  if (page.content_epoch !== envelope.contentEpoch)
    throw new HttpError(409, "page_changed", "The page content version changed.");
  const response = await env.DOCUMENT.getByName(`${page.id}~${page.content_epoch}`).fetch(
    new Request("https://document.internal/api-mutate", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-notes-internal": env.BETTER_AUTH_SECRET,
        ...correlationHeaders(),
      },
      body: JSON.stringify({
        actorId: access.member.user.id,
        operations,
        expectedSequence: envelope.sequence,
        operationId,
        mcpInputHash: inputHash,
      }),
    }),
  );
  if (!response.ok) {
    const committed = await roomMutationReceipt(env, page, operationId, inputHash);
    if (committed) return complete(committed.sequence);
    throw await mutationFailure(response);
  }
  return complete((await response.json<{ sequence: number }>()).sequence);
}

async function currentAccess(request: Request, env: Env, scopes: readonly McpScope[]) {
  const access = await mcpAccess(request, env, scopes);
  if (!access) throw new HttpError(403, "mcp_access_denied", "This connection no longer has access.");
  return access;
}

function reviewScopes(channel: ReviewChannel) {
  return channel === "conversation" ? MCP_PROPOSAL_SCOPES : MCP_SIDEBAR_SCOPES;
}

async function saveReviewAccess(request: Request, env: Env, channel: ReviewChannel) {
  const access = await currentAccess(request, env, reviewScopes(channel));
  if (channel === "sidebar" && !canPrepareSidebarSave(access.scopes))
    throw new HttpError(403, "mcp_access_denied", "This connection cannot request sidebar saves.");
  return access;
}

async function reviewedUpdateTarget(
  env: Env,
  access: McpAccess,
  input: Extract<ReviewedSaveInput, { kind: "update" | "append" }>["input"],
) {
  const page = await pageForMember(env, access.member, input.page_id);
  requirePageEditor(page);
  requirePageUnlocked(page);
  if (page.kind !== "document") throw new HttpError(422, "document_required", "This page is not a document.");
  const envelope = await roomContent(env, access, page).catch((error: unknown) => {
    if (error instanceof HttpError && error.code === "source_changed") return null;
    throw error;
  });
  if (
    !envelope ||
    envelope.sequence !== input.expected_revision ||
    envelope.contentEpoch !== input.expected_content_epoch
  )
    throw new HttpError(
      409,
      "page_changed",
      "The document changed. Read the current document and reconcile your edits.",
    );
  return { page, envelope };
}

/** Repeating a proposal recovers its review link while it is open or saved. A settled one can never be approved. */
async function requireUsableProposal(env: Env, access: McpAccess, id: string) {
  const { state, errorCode } = await sidebarSaveStatus(env, access, await readSidebarSave(env, id));
  if (state === "expired")
    throw new HttpError(
      409,
      "proposal_expired",
      "This proposal expired before it was approved, so nothing was saved. Propose it again with a new operation_id.",
    );
  if (state === "declined")
    throw new HttpError(
      409,
      "proposal_declined",
      "The member declined this proposal. If they ask for it again, use a new operation_id.",
    );
  // An unconfirmed outcome may have saved. Its status check is the safe way to find out, not a second proposal.
  if (state === "failed" && errorCode !== "operation_receipt_unverifiable")
    throw new HttpError(
      409,
      "proposal_failed",
      `This proposal was not saved (${errorCode}). Resolve the cause, then propose it again with a new operation_id.`,
    );
}

async function prepareReviewedSave(request: Request, env: Env, channel: ReviewChannel, change: ReviewedSaveInput) {
  const access = await saveReviewAccess(request, env, channel);
  const prepared = await storeSidebarSave(env, access.grantId, channel, change, async () => {
    requireMarkdownWrites(env);
    if (change.kind === "create") {
      await writableDestination(env, access, change.input.space_id, change.input.parent_id ?? null);
      // Reject a draft that could never be saved before the member is asked to approve it.
      createdPageChildren(change.input.markdown);
    } else {
      await reviewedUpdateTarget(env, access, change.input);
      if (change.kind === "append" && !parseWritableMarkdown(change.input.command.insert_content.content).length)
        throw new HttpError(422, "empty_append", "Add Markdown that produces at least one block.");
    }
    await saveReviewAccess(request, env, channel);
  });
  // This also covers a request that lost the race to store the same operation.
  if (channel === "conversation") await requireUsableProposal(env, access, prepared.approvalId);
  return prepared;
}

function sidebarSaveStatus(env: Env, access: McpAccess, save: SidebarSave) {
  return resolveSidebarSaveStatus(env, access, save, roomMutationReceipt);
}

async function reviewedSaveStatusTool(request: Request, env: Env, channel: ReviewChannel, id: string) {
  const access = await saveReviewAccess(request, env, channel);
  const save = await readSidebarSave(env, id);
  if (save.channel !== channel) throw new HttpError(404, "save_unavailable", "This save request is unavailable.");
  const status = await sidebarSaveStatus(env, access, save);
  await saveReviewAccess(request, env, channel);
  return status;
}

function approvalPage(content: string, status = 200) {
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Review a NoteFlare save</title>
<style>body{font:1rem system-ui;max-width:70rem;margin:2rem auto;padding:0 1rem}pre{white-space:pre-wrap;overflow-wrap:anywhere;padding:1rem;border:1px solid currentColor;border-radius:.5rem}section{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,24rem),1fr));gap:1rem}button{font:inherit;margin-right:.5rem}</style>
<main><h1>Review a NoteFlare save</h1>${content}</main></html>`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy":
          "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
        // Browsers send "Origin: null" on a form POST under no-referrer, which the approval POST rejects.
        "referrer-policy": "same-origin",
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
      },
    },
  );
}

function approvalStatusPage(status: SidebarSaveStatus) {
  if (status.state === "saved") return approvalPage("<p>Document saved. Return to ChatGPT and check save status.</p>");
  if (status.state === "declined") return approvalPage("<p>Save declined. Your document was not changed.</p>");
  if (status.state === "expired")
    return approvalPage("<p>This save request expired. Return to ChatGPT to review your draft.</p>", 410);
  if (status.state === "failed" && status.errorCode === "page_changed")
    return approvalPage(
      "<p>The document changed, so this save was not applied. Return to ChatGPT to review your draft.</p>",
      409,
    );
  if (status.state === "failed" && status.errorCode === "page_unavailable")
    return approvalPage("<p>This document is unavailable. Return to ChatGPT to review your draft.</p>", 404);
  return approvalPage("<p>NoteFlare could not confirm the save. Return to ChatGPT and check save status.</p>", 409);
}

export async function sidebarSaveReview(request: Request, env: Env, context: BackgroundContext, id: string) {
  const url = new URL(request.url);
  const site = new URL(env.BETTER_AUTH_URL).origin;
  const submitting = request.method === "POST";
  if (url.origin !== site || (submitting && request.headers.get("origin") !== site))
    return approvalPage("<p>Open this request from the NoteFlare site.</p>", 403);
  if (!z.uuid().safeParse(id).success) return approvalPage("<p>This save request is unavailable.</p>", 404);
  try {
    const member = await requireMember(request, env);
    let save = await readSidebarSave(env, id);
    const required = reviewScopes(save.channel);
    const access = await reviewGrantForMember(env, save.grant_id, member, required);
    const currentStatus = async () => sidebarSaveStatus(env, access, await readSidebarSave(env, id));
    const failPending = async (errorCode: string) => {
      await finishSidebarSave(env, id, errorCode, "pending");
      return approvalStatusPage(await currentStatus());
    };
    const status = await sidebarSaveStatus(env, access, save);
    if (status.state !== "pending" && status.state !== "approved") {
      if (submitting && status.state === "saved") await finishSidebarSave(env, id, null);
      return approvalStatusPage(status);
    }
    if (submitting && url.searchParams.getAll("decision").length !== 1)
      throw new HttpError(400, "invalid_request", "Choose whether to approve or decline this save.");
    const decision = submitting ? url.searchParams.get("decision") : null;
    if (submitting && decision !== "approve" && decision !== "decline")
      throw new HttpError(400, "invalid_request", "Choose whether to approve or decline this save.");
    if (decision === "decline") {
      save = await decideSidebarSave(env, id, false);
      return approvalStatusPage(await sidebarSaveStatus(env, access, save));
    }
    if (status.state === "pending" && status.errorCode === "page_unavailable") return failPending(status.errorCode);
    let change: ReviewedSaveInput;
    try {
      change = await openSidebarDraft(env, save);
    } catch (error) {
      if (error instanceof HttpError && error.code === "save_expired") return approvalStatusPage(await currentStatus());
      throw error;
    }
    if (
      (save.channel === "conversation" && change.kind === "update") ||
      (save.channel === "sidebar" && change.kind === "append")
    ) {
      throw new HttpError(404, "save_unavailable", "This save request is unavailable.");
    }
    if (decision === "approve") {
      save = await decideSidebarSave(env, id, true);
      if (save.state !== "approved") return approvalStatusPage(await sidebarSaveStatus(env, access, save));
      // The window closes on the approval decision above. A write that began in time runs to completion.
      const authorized = async () =>
        reviewGrantForMember(env, save.grant_id, await requireMember(request, env), required);
      try {
        if (change.kind === "create") await createPageTool(authorized, env, context, change.input);
        else await updatePageTool(authorized, env, change.input);
      } catch (error) {
        if (
          error instanceof MarkdownWriteError ||
          (error instanceof HttpError &&
            [400, 403, 404, 409, 413, 422].includes(error.status) &&
            error.code !== "page_create_unknown" &&
            error.code !== "save_unavailable")
        )
          await finishSidebarSave(env, id, error.code);
        throw error;
      }
      await finishSidebarSave(env, id, null);
      return approvalStatusPage({ state: "saved" });
    }
    requireMarkdownWrites(env);
    let destination: string;
    let proposed: string;
    let original = "";
    if (change.kind === "create") {
      await writableDestination(env, access, change.input.space_id, change.input.parent_id ?? null);
      const space = await spaceForMember(env, access.member, change.input.space_id);
      const parent = change.input.parent_id ? await pageForMember(env, access.member, change.input.parent_id) : null;
      destination = `Create “${change.input.title}” in ${space.name}${parent ? ` under “${parent.title}”` : ""}`;
      proposed = change.input.markdown;
    } else {
      let target: Awaited<ReturnType<typeof reviewedUpdateTarget>>;
      try {
        target = await reviewedUpdateTarget(env, access, change.input);
      } catch (error) {
        if (status.state === "pending" && error instanceof HttpError) {
          if (error.code === "page_changed") return failPending(error.code);
          if (error.code === "page_not_found") return failPending("page_unavailable");
        }
        throw error;
      }
      const { page, envelope } = target;
      const space = await spaceForMember(env, access.member, page.space_id ?? `${access.member.workspace.id}-general`);
      if (change.kind === "append") {
        destination = `Append to “${page.title}” in ${space.name}`;
        proposed = change.input.command.insert_content.content;
      } else {
        destination = `Edit “${page.title}” in ${space.name}`;
        const markdown = projectNotionMarkdown(envelope.document, new Map(), {}, [], { complete: true }).markdown;
        original = `<div><h2>Current Markdown</h2><pre>${escapeHtml(markdown)}</pre></div>`;
        proposed = change.input.command.replace_content.new_str;
      }
    }
    await reviewGrantForMember(env, save.grant_id, await requireMember(request, env), required);
    const action = SIDEBAR_REVIEW_PATH + id;
    return approvalPage(`<p>${escapeHtml(access.clientName)} requested this change in <strong>${escapeHtml(member.workspace.name)}</strong>.</p>
<p>${escapeHtml(destination)}</p><section>${original}<div><h2>Proposed Markdown</h2><pre>${escapeHtml(proposed)}</pre></div></section>
<form method="post" action="${action}?decision=approve"><button type="submit">Approve and save</button>${status.state === "pending" ? `<button type="submit" formaction="${action}?decision=decline">Decline</button>` : ""}</form>`);
  } catch (error) {
    if (error instanceof HttpError && error.status === 401 && !submitting) {
      const signIn = new URL("/", env.BETTER_AUTH_URL);
      signIn.searchParams.set("mcpSave", id);
      return new Response(null, { status: 302, headers: { location: signIn.href, "cache-control": "no-store" } });
    }
    if (error instanceof HttpError || error instanceof MarkdownWriteError) {
      const retry = submitting ? ` <a href="${SIDEBAR_REVIEW_PATH + id}">Review save status</a>` : "";
      return approvalPage(
        `<p>${escapeHtml(error.message)}${retry}</p>`,
        error instanceof HttpError ? error.status : 422,
      );
    }
    throw error;
  }
}

function receiptStatement(
  env: Env,
  grantId: string,
  operationId: string,
  toolName: string,
  inputHash: string,
  value: unknown,
) {
  const timestamp = Date.now();
  return env.DB.prepare(
    `INSERT INTO oauth_operation_receipts
      (grant_id,operation_id,tool_name,input_hash,result_json,created_at,expires_at)
     VALUES (?,?,?,?,?,?,?)`,
  ).bind(grantId, operationId, toolName, inputHash, JSON.stringify(value), timestamp, timestamp + RECEIPT_TTL_MS);
}

async function listNotificationsTool(
  request: Request,
  env: Env,
  input: { unread_only?: boolean | undefined; limit?: number | undefined; offset?: number | undefined },
): Promise<z.infer<typeof notificationsResultSchema>> {
  const { member } = await currentAccess(request, env, TOOL_SCOPES.list_notifications!);
  const limit = input.limit ?? 25;
  const offset = input.offset ?? 0;
  const inbox = await listNotifications(env, member, { unreadOnly: input.unread_only === true, limit, offset });
  const commentIds = inbox.notifications.flatMap((notification) =>
    typeof notification.data.commentId === "string" ? [notification.data.commentId] : [],
  );
  // Excerpts come only from live comments on the notification's own page, which the inbox query already authorized.
  const comments = new Map<string, { pageId: string; text: string }>();
  if (commentIds.length) {
    const rows = await env.DB.prepare(
      `SELECT comment.id,thread.page_id,comment.plain_text FROM comments comment
         JOIN comment_threads thread ON thread.id=comment.thread_id
        WHERE comment.id IN (SELECT value FROM json_each(?)) AND comment.deleted_at IS NULL
          AND thread.workspace_id=?`,
    )
      .bind(JSON.stringify(commentIds), member.workspace.id)
      .all<{ id: string; page_id: string; plain_text: string }>();
    for (const row of rows.results) comments.set(row.id, { pageId: row.page_id, text: row.plain_text });
  }
  return {
    notifications: inbox.notifications.map((notification) => {
      const commentId = typeof notification.data.commentId === "string" ? notification.data.commentId : null;
      const comment = commentId ? comments.get(commentId) : undefined;
      return {
        id: notification.id,
        event: notification.eventType,
        createdAt: new Date(notification.createdAt).toISOString(),
        read: notification.readAt !== null,
        actor: notification.actor ? { id: notification.actor.id, name: notification.actor.name } : null,
        page: {
          id: notification.page.id,
          title: notification.page.title || "Untitled",
          ...citation(env, notification.page.id),
        },
        space: notification.space,
        threadId: notification.threadId,
        commentId,
        excerpt:
          comment && comment.pageId === notification.page.id
            ? comment.text.slice(0, NOTIFICATION_EXCERPT_LENGTH)
            : null,
      };
    }),
    unreadCount: inbox.unreadCount,
    nextOffset: inbox.hasMore ? offset + limit : null,
  };
}

async function updateNotificationsTool(
  request: Request,
  env: Env,
  context: BackgroundContext,
  input: { ids: string[]; action: "read" | "archive" },
) {
  const { member } = await currentAccess(request, env, TOOL_SCOPES.update_notifications!);
  const ids = [...new Set(input.ids)];
  await markNotifications(env, member, input.action, ids);
  backgroundUsage(context, env, "notifications.followup", {}, (bindings) =>
    broadcastWorkspaceEvent(bindings, member.workspace.id, { type: "notifications-invalidated" }).catch((error) =>
      logger.warn("mcp.notifications_followup.failed", "mcp", "Notification refresh delivery failed.", {}, error),
    ),
  );
  const { unreadCount } = await listNotifications(env, member, { unreadOnly: true, limit: 1, offset: 0 });
  return { action: input.action, ids, unreadCount };
}

async function commentTool(
  request: Request,
  env: Env,
  context: BackgroundContext,
  input: { page_id: string; body: string; block_id?: string | undefined; operation_id: string },
) {
  const scopes = TOOL_SCOPES.create_comment!;
  let access = await currentAccess(request, env, scopes);
  await pageForMember(env, access.member, input.page_id);
  const inputHash = await sha256(JSON.stringify(input));
  const cached = await receiptFor(env, access.grantId, input.operation_id, "create_comment", inputHash);
  if (cached) return cached;
  access = await currentAccess(request, env, scopes);
  let page = await pageForMember(env, access.member, input.page_id);
  if (input.block_id !== undefined) {
    if (page.kind !== "document") throw new HttpError(404, "block_not_found", "The comment block was not found.");
    const envelope = await roomContent(env, access, page);
    const block = await env.DB.prepare("SELECT page_id,internal_id FROM api_blocks WHERE id=?")
      .bind(input.block_id)
      .first<{ page_id: string; internal_id: string }>();
    const internalId = commentBlockInternalId(page.id, input.block_id, block);
    if (!internalId || !findDocumentBlock(envelope.document, internalId))
      throw new HttpError(404, "block_not_found", "The comment block was not found.");
    access = await currentAccess(request, env, scopes);
    page = await pageForMember(env, access.member, input.page_id);
    if (page.content_epoch !== envelope.contentEpoch)
      throw new HttpError(409, "page_changed", "The page content version changed.");
  }
  const scoped: CommentPage = {
    id: page.id,
    workspace_id: page.workspace_id,
    space_id: page.space_id ?? `${page.workspace_id}-general`,
    content_epoch: page.content_epoch,
    created_by: page.created_by,
    effective_role: page.effective_role,
  };
  const threadId = crypto.randomUUID();
  const commentId = crypto.randomUUID();
  const value = { threadId, commentId, pageId: page.id, url: new URL(`/?page=${page.id}`, env.BETTER_AUTH_URL).href };
  try {
    await createCommentThread(
      env,
      access.member,
      scoped,
      page.kind === "diagram"
        ? { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: input.body }] }] }
        : [{ type: "paragraph", props: {}, content: [{ type: "text", text: input.body, styles: {} }], children: [] }],
      null,
      input.block_id ?? null,
      {
        threadId,
        commentId,
        receipt: receiptStatement(env, access.grantId, input.operation_id, "create_comment", inputHash, value),
      },
    );
  } catch (error) {
    const committed = await receiptFor(env, access.grantId, input.operation_id, "create_comment", inputHash);
    if (!committed) throw error;
    return committed;
  }
  backgroundUsage(context, env, "comment.followup", {}, (bindings) =>
    Promise.allSettled([
      broadcastWorkspaceEvent(bindings, access.member.workspace.id, { type: "comments-invalidated", pageId: page.id }),
      broadcastWorkspaceEvent(bindings, access.member.workspace.id, { type: "notifications-invalidated" }),
      sweepOutbox(bindings),
    ]).then((results) => {
      for (const delivery of results)
        if (delivery.status === "rejected")
          logger.warn(
            "mcp.comment_followup.failed",
            "mcp",
            "Comment follow-up delivery failed.",
            { pageId: page.id },
            delivery.reason,
          );
    }),
  );
  return value;
}

async function searchPageTool(request: Request, env: Env, input: McpSearchInput) {
  const access = await currentAccess(request, env, ["pages:read"]);
  const searched = await searchMcpPages(env, access, input);
  await currentAccess(request, env, ["pages:read"]);
  return {
    ...searched,
    pages: searched.pages.map((page) => ({ ...page, ...citation(env, page.id) })),
  };
}

type FetchDocumentInput = {
  page_id: string;
  offset?: number | undefined;
  limit?: number | undefined;
  cursor?: string | undefined;
  expected_revision?: number | undefined;
  expected_content_epoch?: number | undefined;
  expected_sequence?: number | undefined;
};
type DocumentCursor = { offset: number; revision: number; epoch: number; sequence: number; expiresAt: number };

async function fetchPageTool(request: Request, env: Env, appsUi: boolean, input: FetchDocumentInput) {
  const access = await currentAccess(request, env, ["pages:read"]);
  const page = await pageForMember(env, access.member, input.page_id);
  if (page.kind !== "document") throw new HttpError(422, "document_required", "This page is not a document.");
  const envelope = await roomContent(env, access, page);
  const limit = input.limit ?? 16_000;
  const binding = `document:${access.member.workspace.id}:${access.member.user.id}:${access.grantId}:${page.id}:${limit}`;
  let offset = input.offset ?? 0;
  if (input.cursor) {
    if (input.offset !== undefined)
      throw new HttpError(422, "invalid_source_cursor", "Use cursor or offset, not both.");
    let cursor: DocumentCursor;
    try {
      cursor = await unseal<DocumentCursor>(env.BETTER_AUTH_SECRET, binding, input.cursor);
      if (!Number.isSafeInteger(cursor.offset) || cursor.offset < 0 || cursor.expiresAt <= Date.now())
        throw new Error("Invalid cursor");
    } catch {
      throw new HttpError(
        422,
        "invalid_source_cursor",
        "This cursor expired or belongs to another page or connection. Start again.",
      );
    }
    if (
      cursor.revision !== envelope.sequence ||
      cursor.sequence !== envelope.sequence ||
      cursor.epoch !== envelope.contentEpoch
    )
      throw new HttpError(409, "source_changed", "The document changed between chunks. Start the read again.");
    offset = cursor.offset;
  } else if (
    offset > 0 &&
    (input.expected_revision === undefined ||
      input.expected_content_epoch === undefined ||
      input.expected_sequence === undefined)
  ) {
    throw new HttpError(
      422,
      "snapshot_required",
      "Nonzero offsets require expected_revision, expected_content_epoch, and expected_sequence.",
    );
  }
  if (
    (input.expected_revision !== undefined && input.expected_revision !== envelope.sequence) ||
    (input.expected_sequence !== undefined && input.expected_sequence !== envelope.sequence) ||
    (input.expected_content_epoch !== undefined && input.expected_content_epoch !== envelope.contentEpoch)
  )
    throw new HttpError(409, "source_changed", "The document changed. Start the read again.");
  const projected = notionMarkdownWindow(
    envelope.document,
    {
      pageHref: (id) => new URL(`/?page=${encodeURIComponent(id)}`, env.BETTER_AUTH_URL).href,
    },
    offset,
    limit,
  );
  if (offset > projected.textLength) throw new HttpError(422, "invalid_offset", "The offset is beyond this document.");
  if (projected.markdown && /^[\uDC00-\uDFFF]/.test(projected.markdown))
    throw new HttpError(422, "invalid_offset", "The offset splits a Unicode character.");
  const base = {
    id: page.id,
    title: page.title,
    ...citation(env, page.id),
    revision: envelope.sequence,
    contentEpoch: envelope.contentEpoch,
    spaceId: page.space_id ?? `${access.member.workspace.id}-general`,
    parentId: page.parent_id,
    canEdit:
      canEditDocuments(access.scopes, appsUi) &&
      page.effective_role !== "viewer" &&
      env.NOTION_MARKDOWN_WRITES_ENABLED === "true",
    writeAccess: documentWriteAccess(env, access, appsUi, page),
    unknownBlockIds: projected.unknownBlockIds,
    offset,
    sequence: envelope.sequence,
    textLength: projected.textLength,
  };
  let markdown = projected.markdown;
  for (;;) {
    const complete = offset + markdown.length >= projected.textLength;
    const value = {
      ...base,
      markdown,
      complete,
      truncated: !complete,
      nextOffset: complete ? null : offset + markdown.length,
      nextCursor: complete
        ? null
        : await seal(env.BETTER_AUTH_SECRET, binding, {
            offset: offset + markdown.length,
            revision: envelope.sequence,
            sequence: envelope.sequence,
            epoch: envelope.contentEpoch,
            expiresAt: Date.now() + 15 * 60_000,
          } satisfies DocumentCursor),
    };
    if (new TextEncoder().encode(JSON.stringify(result(value))).byteLength <= 48_000) {
      const current = await currentAccess(request, env, ["pages:read"]);
      const latest = await pageForMember(env, current.member, page.id);
      if (latest.content_epoch !== envelope.contentEpoch)
        throw new HttpError(409, "source_changed", "The document was restored during retrieval. Start again.");
      const authorized = {
        ...value,
        canEdit:
          canEditDocuments(current.scopes, appsUi) &&
          latest.effective_role !== "viewer" &&
          env.NOTION_MARKDOWN_WRITES_ENABLED === "true",
        writeAccess: documentWriteAccess(env, current, appsUi, latest),
      };
      if (new TextEncoder().encode(JSON.stringify(result(authorized))).byteLength <= 48_000) return authorized;
    }
    if (markdown.length <= 2)
      throw new HttpError(413, "document_metadata_too_large", "Document metadata exceeds the response budget.");
    markdown = markdown.slice(0, Math.floor(markdown.length / 2));
    if (/[\uD800-\uDBFF]$/.test(markdown)) markdown = markdown.slice(0, -1);
  }
}

async function listSpacesTool(request: Request, env: Env, appsUi: boolean) {
  const access = await currentAccess(request, env, ["pages:read"]);
  const spaces = await spacesForMember(env, access.member);
  const value = {
    workspace: { id: access.member.workspace.id, name: access.member.workspace.name },
    scopes: [...access.scopes],
    writeAccess: writeAccessDetails(env, access, appsUi),
    spaces: spaces.map((space) => ({
      id: space.id,
      name: space.name,
      memberCanCreate: effectiveSpaceRole(access.member.role, space.visibility, space.space_role) !== "viewer",
      canEdit:
        canEditDocuments(access.scopes, appsUi) &&
        env.NOTION_MARKDOWN_WRITES_ENABLED === "true" &&
        effectiveSpaceRole(access.member.role, space.visibility, space.space_role) !== "viewer",
    })),
  };
  const reply = result(value);
  if (!appsUi || !canPrepareSidebarSave(access.scopes)) return reply;
  return { ...reply, _meta: { "noteflare/openReviews": await openSidebarReviews(env, access) } };
}

async function listPagesTool(
  request: Request,
  env: Env,
  appsUi: boolean,
  input: { space_id: string; parent_id?: string | undefined; cursor?: string | undefined },
) {
  const access = await currentAccess(request, env, ["pages:read"]);
  const space = await spaceForMember(env, access.member, input.space_id);
  const parentId = input.parent_id ?? null;
  if (parentId) {
    const parent = await pageForMember(env, access.member, parentId);
    if (parent.space_id !== space.id) throw new HttpError(404, "page_not_found", "Page not found.");
  }
  let position = "";
  let afterId = "";
  if (input.cursor) {
    try {
      const cursor = z
        .object({ spaceId: z.string(), parentId: z.string().nullable(), position: z.string(), id: z.string() })
        .parse(JSON.parse(atob(input.cursor)));
      if (cursor.spaceId !== space.id || cursor.parentId !== parentId) throw new Error("Wrong destination");
      position = cursor.position;
      afterId = cursor.id;
    } catch {
      throw new HttpError(400, "invalid_cursor", "The navigation cursor is invalid.");
    }
  }
  const rows = await env.DB.prepare(
    `SELECT p.* FROM pages p WHERE p.workspace_id=? AND p.space_id=? AND p.parent_id IS ?
      AND ${pageStateSql({ templates: "exclude" })}
      AND (?='' OR p.position>? OR (p.position=? AND p.id>?))
      AND p.id NOT IN (
        WITH RECURSIVE hidden(id) AS (
          SELECT page_id FROM page_import_sources WHERE source_role='table_row_detail' AND page_id IS NOT NULL
          UNION SELECT page_id FROM table_row_pages
          UNION ALL SELECT child.id FROM pages child JOIN hidden ON child.parent_id=hidden.id
        ) SELECT id FROM hidden
      ) ORDER BY p.position,p.id LIMIT 51`,
  )
    .bind(access.member.workspace.id, space.id, parentId, afterId, position, position, afterId)
    .all<PageRow>();
  const visible = rows.results.slice(0, 50);
  const last = visible.at(-1);
  const canEdit =
    canEditDocuments(access.scopes, appsUi) &&
    env.NOTION_MARKDOWN_WRITES_ENABLED === "true" &&
    effectiveSpaceRole(access.member.role, space.visibility, space.space_role) !== "viewer";
  return {
    pages: visible.map((page) => ({
      id: page.id,
      title: page.title,
      kind: page.kind,
      parentId: page.parent_id,
      spaceId: space.id,
      ...citation(env, page.id),
      canEdit: canEdit && page.kind === "document",
    })),
    nextCursor:
      rows.results.length > 50 && last
        ? btoa(JSON.stringify({ spaceId: space.id, parentId, position: last.position, id: last.id }))
        : null,
  };
}

function toolMetadata(
  name: string,
  readOnly: boolean,
  destructive = false,
  visibility = isModelTool(name) ? ["model", "app"] : ["app"],
  scopes = TOOL_SCOPES[name],
) {
  return {
    annotations: { readOnlyHint: readOnly, destructiveHint: destructive, idempotentHint: true, openWorldHint: false },
    _meta: { securitySchemes: [{ type: "oauth2", scopes }], ui: { visibility } },
  };
}

function registerPluginUi(
  server: McpServer,
  request: Request,
  env: Env,
  resource: { name: string; uri: string; filename: string; description: string; displayModes: string[] },
) {
  const mimeType = RESOURCE_MIME_TYPE;
  server.registerResource(resource.name, resource.uri, { mimeType }, async () => {
    await currentAccess(request, env, ["pages:read"]);
    const url = new URL(`/plugin-ui/${resource.filename}`, env.BETTER_AUTH_URL);
    const response = await env.ASSETS.fetch(new Request(url));
    if (!response.ok || !response.headers.get("content-type")?.includes("text/html"))
      throw new HttpError(503, "ui_unavailable", "The NoteFlare app is unavailable.");
    const html = await response.text();
    if (!html.includes('name="noteflare-plugin-ui"'))
      throw new HttpError(503, "ui_unavailable", "Build the NoteFlare app bundle first.");
    return {
      contents: [
        {
          uri: resource.uri,
          mimeType,
          text: html,
          _meta: {
            ui: { prefersBorder: true, csp: { connectDomains: [], resourceDomains: [], frameDomains: [] } },
            "openai/ui": { availableDisplayModes: resource.displayModes },
            "openai/widgetDescription": resource.description,
          },
        },
      ],
    };
  });
}

function serverFor(request: Request, env: Env, context: BackgroundContext, access: McpAccess, appsUi: boolean) {
  const canRead = access.scopes.has("pages:read");
  const sidebarOnly = canPrepareSidebarSave(access.scopes);
  const writeAccess = () => currentAccess(request, env, ["pages:write"]);
  const sidebarVisibility = sidebarOnly ? ["app"] : undefined;
  const server = new McpServer(
    { name: "noteflare", version: "1.2.0" },
    canRead ? { capabilities: { extensions: { "openai/mentions": { searchTool: MENTION_SEARCH_TOOL } } } } : undefined,
  );
  const wrap = async (action: () => Promise<unknown>) => {
    try {
      return result(await action());
    } catch (error) {
      return toolError(error, env, access.scopes);
    }
  };
  if (canRead) {
    server.registerTool(
      MENTION_SEARCH_TOOL,
      {
        title: "Find NoteFlare pages",
        ...pluginToolContracts[MENTION_SEARCH_TOOL],
        ...toolMetadata(MENTION_SEARCH_TOOL, true),
      },
      async ({ query }) => {
        try {
          return { content: [], structuredContent: await searchMentions(request, env, query) };
        } catch (error) {
          return toolError(error, env, access.scopes);
        }
      },
    );
    server.registerResource(
      "noteflare-page",
      new ResourceTemplate(`${mentionResourcePrefix}{pageId}`, { list: undefined }),
      { mimeType: "application/json" },
      async (uri, { pageId }) => {
        if (typeof pageId !== "string" || !ID_PATTERN.test(pageId) || uri.href !== mentionResourcePrefix + pageId)
          throw new ResourceNotFoundError(uri.href);
        try {
          const { member } = await currentAccess(request, env, ["pages:read"]);
          const page = await pageForMember(env, member, pageId, false, "live");
          if (page.is_template || (await sidebarHiddenPageIds(env.DB, member.workspace.id, [pageId])).length)
            throw new ResourceNotFoundError(uri.href);
          return {
            contents: [
              {
                uri: uri.href,
                mimeType: "application/json",
                text: JSON.stringify({
                  id: page.id,
                  title: page.title,
                  kind: page.kind,
                  ...citation(env, page.id),
                  readTool: sourceReaders[page.kind],
                }),
              },
            ],
          };
        } catch (error) {
          if (error instanceof HttpError && (error.status === 404 || error.code === "mcp_access_denied"))
            throw new ResourceNotFoundError(uri.href);
          throw error;
        }
      },
    );
    server.registerTool(
      TABLE_COLUMNS_TOOL,
      {
        title: "List table preview columns",
        ...pluginToolContracts[TABLE_COLUMNS_TOOL],
        ...toolMetadata(TABLE_COLUMNS_TOOL, true),
      },
      async (input) => {
        try {
          const current = await currentAccess(request, env, TOOL_SCOPES[TABLE_COLUMNS_TOOL]!);
          const columns = await listTableSourceColumns(env, current.member, current.grantId, input);
          const latest = await currentAccess(request, env, TOOL_SCOPES[TABLE_COLUMNS_TOOL]!);
          const page = await pageForMember(env, latest.member, input.page_id, false, "live");
          if (page.content_epoch !== columns.contentEpoch)
            throw new HttpError(409, "source_changed", "The table changed. Reload its columns.");
          return { content: [], structuredContent: columns };
        } catch (error) {
          return toolError(error, env, access.scopes);
        }
      },
    );
    server.registerTool(
      "fetch_table",
      { title: "Read table", ...pluginToolContracts.fetch_table, ...toolMetadata("fetch_table", true) },
      (input) =>
        wrap(async () => {
          const current = await currentAccess(request, env, TOOL_SCOPES.fetch_table!);
          const value = await fetchTableSource(env, current.member, current.grantId, input);
          const latest = await currentAccess(request, env, TOOL_SCOPES.fetch_table!);
          const page = await pageForMember(env, latest.member, input.page_id);
          if (page.content_epoch !== value.contentEpoch)
            throw new HttpError(409, "source_changed", "The table was restored during retrieval. Start again.");
          return { ...value, ...citation(env, value.id) };
        }),
    );
    server.registerTool(
      "fetch_diagram",
      { title: "Read diagram", ...pluginToolContracts.fetch_diagram, ...toolMetadata("fetch_diagram", true) },
      (input) =>
        wrap(async () => {
          const current = await currentAccess(request, env, TOOL_SCOPES.fetch_diagram!);
          const value = await fetchDiagramSource(env, current.member, current.grantId, input);
          const latest = await currentAccess(request, env, TOOL_SCOPES.fetch_diagram!);
          const page = await pageForMember(env, latest.member, input.page_id);
          if (page.content_epoch !== value.contentEpoch)
            throw new HttpError(409, "source_changed", "The diagram was restored during retrieval. Start again.");
          return { ...value, ...citation(env, value.id) };
        }),
    );
    server.registerTool(
      "search_pages",
      {
        title: "Search pages",
        ...pluginToolContracts.search_pages,
        ...toolMetadata("search_pages", true),
      },
      (input) => wrap(() => searchPageTool(request, env, input)),
    );
    server.registerTool(
      "fetch_page",
      {
        title: "Read document",
        ...pluginToolContracts.fetch_page,
        ...toolMetadata("fetch_page", true),
      },
      (input) => wrap(() => fetchPageTool(request, env, appsUi, input)),
    );
    server.registerTool(
      "list_spaces",
      {
        title: "List spaces",
        ...pluginToolContracts.list_spaces,
        ...toolMetadata("list_spaces", true),
      },
      async () => {
        try {
          return await listSpacesTool(request, env, appsUi);
        } catch (error) {
          return toolError(error, env, access.scopes);
        }
      },
    );
    server.registerTool(
      "list_pages",
      {
        title: "Browse pages",
        ...pluginToolContracts.list_pages,
        ...toolMetadata("list_pages", true),
      },
      (input) => wrap(() => listPagesTool(request, env, appsUi, input)),
    );
    const metadata = toolMetadata("open_noteflare", true, false, sidebarVisibility);
    server.registerTool(
      "open_noteflare",
      {
        title: "Open NoteFlare",
        ...pluginToolContracts.open_noteflare,
        ...metadata,
        _meta: {
          ...metadata["_meta"],
          ui: { ...metadata["_meta"].ui, resourceUri: PLUGIN_UI_URI },
          "openai/ui": { entrypoints: sidebarOnly ? [{ type: "global" }] : [{ type: "global" }, { type: "thread" }] },
        },
      },
      ({ page_id }) =>
        wrap(async () => {
          const current = await currentAccess(request, env, ["pages:read"]);
          const page = page_id ? await pageForMember(env, current.member, page_id) : null;
          return {
            workspace: { id: current.member.workspace.id, name: current.member.workspace.name },
            initialPageId: page?.kind === "document" ? page.id : null,
            linkedPage:
              page && page.kind !== "document"
                ? {
                    id: page.id,
                    title: page.title,
                    kind: page.kind,
                    spaceId: page.space_id ?? `${current.member.workspace.id}-general`,
                    ...citation(env, page.id),
                  }
                : null,
          };
        }),
    );
    const fileTool = "preview_noteflare_diagram_file";
    const fileMetadata = toolMetadata(fileTool, true, false, ["app"]);
    server.registerTool(
      fileTool,
      {
        title: "NoteFlare diagram export",
        description: "Preview a downloaded NoteFlare diagram from the chat.",
        inputSchema: pluginFileInputSchema,
        outputSchema: z.object({}),
        ...fileMetadata,
        _meta: {
          ...fileMetadata["_meta"],
          ui: { ...fileMetadata["_meta"].ui, resourceUri: PLUGIN_DIAGRAM_UI_URI },
          "openai/ui": { entrypoints: [{ type: "file", extensions: [DIAGRAM_PREVIEW_EXTENSION] }] },
        },
      },
      async ({ file }) => {
        try {
          await currentAccess(request, env, ["pages:read"]);
          if (!file.name.toLowerCase().endsWith(DIAGRAM_PREVIEW_EXTENSION))
            throw new HttpError(422, "unsupported_file", "Choose a NoteFlare diagram export.");
          return { content: [], structuredContent: {} };
        } catch (error) {
          return toolError(error, env, access.scopes);
        }
      },
    );
    registerPluginUi(server, request, env, {
      name: "noteflare-editor",
      uri: PLUGIN_UI_URI,
      filename: "noteflare.html",
      description: "Browse NoteFlare documents, inspect tables and diagrams, and save Markdown drafts.",
      displayModes: ["inline", "fullscreen"],
    });
    registerPluginUi(server, request, env, {
      name: "noteflare-diagram-viewer",
      uri: PLUGIN_DIAGRAM_UI_URI,
      filename: "noteflare-diagram.html",
      description: "View the saved layout of a downloaded NoteFlare diagram.",
      displayModes: ["fullscreen"],
    });
  }
  if (TOOL_SCOPES.create_comment!.every((scope) => access.scopes.has(scope)))
    server.registerTool(
      "create_comment",
      {
        title: "Post comment",
        ...pluginToolContracts.create_comment,
        ...toolMetadata("create_comment", false),
      },
      (input) => wrap(() => commentTool(request, env, context, input)),
    );
  if (access.scopes.has("notifications:read"))
    server.registerTool(
      "list_notifications",
      {
        title: "List notifications",
        ...pluginToolContracts.list_notifications,
        ...toolMetadata("list_notifications", true),
      },
      (input) => wrap(() => listNotificationsTool(request, env, input)),
    );
  if (access.scopes.has("notifications:write"))
    server.registerTool(
      "update_notifications",
      {
        title: "Update notifications",
        ...pluginToolContracts.update_notifications,
        ...toolMetadata("update_notifications", false, true),
      },
      (input) => wrap(() => updateNotificationsTool(request, env, context, input)),
    );
  if (sidebarOnly && appsUi) {
    server.registerTool(
      PREPARE_SIDEBAR_SAVE,
      {
        title: "Prepare sidebar save",
        ...pluginToolContracts[PREPARE_SIDEBAR_SAVE],
        ...toolMetadata(PREPARE_SIDEBAR_SAVE, false),
      },
      ({ change }) => wrap(() => prepareReviewedSave(request, env, "sidebar", change)),
    );
    server.registerTool(
      SIDEBAR_SAVE_STATUS,
      {
        title: "Check sidebar save status",
        ...pluginToolContracts[SIDEBAR_SAVE_STATUS],
        ...toolMetadata(SIDEBAR_SAVE_STATUS, true),
      },
      ({ approval_id }) => wrap(() => reviewedSaveStatusTool(request, env, "sidebar", approval_id)),
    );
  }
  if (MCP_PROPOSAL_SCOPES.every((scope) => access.scopes.has(scope))) {
    server.registerTool(
      "propose_create_page",
      {
        title: "Propose a new document",
        ...pluginToolContracts.propose_create_page,
        ...toolMetadata("propose_create_page", false),
      },
      (input) => wrap(() => prepareReviewedSave(request, env, "conversation", { kind: "create", input })),
    );
    server.registerTool(
      "propose_append_page",
      {
        title: "Propose a document append",
        ...pluginToolContracts.propose_append_page,
        ...toolMetadata("propose_append_page", false),
      },
      ({ markdown, ...input }) =>
        wrap(() =>
          prepareReviewedSave(request, env, "conversation", {
            kind: "append",
            input: {
              ...input,
              command: { type: "insert_content", insert_content: { content: markdown, position: { type: "end" } } },
            },
          }),
        ),
    );
    server.registerTool(
      "get_operation_status",
      {
        title: "Check a save proposal",
        ...pluginToolContracts.get_operation_status,
        ...toolMetadata("get_operation_status", true),
      },
      ({ approval_id }) => wrap(() => reviewedSaveStatusTool(request, env, "conversation", approval_id)),
    );
  }
  if (access.scopes.has("pages:write")) {
    server.registerTool(
      "create_page",
      {
        title: "Create document",
        ...pluginToolContracts.create_page,
        ...toolMetadata("create_page", false),
      },
      (input) => wrap(() => createPageTool(writeAccess, env, context, input)),
    );
    server.registerTool(
      "update_page",
      {
        title: "Update document",
        ...pluginToolContracts.update_page,
        ...toolMetadata("update_page", false, true),
      },
      (input) => wrap(() => updatePageTool(writeAccess, env, input)),
    );
  }
  return server;
}

export async function mcpRequest(request: Request, env: Env, context: BackgroundContext) {
  const site = new URL(env.BETTER_AUTH_URL).origin;
  const requestOrigin = request.headers.get("origin");
  if (requestOrigin && requestOrigin !== site) return Response.json({ error: "Invalid Origin." }, { status: 403 });
  if (new URL(request.url).origin !== site) return Response.json({ error: "Invalid host." }, { status: 403 });
  if (request.method !== "POST") return new Response("Method not allowed.", { status: 405 });
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json"))
    return new Response("Expected application/json.", { status: 415 });
  const source = await sourceRateLimitKey(request);
  for (const [binding, retryAfter] of [
    [env.API_SOURCE_BURST_LIMIT, 10],
    [env.API_SOURCE_MINUTE_LIMIT, 60],
  ] as const) {
    if (binding && !(await binding.limit({ key: source })).success)
      return new Response("Too many MCP requests.", {
        status: 429,
        headers: { "retry-after": String(retryAfter), "www-authenticate": mcpBearerChallenge(env) },
      });
  }
  const length = Number(request.headers.get("content-length"));
  if (Number.isFinite(length) && length > MAX_MCP_BODY) return new Response("Request is too large.", { status: 413 });
  const reader = request.clone().body?.getReader();
  if (!reader) return new Response("Expected a JSON request.", { status: 400 });
  const parts: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const part = await reader.read();
    if (part.done) break;
    size += part.value.byteLength;
    if (size > MAX_MCP_BODY) {
      await reader.cancel();
      return new Response("Request is too large.", { status: 413 });
    }
    parts.push(part.value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch {
    body = null;
  }
  const message = jsonObject(body);
  const params = jsonObject(message?.params);
  const name = message?.method === "tools/call" ? params?.name : null;
  const appsUi = supportsAppsUi(jsonObject(params?.["_meta"])?.["io.modelcontextprotocol/clientCapabilities"]);
  const writeTool = name === "create_page" || name === "update_page";
  const sidebarTool = name === PREPARE_SIDEBAR_SAVE || name === SIDEBAR_SAVE_STATUS;
  const proposalTool =
    name === "propose_create_page" || name === "propose_append_page" || name === "get_operation_status";
  const required = typeof name === "string" && Object.hasOwn(TOOL_SCOPES, name) ? TOOL_SCOPES[name]! : [];
  const access = await mcpAccess(request, env);
  if (!access) {
    const bearer = /^Bearer(?:\s|$)/i.test(request.headers.get("authorization") ?? "");
    const granted = bearer ? await mcpTokenGrantScopes(request, env) : null;
    // Known rejected credentials reconnect at the original scope. Additional permissions require a live credential.
    const scope = granted?.length
      ? granted
      : writeTool || proposalTool || !required.length
        ? MCP_DISCOVERY_SCOPES
        : required;
    return new Response("Unauthorized", {
      status: 401,
      headers: {
        "www-authenticate": `${mcpBearerChallenge(env, scope.join(" "))}${bearer ? ', error="invalid_token"' : ""}`,
        "cache-control": "no-store",
      },
    });
  }
  const rate = await consumeFixedWindow(env, `mcp-grant:${access.grantId}`, { window: 60, max: 120 });
  if (!rate.allowed)
    return new Response("Too many MCP requests.", {
      status: 429,
      headers: { "retry-after": String(rate.retryAfter ?? 60) },
    });
  if (
    writeTool &&
    !access.scopes.has("pages:write") &&
    (access.scopes.has("pages:write:sidebar") || access.scopes.has("pages:propose"))
  )
    return new Response("This connection saves through NoteFlare approval.", {
      status: 403,
      headers: { "cache-control": "no-store" },
    });
  if (required.some((scope) => !access.scopes.has(scope)))
    return new Response("Insufficient scope", {
      status: 403,
      headers: {
        "www-authenticate": `${mcpBearerChallenge(env, [...new Set([...access.scopes, ...required])].join(" "))}, error="insufficient_scope"`,
        "cache-control": "no-store",
      },
    });
  const handler = createMcpHandler(
    () => {
      if (!(sidebarTool && canPrepareSidebarSave(access.scopes) && !appsUi))
        return serverFor(request, env, context, access, appsUi);
      const server = new McpServer({ name: "noteflare", version: "1.2.0" }, { capabilities: { tools: {} } });
      server.server.setRequestHandler("tools/call", () => {
        throw new MissingRequiredClientCapabilityError({ requiredCapabilities: APPS_UI_REQUIRED });
      });
      return server;
    },
    {
      legacy: "reject",
      responseMode: "json",
      maxRequestBodySize: MAX_MCP_BODY,
    },
  );
  try {
    return await handler.fetch(request);
  } finally {
    await handler.close();
  }
}
