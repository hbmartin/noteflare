import { escapeHtml } from "./html";
import { DOCX_MIME } from "../shared/docx-metadata";
import { DIAGRAM_PREVIEW_MAX_BYTES, EXPORT_CAPABILITIES, exportFilename } from "../shared/export-format";
import { renderDiagramPreview } from "../shared/diagram-preview";
import type { WorkflowStep } from "cloudflare:workers";
import { tracing } from "cloudflare:workers";
import { correlationHeaders, traced } from "./observability";
import type { DiagramContentEnvelope, DocumentContentEnvelope, ExportFormat, ProseMirrorJson } from "../shared/types";
import { collectLinkedDiagramIds, serializeDocument } from "../shared/document-projection";
import {
  DIAGRAM_THUMBNAIL_HEIGHT,
  DIAGRAM_THUMBNAIL_WIDTH,
  renderDiagramSvg,
  renderEmptyDiagramSvg,
} from "../shared/diagram";
import { createZip, ZipValidationError, type ZipEntry } from "../shared/zip";
import type { Env } from "./env";
import type { JobRow } from "./jobs";
import { inlineImageMime } from "./attachments";
import { HttpError, normalizeFilename } from "./http";
import { deleteR2AttemptArtifacts, deleteR2Prefix } from "./r2";
import { broadcastWorkspaceEvent } from "./workspace-events";
import { tableTemplateSnapshot } from "./table-service";
import { computeRowFormulas } from "../shared/table-computed";
import { copyDownloadArtifact } from "./job-artifacts";
import { isErrorCell, prepareFormulaEvaluation } from "../shared/formula";
import { memberPageVisibleSql, pageStateSql } from "./page-visibility";

const EXPORT_MAX_BYTES = 64 * 1024 * 1024;
const LINKED_DIAGRAM_ASSET_LIMIT = 64;
const PORTABLE_COVER_METADATA_PATH = ".noteflare-page.json";
// Browser Rendering loads the HTML from about:blank, so session-gated attachment URLs never resolve there.
const PDF_INLINE_ASSET_LIMIT = 24 * 1024 * 1024;
// Copied into the static assets by scripts/build-export-assets.mjs so the Worker bundle stays small.
const MERMAID_SCRIPT_PATH = "/export-assets/mermaid.min.js";
const MATH_FONT_PATH = "/export-assets/stix-two-math.woff2";
const MERMAID_BLOCK = '<pre class="mermaid">';
const MERMAID_DONE = "data-noteflare-mermaid-done";
const MERMAID_SCRIPT_IDS = ["noteflare-mermaid", "noteflare-mermaid-run"] as const;
// Invalid diagrams keep their source. The scripts remove themselves so the HTML export doesn't carry them.
const MERMAID_RUN = `(async()=>{try{const m=globalThis.mermaid;if(m){m.initialize({startOnLoad:false,securityLevel:"strict",suppressErrorRendering:true});await m.run({querySelector:"pre.mermaid",suppressErrors:true})}}finally{for(const s of document.querySelectorAll("${MERMAID_SCRIPT_IDS.map((id) => `#${id}`).join(",")}"))s.remove();document.documentElement.setAttribute("${MERMAID_DONE}","")}})();`;
const MERMAID_SOURCE_WARNING = "Mermaid diagrams were exported as source text because they could not be rendered.";

type ExportOptions = { pageId: string; format: ExportFormat; portable: boolean };
type ExportPage = {
  cover_attachment_id?: string | null;
  cover_x?: number;
  cover_y?: number;
  id: string;
  workspace_id: string;
  content_epoch: number;
  kind: "document" | "table" | "diagram";
  title: string;
  is_task_list: number;
};
type ExportAttachment = { id: string; r2_key: string; name: string; mime: string };
type LinkedDiagramAsset = {
  pageId: string;
  path: string;
  sourceHref: string;
  bytes?: Uint8Array;
};
type SerializedExport = {
  document?: ProseMirrorJson;
  html: string;
  markdown?: string;
  json?: string;
  svg?: string;
  assetIds?: ReadonlySet<string>;
  linkedDiagramAssets: LinkedDiagramAsset[];
};

function jsonRecord(value: string) {
  const parsed: unknown = JSON.parse(value);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Export options are invalid.");
  return parsed as Record<string, unknown>;
}

function exportOptions(job: JobRow): ExportOptions {
  const options = jsonRecord(job.options_json);
  if (
    typeof options.pageId !== "string" ||
    !Object.hasOwn(EXPORT_CAPABILITIES, String(options.format)) ||
    typeof options.portable !== "boolean" ||
    (!EXPORT_CAPABILITIES[options.format as ExportFormat].portable && options.portable)
  ) {
    throw new Error("Export options are invalid.");
  }
  return options as ExportOptions;
}

function escapeMarkdownCell(value: string) {
  return value.replaceAll("\\", "\\\\").replaceAll("|", "\\|").replaceAll("\r", "").replaceAll("\n", "<br>");
}

async function assertExportActive(env: Env, job: Pick<JobRow, "id" | "attempt">) {
  const row = await env.DB.prepare(`SELECT status FROM jobs WHERE id = ? AND attempt = ?`)
    .bind(job.id, job.attempt)
    .first<{ status: string }>();
  if (!row || row.status !== "running") {
    throw new Error(row?.status === "canceling" || row?.status === "canceled" ? "Job canceled." : "Job is not active.");
  }
}

async function linkedDiagramAssets(
  env: Env,
  job: Pick<JobRow, "id" | "attempt">,
  page: ExportPage,
  document: ProseMirrorJson,
  thumbnailByteLimit: number | null,
  requestedBy: string,
): Promise<LinkedDiagramAsset[]> {
  const collected = collectLinkedDiagramIds(
    document,
    new Set<string>(),
    thumbnailByteLimit === null ? Number.POSITIVE_INFINITY : LINKED_DIAGRAM_ASSET_LIMIT,
  );
  if (thumbnailByteLimit !== null && collected.truncated) {
    throw new HttpError(
      413,
      "job_failed",
      `The export contains more than ${LINKED_DIAGRAM_ASSET_LIMIT} linked diagrams.`,
    );
  }
  const ids = [...collected.ids];
  if (!ids.length) return [];
  type DiagramRow = {
    id: string;
    title: string;
    thumbnail_r2_key: string | null;
    thumbnail_byte_size: number | null;
  };
  const diagramById = new Map<string, DiagramRow>();
  for (let offset = 0; offset < ids.length; offset += LINKED_DIAGRAM_ASSET_LIMIT) {
    const rows = await env.DB.prepare(
      `SELECT page.id, page.title, projection.thumbnail_r2_key, projection.thumbnail_byte_size
         FROM pages page
         JOIN spaces space ON space.id = page.space_id AND space.workspace_id = page.workspace_id
         JOIN workspace_members member ON member.workspace_id = page.workspace_id AND member.user_id = ?
         LEFT JOIN space_members space_member ON space_member.space_id = space.id AND space_member.user_id = ?
         LEFT JOIN diagram_projections projection
           ON projection.page_id = page.id AND projection.content_epoch = page.content_epoch
        WHERE page.id IN (SELECT value FROM json_each(?))
          AND page.workspace_id = ? AND page.kind = 'diagram'
          AND ${memberPageVisibleSql({ page: "page", role: "member.role", space: "space", grant: "space_member" })}`,
    )
      .bind(
        requestedBy,
        requestedBy,
        JSON.stringify(ids.slice(offset, offset + LINKED_DIAGRAM_ASSET_LIMIT)),
        page.workspace_id,
      )
      .all<DiagramRow>();
    for (const diagram of rows.results) diagramById.set(diagram.id, diagram);
  }
  if (ids.some((id) => !diagramById.has(id))) {
    throw new HttpError(409, "job_failed", "A linked diagram is unavailable for export.");
  }
  const diagrams = ids.map((id) => diagramById.get(id)!);
  const baseUrl = env.BETTER_AUTH_URL.replace(/\/$/, "");
  const assets: LinkedDiagramAsset[] = [];
  const placeholderBytes = new Map<string, Uint8Array>();
  const budgetError = () =>
    new HttpError(
      413,
      "job_failed",
      `Linked diagram thumbnails exceed the ${thumbnailByteLimit! / 1024 / 1024} MiB export asset limit.`,
    );
  if (thumbnailByteLimit !== null) {
    let plannedBytes = 0;
    for (const diagram of diagrams) {
      if (diagram.thumbnail_r2_key) {
        if (
          diagram.thumbnail_byte_size === null ||
          !Number.isSafeInteger(diagram.thumbnail_byte_size) ||
          diagram.thumbnail_byte_size < 0
        ) {
          throw new Error("A linked diagram thumbnail has invalid size metadata.");
        }
        plannedBytes += diagram.thumbnail_byte_size;
      } else {
        const placeholder = new TextEncoder().encode(
          renderEmptyDiagramSvg({
            width: DIAGRAM_THUMBNAIL_WIDTH,
            height: DIAGRAM_THUMBNAIL_HEIGHT,
            title: diagram.title,
          }),
        );
        placeholderBytes.set(diagram.id, placeholder);
        plannedBytes += placeholder.byteLength;
      }
      if (plannedBytes > thumbnailByteLimit) throw budgetError();
    }
  }
  let loadedBytes = 0;
  for (const diagram of diagrams) {
    let bytes: Uint8Array | undefined;
    if (thumbnailByteLimit !== null) {
      if (diagram.thumbnail_r2_key) {
        await assertExportActive(env, job);
        const object = await env.BUCKET.get(diagram.thumbnail_r2_key);
        bytes = object
          ? new Uint8Array(await object.arrayBuffer())
          : new TextEncoder().encode(
              renderEmptyDiagramSvg({
                width: DIAGRAM_THUMBNAIL_WIDTH,
                height: DIAGRAM_THUMBNAIL_HEIGHT,
                title: diagram.title,
              }),
            );
      } else {
        bytes = placeholderBytes.get(diagram.id)!;
      }
      loadedBytes += bytes.byteLength;
      if (loadedBytes > thumbnailByteLimit) throw budgetError();
    }
    assets.push({
      pageId: diagram.id,
      path: `linked-diagrams/${diagram.id}.svg`,
      sourceHref: `${baseUrl}/api/pages/${encodeURIComponent(diagram.id)}/diagram-thumbnail.svg`,
      ...(bytes ? { bytes } : {}),
    });
  }
  return assets;
}

async function documentExport(
  env: Env,
  job: Pick<JobRow, "id" | "attempt">,
  page: ExportPage,
  thumbnailByteLimit: number | null,
  requestedBy: string,
  includeLinkedDiagramThumbnails: boolean,
  serialize = true,
): Promise<SerializedExport> {
  const response = await env.DOCUMENT.getByName(`${page.id}~${page.content_epoch}`).fetch(
    new Request("https://document.internal/content", {
      headers: { "x-notes-internal": env.BETTER_AUTH_SECRET, ...correlationHeaders() },
    }),
  );
  if (!response.ok) throw new Error(`The latest document content could not be flushed (${response.status}).`);
  const envelope = await response.json<DocumentContentEnvelope>();
  if (envelope.pageId !== page.id || envelope.contentEpoch !== page.content_epoch) {
    throw new Error("The document projection did not match the requested page.");
  }
  if (!serialize) return { document: envelope.document, html: "", linkedDiagramAssets: [] };
  const diagramAssets = includeLinkedDiagramThumbnails
    ? await linkedDiagramAssets(env, job, page, envelope.document, thumbnailByteLimit, requestedBy)
    : [];
  const diagramAssetsById = new Map(diagramAssets.map((asset) => [asset.pageId, asset]));
  const baseUrl = env.BETTER_AUTH_URL.replace(/\/$/, "");
  const serialized = serializeDocument(envelope.document, {
    pageHref: (pageId) => `${baseUrl}/?page=${encodeURIComponent(pageId)}`,
    linkedDiagramThumbnailHref: (pageId) => {
      const asset = diagramAssetsById.get(pageId);
      if (!asset) return null;
      return thumbnailByteLimit === null ? asset.sourceHref : asset.path;
    },
  });
  return {
    document: envelope.document,
    markdown: `# ${page.title.replaceAll("\n", " ")}\n\n${serialized.markdown}`,
    html: serialized.html
      .replace("<head>", `<head><title>${escapeHtml(page.title)}</title>`)
      .replace("<body>", `<body><h1>${escapeHtml(page.title)}</h1>`),
    linkedDiagramAssets: diagramAssets,
  };
}

async function tableExport(env: Env, page: ExportPage): Promise<SerializedExport> {
  const snapshot = await tableTemplateSnapshot(env, page.id);
  if (snapshot.relations?.definitions.length)
    throw new HttpError(
      409,
      "relation_format_required",
      "This table contains relations. A compatible format is required before copying or exporting it.",
    );
  const columns = snapshot.columns;
  const members = await env.DB.prepare(
    "SELECT u.id,u.name FROM user u JOIN workspace_members wm ON wm.user_id=u.id WHERE wm.workspace_id=?",
  )
    .bind(page.workspace_id)
    .all<{ id: string; name: string }>();
  const names = new Map([
    ...(snapshot.people ?? []).map((person) => [person.id, person.name] as const),
    ...members.results.map((person) => [person.id, person.name] as const),
  ]);
  const archived = page.is_task_list
    ? new Set(
        (
          await env.DB.prepare(
            "SELECT l.row_id FROM table_row_pages l JOIN table_rows r ON r.id=l.row_id JOIN pages p ON p.id=l.page_id WHERE r.page_id=? AND p.archived_at IS NOT NULL",
          )
            .bind(page.id)
            .all<{ row_id: string }>()
        ).results.map((row) => row.row_id),
      )
    : new Set<string>();
  const markdown = [`# ${page.title.replaceAll("\n", " ")}\n\n`];
  const html = [
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escapeHtml(page.title)}</title><style>body{font:16px/1.55 system-ui,sans-serif;max-width:1100px;margin:40px auto;padding:0 24px;color:#171717}table{border-collapse:collapse;width:100%}th,td{border:1px solid #ccc;padding:7px;text-align:left;vertical-align:top}</style></head><body><h1>${escapeHtml(page.title)}</h1><table><thead><tr>`,
    ...columns.map((column) => `<th>${escapeHtml(column.name)}</th>`),
    "</tr></thead><tbody>",
  ];
  if (columns.length) {
    markdown.push(`| ${columns.map((column) => escapeMarkdownCell(column.name)).join(" | ")} |\n`);
    markdown.push(`| ${columns.map(() => "---").join(" | ")} |\n`);
  }
  const prepared = prepareFormulaEvaluation(columns);
  for (const row of snapshot.rows.sort((a, b) => a.position - b.position || a.id.localeCompare(b.id))) {
    if (archived.has(row.id)) continue;
    const computed =
      row.computedCells ??
      computeRowFormulas({
        tableId: page.id,
        tableRevision: snapshot.revision,
        schemaRevision: 0,
        rowId: row.id,
        rowRevision: row.revision ?? snapshot.revision,
        cells: row.cells,
        properties: columns,
        prepared,
      });
    const values = columns.map((column) => {
      const value = column.type === "formula" ? computed[column.id]?.value : row.cells[column.id];
      if (column.type === "created_time") return new Date(row.createdAt).toISOString();
      if (column.type === "last_edited_time") return new Date(row.editedAt).toISOString();
      if (column.type === "created_by") return row.createdBy ? (names.get(row.createdBy) ?? "Former member") : "";
      if (column.type === "last_edited_by") return row.editedBy ? (names.get(row.editedBy) ?? "Former member") : "";
      if (page.is_task_list && column.id === `${page.id}-assignee` && typeof value === "string")
        return names.get(value) ?? "Former member";
      if (isErrorCell(value)) return `#${value["__err"]}`;
      if (value === null || value === undefined) return "";
      if (["select", "status"].includes(column.type))
        return column.options.find((option) => option.id === value)?.label ?? "Deleted option";
      if (column.type === "multi_select" && Array.isArray(value))
        return value
          .map((optionId) => column.options.find((option) => option.id === optionId)?.label ?? "Deleted option")
          .join(", ");
      if (column.type === "person" && Array.isArray(value))
        return value.map((personId) => names.get(personId) ?? "Former member").join(", ");
      if (Array.isArray(value) || typeof value === "object")
        throw new Error("This property value cannot be exported as a scalar.");
      return String(value);
    });
    markdown.push(`| ${values.map(escapeMarkdownCell).join(" | ")} |\n`);
    html.push(`<tr>${values.map((value) => `<td>${escapeHtml(value).replaceAll("\n", "<br>")}</td>`).join("")}</tr>`);
  }
  html.push("</tbody></table></body></html>");
  return { markdown: markdown.join(""), html: html.join(""), linkedDiagramAssets: [] };
}

async function diagramExport(env: Env, page: ExportPage, preview: boolean): Promise<SerializedExport> {
  const response = await env.DOCUMENT.getByName(`${page.id}~${page.content_epoch}`).fetch(
    new Request("https://document.internal/content", {
      headers: { "x-notes-internal": env.BETTER_AUTH_SECRET, ...correlationHeaders() },
    }),
  );
  if (!response.ok) throw new Error(`The latest diagram content could not be flushed (${response.status}).`);
  const envelope = await response.json<DiagramContentEnvelope>();
  if (envelope.pageId !== page.id || envelope.contentEpoch !== page.content_epoch) {
    throw new Error("The diagram projection did not match the requested page.");
  }
  if (preview) {
    try {
      renderDiagramPreview(envelope);
    } catch (error) {
      const message = error instanceof Error ? error.message : "The diagram could not be previewed.";
      throw new HttpError(422, "job_failed", `${message} Export it as JSON instead.`);
    }
    return { json: JSON.stringify(envelope, null, 2), html: "", linkedDiagramAssets: [] };
  }
  const svg = renderDiagramSvg(envelope, {
    width: 1920,
    height: 1080,
    title: page.title,
    assetHref: (assetId) => `/api/attachments/${assetId}`,
  });
  return {
    json: JSON.stringify(envelope, null, 2),
    svg,
    html: `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(page.title)}</title><style>html,body{margin:0;background:#fff}svg{display:block;width:100%;height:auto}</style></head><body>${svg}</body></html>`,
    assetIds: new Set(envelope.nodes.flatMap((node) => (node.assetId ? [node.assetId] : []))),
    linkedDiagramAssets: [],
  };
}

function uniqueAssetName(name: string, used: Set<string>) {
  const safe = normalizeFilename(name) || "attachment";
  if (!used.has(safe)) {
    used.add(safe);
    return safe;
  }
  const dot = safe.lastIndexOf(".");
  const base = dot > 0 ? safe.slice(0, dot) : safe;
  const extension = dot > 0 ? safe.slice(dot) : "";
  for (let index = 2; ; index += 1) {
    const candidate = `${base}-${index}${extension}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
}

function replaceAttachmentReference(content: string, attachmentId: string, replacement: string) {
  const escapedId = attachmentId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return content.replace(new RegExp(`/api/attachments/${escapedId}(?![\\w-])`, "g"), replacement);
}

export async function cleanupExport(env: Env, job: Pick<JobRow, "id" | "attempt">, stillOwned: () => Promise<boolean>) {
  if (!(await stillOwned())) return;
  await deleteR2AttemptArtifacts(env.BUCKET, `jobs/${job.id}`, job.attempt, "output/");
  if (await stillOwned()) await deleteR2AttemptArtifacts(env.BUCKET, `job-artifacts/${job.id}`, job.attempt);
}

async function portableExport(
  env: Env,
  job: JobRow,
  page: ExportPage,
  format: "markdown" | "html" | "json" | "svg",
  content: string,
  referencedAssetIds?: ReadonlySet<string>,
  extraEntries: ZipEntry[] = [],
) {
  const attachments = await env.DB.prepare(`SELECT id, r2_key, name, mime FROM attachments WHERE page_id = ?`)
    .bind(page.id)
    .all<ExportAttachment>();
  const filename = exportFilename(page.title, format);
  const pagePath = filename.toLowerCase() === PORTABLE_COVER_METADATA_PATH ? "diagram.json" : filename;
  const entries: ZipEntry[] = [...extraEntries];
  const assetManifest: Array<{ id: string; path: string; name: string; mime: string }> = [];
  const used = new Set<string>();
  let rewritten = content;
  let coverPath: string | null = null;
  for (const attachment of attachments.results) {
    if (referencedAssetIds && !referencedAssetIds.has(attachment.id) && attachment.id !== page.cover_attachment_id)
      continue;
    await assertExportActive(env, job);
    const object = await env.BUCKET.get(attachment.r2_key);
    if (!object) throw new HttpError(409, "job_failed", `Attachment ${attachment.name} is missing.`);
    const name = uniqueAssetName(attachment.name, used);
    const relative = format === "json" ? `assets/${attachment.id}/${name}` : `assets/${name}`;
    rewritten = replaceAttachmentReference(
      rewritten,
      attachment.id,
      relative.split("/").map(encodeURIComponent).join("/"),
    );
    if (attachment.id === page.cover_attachment_id) coverPath = relative;
    entries.push({ path: relative, bytes: new Uint8Array(await object.arrayBuffer()) });
    if (format === "json")
      assetManifest.push({ id: attachment.id, path: relative, name: attachment.name, mime: attachment.mime });
  }
  if (coverPath)
    entries.push({
      path: PORTABLE_COVER_METADATA_PATH,
      bytes: new TextEncoder().encode(
        JSON.stringify({
          schema: "noteflare-page-v1",
          page: pagePath,
          cover: { path: coverPath, x: page.cover_x ?? 0.5, y: page.cover_y ?? 0.5 },
        }),
      ),
    });
  if (assetManifest.length) {
    entries.push({
      path: "assets/manifest.json",
      bytes: new TextEncoder().encode(JSON.stringify(assetManifest, null, 2)),
    });
  }
  entries.unshift({
    path: pagePath,
    bytes: new TextEncoder().encode(rewritten),
  });
  try {
    return createZip(entries);
  } catch (error) {
    if (error instanceof ZipValidationError && error.kind === "limit") {
      throw new HttpError(413, "job_failed", error.message);
    }
    throw error;
  }
}

type BrowserInjection = {
  addScriptTag?: { id: string; content: string }[];
  addStyleTag?: { content: string }[];
  waitForSelector?: { selector: string; timeout: number };
};

/** Reads a vendored export asset. The SPA fallback answers a missing file with index.html, so the type is checked. */
async function exportAsset(env: Env, path: string, type: RegExp) {
  try {
    const response = await env.ASSETS.fetch(new Request(new URL(path, env.BETTER_AUTH_URL)));
    if (!response.ok || !type.test(response.headers.get("content-type") ?? "")) {
      await response.body?.cancel();
      return null;
    }
    return new Uint8Array(await response.arrayBuffer());
  } catch {
    return null;
  }
}

/** Embeds the bundled math font so MathML never depends on the renderer's system fonts. */
async function mathFontInjection(env: Env, html: string): Promise<BrowserInjection> {
  if (!html.includes("<math")) return {};
  const font = await exportAsset(env, MATH_FONT_PATH, /^font\/woff2\b/);
  if (!font) return {};
  return {
    addStyleTag: [
      {
        content: `@font-face{font-family:"NoteFlare Math";src:url(data:font/woff2;base64,${base64(font)}) format("woff2")}math{font-family:"NoteFlare Math",math}`,
      },
    ],
  };
}

/** Draws Mermaid blocks in the page before it is captured. Null means the diagrams stay as source. */
async function mermaidInjection(env: Env, html: string): Promise<BrowserInjection | null> {
  if (!html.includes(MERMAID_BLOCK)) return {};
  const script = await exportAsset(env, MERMAID_SCRIPT_PATH, /javascript/);
  if (!script) return null;
  return {
    addScriptTag: [
      { id: MERMAID_SCRIPT_IDS[0], content: new TextDecoder().decode(script) },
      { id: MERMAID_SCRIPT_IDS[1], content: MERMAID_RUN },
    ],
    waitForSelector: { selector: `html[${MERMAID_DONE}]`, timeout: 30_000 },
  };
}

async function renderPdf(env: Env, browser: BrowserRun, html: string, landscape: boolean) {
  const warnings: string[] = [];
  const font = await mathFontInjection(env, html);
  const mermaid = await mermaidInjection(env, html);
  const render = (injection: BrowserInjection) =>
    browser.quickAction("pdf", {
      html,
      pdfOptions: {
        format: "a4",
        landscape,
        printBackground: true,
        margin: { top: "24mm", right: "18mm", bottom: "24mm", left: "18mm" },
      },
      ...injection,
    });
  if (mermaid?.addScriptTag) {
    const response = await render({ ...font, ...mermaid }).catch(() => null);
    if (response?.ok) return { response, warnings };
    await response?.body?.cancel();
  }
  if (mermaid?.addScriptTag || mermaid === null) warnings.push(MERMAID_SOURCE_WARNING);
  return { response: await render(font), warnings };
}

/** Replaces Mermaid source with drawn SVG in an HTML export. Any failure keeps the source. */
async function bakeMermaidHtml(env: Env, html: string) {
  if (!env.BROWSER || !html.includes(MERMAID_BLOCK)) return { html, warnings: [] };
  const mermaid = await mermaidInjection(env, html);
  if (mermaid?.addScriptTag) {
    try {
      const response = await env.BROWSER.quickAction("content", {
        html,
        rejectResourceTypes: ["image", "media", "font"],
        ...mermaid,
      });
      if (response.ok) {
        const body = await response.json<{ success?: boolean; result?: unknown }>();
        const result = body.success === true && typeof body.result === "string" ? body.result : "";
        if (result.includes(MERMAID_DONE) && !MERMAID_SCRIPT_IDS.some((id) => result.includes(`id="${id}"`))) {
          return { html: result.replace(` ${MERMAID_DONE}=""`, ""), warnings: [] };
        }
      } else await response.body?.cancel();
    } catch {
      // Keep the source below.
    }
  }
  return { html, warnings: [MERMAID_SOURCE_WARNING] };
}

function base64(bytes: Uint8Array) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

async function browserExportHtml(
  env: Env,
  job: JobRow,
  page: ExportPage,
  html: string,
  linkedDiagrams: LinkedDiagramAsset[] = [],
) {
  const attachments = await env.DB.prepare(`SELECT id, r2_key, name, mime FROM attachments WHERE page_id = ?`)
    .bind(page.id)
    .all<ExportAttachment>();
  const referenced = new Set([...html.matchAll(/\b(?:src|href)="([^"]*)"/g)].map((match) => match[1]!));
  const replacements = new Map<string, string>();
  let inlined = 0;
  for (const diagram of linkedDiagrams) {
    if (!diagram.bytes || !referenced.has(diagram.path)) continue;
    inlined += diagram.bytes.byteLength;
    replacements.set(diagram.path, `data:image/svg+xml;base64,${base64(diagram.bytes)}`);
  }
  for (const attachment of attachments.results) {
    const relative = `/api/attachments/${attachment.id}`;
    if (!referenced.has(relative)) continue;
    await assertExportActive(env, job);
    let replacement = `${env.BETTER_AUTH_URL}${relative}`;
    const imageMime = inlineImageMime(attachment.mime);
    if (imageMime) {
      const object = await env.BUCKET.get(attachment.r2_key);
      if (!object) throw new HttpError(409, "job_failed", `Attachment ${attachment.name} is missing.`);
      if (inlined + object.size > PDF_INLINE_ASSET_LIMIT) {
        throw new HttpError(413, "job_failed", "PDF images exceed the 24 MiB inline asset limit.");
      }
      inlined += object.size;
      replacement = `data:${imageMime};base64,${base64(new Uint8Array(await object.arrayBuffer()))}`;
    }
    replacements.set(relative, escapeHtml(replacement));
  }
  return html.replace(/\b(src|href)="([^"]*)"/g, (attribute, name: string, value: string) => {
    const replacement = replacements.get(value);
    return replacement === undefined ? attribute : `${name}="${replacement}"`;
  });
}

export function runExport(env: Env, job: JobRow, step: Pick<WorkflowStep, "do">) {
  return traced(tracing, "notes.job.export", { "notes.job_id": job.id, "notes.job_attempt": job.attempt }, () =>
    runExportObserved(env, job, step),
  );
}

async function runExportObserved(env: Env, job: JobRow, step: Pick<WorkflowStep, "do">) {
  const options = exportOptions(job);
  const artifact = await step.do("render export", async () => {
    await assertExportActive(env, job);
    await deleteR2Prefix(env.BUCKET, `jobs/${job.id}/attempts/${job.attempt}/output/`);
    const page = await env.DB.prepare(
      `SELECT id, workspace_id, content_epoch, kind, title, is_task_list, cover_attachment_id, cover_x, cover_y FROM pages
        WHERE id = ? AND workspace_id = ? AND space_id = ? AND ${pageStateSql({ page: "", archived: "include", templates: "exclude" })}`,
    )
      .bind(options.pageId, job.workspace_id, job.space_id)
      .first<ExportPage>();
    if (!page) throw new HttpError(409, "job_failed", "The page is no longer available for export.");
    if (!EXPORT_CAPABILITIES[options.format].kinds.includes(page.kind))
      throw new HttpError(422, "job_failed", "That format is not available for this page kind.");
    const filename = exportFilename(page.title, options.format, options.portable);
    const serialized =
      page.kind === "document"
        ? await documentExport(
            env,
            job,
            page,
            options.format === "pdf"
              ? PDF_INLINE_ASSET_LIMIT
              : options.portable && options.format === "html"
                ? EXPORT_MAX_BYTES
                : null,
            job.requested_by,
            options.format === "html" || options.format === "pdf",
            options.format !== "docx",
          )
        : page.kind === "diagram"
          ? await diagramExport(env, page, options.format === "diagram-preview")
          : await tableExport(env, page);
    if (page.cover_attachment_id) {
      const coverUrl = `/api/attachments/${page.cover_attachment_id}`;
      const start = "<!-- noteflare-cover:start -->",
        end = "<!-- noteflare-cover:end -->";
      serialized.html = serialized.html.replace(
        "<body>",
        `<body>${start}<img src="${escapeHtml(coverUrl)}" alt="Page cover" style="width:100%;height:280px;object-fit:cover;object-position:${(page.cover_x ?? 0.5) * 100}% ${(page.cover_y ?? 0.5) * 100}%">${end}`,
      );
      if (serialized.markdown)
        serialized.markdown = `${start}\n![Page cover](${coverUrl})\n${end}\n\n${serialized.markdown}`;
      if (serialized.json)
        serialized.json = JSON.stringify(
          {
            ...JSON.parse(serialized.json),
            cover: { attachmentId: page.cover_attachment_id, x: page.cover_x ?? 0.5, y: page.cover_y ?? 0.5 },
          },
          null,
          2,
        );
      if (serialized.document && options.format === "docx")
        serialized.document = {
          ...serialized.document,
          content: [
            {
              type: "blockContainer",
              attrs: { id: crypto.randomUUID() },
              content: [{ type: "image", attrs: { url: coverUrl, caption: "Page cover" } }],
            },
            ...(serialized.document.content ?? []),
          ],
        };
    }
    const diagramAssets = serialized.linkedDiagramAssets;
    await assertExportActive(env, job);
    let bytes: Uint8Array;
    let contentType: string;
    let warnings: string[] = [];
    if (options.format === "docx") {
      if (page.kind !== "document" || !serialized.document)
        throw new HttpError(422, "job_failed", "Word export is only available for document pages.");
      const { writeDocx } = await import("./docx");
      const result = await writeDocx(serialized.document, page.title, env.BETTER_AUTH_URL, async (url) => {
        await assertExportActive(env, job);
        let pathname: string;
        try {
          const parsed = new URL(url, env.BETTER_AUTH_URL);
          if (parsed.origin !== new URL(env.BETTER_AUTH_URL).origin) return null;
          pathname = parsed.pathname;
        } catch {
          return null;
        }
        const id = /^\/api\/attachments\/([^/]+)$/.exec(pathname)?.[1];
        if (!id) return null;
        const attachment = await env.DB.prepare(
          `SELECT id, r2_key, name, mime FROM attachments WHERE id = ? AND page_id = ?`,
        )
          .bind(id, page.id)
          .first<ExportAttachment>();
        if (!attachment) return null;
        const mime = inlineImageMime(attachment.mime);
        if (!mime || !["image/png", "image/jpeg", "image/gif"].includes(mime)) return null;
        const asset = await env.BUCKET.get(attachment.r2_key);
        if (!asset) return null;
        if (asset.size > PDF_INLINE_ASSET_LIMIT)
          throw new HttpError(413, "job_failed", "Embedded Word images exceed the 24 MiB limit.");
        return { bytes: new Uint8Array(await asset.arrayBuffer()), mime };
      });
      bytes = result.bytes;
      warnings = result.warnings;
      contentType = DOCX_MIME;
    } else if (options.format === "pdf") {
      if (!env.BROWSER) throw new Error("PDF export is not configured.");
      const rendered = await renderPdf(
        env,
        env.BROWSER,
        await browserExportHtml(env, job, page, serialized.html, diagramAssets),
        page.kind === "diagram",
      );
      const response = rendered.response;
      warnings = rendered.warnings;
      if (!response.ok) throw new Error(`PDF rendering failed (${response.status}).`);
      bytes = new Uint8Array(await response.arrayBuffer());
      contentType = "application/pdf";
    } else if (options.format === "png") {
      if (!env.BROWSER || page.kind !== "diagram") throw new Error("PNG export is not configured.");
      const response = await env.BROWSER.quickAction("screenshot", {
        html: await browserExportHtml(env, job, page, serialized.html),
        screenshotOptions: { type: "png", fullPage: true },
      });
      if (!response.ok) throw new Error(`PNG rendering failed (${response.status}).`);
      bytes = new Uint8Array(await response.arrayBuffer());
      contentType = "image/png";
    } else if (options.format === "diagram-preview") {
      if (!serialized.json) throw new HttpError(422, "job_failed", "The diagram could not be exported.");
      bytes = new TextEncoder().encode(serialized.json);
      if (bytes.byteLength > DIAGRAM_PREVIEW_MAX_BYTES)
        throw new HttpError(413, "job_failed", "The ChatGPT diagram preview exceeds 8 MiB. Export it as JSON instead.");
      contentType = "application/json; charset=utf-8";
    } else {
      if (options.format === "html" && page.kind === "document") {
        const baked = await bakeMermaidHtml(env, serialized.html);
        serialized.html = baked.html;
        warnings = baked.warnings;
        await assertExportActive(env, job);
      }
      const content =
        options.format === "markdown"
          ? "markdown" in serialized
            ? serialized.markdown
            : ""
          : options.format === "html"
            ? serialized.html
            : options.format === "json" && "json" in serialized
              ? serialized.json
              : options.format === "svg" && "svg" in serialized
                ? serialized.svg
                : "";
      if (!content) throw new HttpError(422, "job_failed", "That format is not available for this page kind.");
      if (options.portable) {
        bytes = await portableExport(
          env,
          job,
          page,
          options.format,
          content,
          "assetIds" in serialized ? serialized.assetIds : undefined,
          diagramAssets.flatMap((asset) => (asset.bytes ? [{ path: asset.path, bytes: asset.bytes }] : [])),
        );
        contentType = "application/zip";
      } else {
        bytes = new TextEncoder().encode(content);
        contentType =
          options.format === "markdown"
            ? "text/markdown; charset=utf-8"
            : options.format === "html"
              ? "text/html; charset=utf-8"
              : options.format === "json"
                ? "application/json; charset=utf-8"
                : "image/svg+xml; charset=utf-8";
      }
    }
    if (!bytes.byteLength) throw new Error("The export produced an empty file.");
    if (bytes.byteLength > EXPORT_MAX_BYTES)
      throw new HttpError(413, "job_failed", "The export exceeds the 64 MiB limit.");
    const outputKey = `jobs/${job.id}/attempts/${job.attempt}/output/artifact`;
    await env.BUCKET.put(outputKey, bytes, {
      httpMetadata: { contentType },
      customMetadata: { filename, pageId: page.id, jobId: job.id },
    });
    return { outputKey, filename, byteLength: bytes.byteLength, warnings };
  });
  await step.do("publish export", async () => {
    // A previous ambiguous D1 response may already have committed this attempt.
    if (
      await env.DB.prepare(
        "SELECT 1 FROM jobs WHERE id=? AND attempt=? AND status='succeeded' AND output_key IS NOT NULL",
      )
        .bind(job.id, job.attempt)
        .first()
    )
      return;
    await assertExportActive(env, job);
    const download = await copyDownloadArtifact(env.BUCKET, job, artifact.outputKey);
    await assertExportActive(env, job);
    const result = await env.DB.prepare(
      `UPDATE jobs SET status = 'succeeded', output_key = ?, progress_current = 2, progress_total = 2,
         progress_label = 'Complete', result_json = ?, expires_at = ?, error_code = NULL, error_message = NULL,
         updated_at = ? WHERE id = ? AND attempt = ? AND status = 'running'`,
    )
      .bind(
        download.key,
        JSON.stringify({ warnings: artifact.warnings, filename: artifact.filename, byteLength: artifact.byteLength }),
        download.expiresAt,
        download.publishedAt,
        job.id,
        job.attempt,
      )
      .run();
    if (!result.meta.changes) {
      await env.BUCKET.delete(download.key);
      throw new Error("job_artifact_publication_fenced");
    }
    await broadcastWorkspaceEvent(env, job.workspace_id, { type: "jobs-invalidated" });
  });
}
