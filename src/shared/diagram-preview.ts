import { z } from "zod";
import { DIAGRAM_PREVIEW_MAX_BYTES } from "./export-format";
import { DIAGRAM_RENDER_MAX_EDGES, DIAGRAM_RENDER_MAX_NODES, tryRenderDiagramSvg } from "./diagram";
import { DIAGRAM_NODE_TYPES } from "./types";

const id = z.string().min(1).max(100);
const label = z.string().max(20_000);
const coordinate = z.number().min(-1_000_000).max(1_000_000);
const dimension = coordinate.min(1);
const color = z.enum(["slate", "blue", "green", "amber", "red", "purple"]);
const handle = z.enum(["top", "right", "bottom", "left"]);
const diagramExport = z.object({
  schemaVersion: z.literal(1),
  pageId: id,
  contentEpoch: z.number().int().nonnegative(),
  sequence: z.number().int().nonnegative(),
  nodes: z
    .array(
      z
        .object({
          id,
          type: z.enum(DIAGRAM_NODE_TYPES),
          label,
          notes: label,
          color,
          x: coordinate,
          y: coordinate,
          width: dimension,
          height: dimension,
          zIndex: coordinate,
          parentId: id.nullable(),
          assetId: id.nullable(),
        })
        .transform((node) => ({
          ...node,
          linkedPageId: null,
          linkedViewId: null,
          references: [],
          mentions: [],
        })),
    )
    .max(DIAGRAM_RENDER_MAX_NODES),
  edges: z
    .array(
      z.object({
        id,
        source: id,
        target: id,
        sourceHandle: handle,
        targetHandle: handle,
        path: z.enum(["straight", "step", "smoothstep"]),
        label,
        color,
        arrow: z.boolean(),
      }),
    )
    .max(DIAGRAM_RENDER_MAX_EDGES),
});

function previewTooLarge() {
  return new Error("This diagram exceeds the 8 MiB preview limit.");
}

export function previewDiagramFile(content: { text: string } | { blob: string }, filename: string) {
  let text;
  if ("text" in content) {
    if (
      content.text.length > DIAGRAM_PREVIEW_MAX_BYTES ||
      new TextEncoder().encode(content.text).length > DIAGRAM_PREVIEW_MAX_BYTES
    )
      throw previewTooLarge();
    text = content.text;
  } else {
    if (content.blob.length > 4 * Math.ceil(DIAGRAM_PREVIEW_MAX_BYTES / 3)) throw previewTooLarge();
    let decoded: string;
    try {
      decoded = atob(content.blob);
    } catch {
      throw new Error("This diagram export could not be decoded.");
    }
    if (decoded.length > DIAGRAM_PREVIEW_MAX_BYTES) throw previewTooLarge();
    try {
      const bytes = Uint8Array.from(decoded, (character) => character.charCodeAt(0));
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new Error("This diagram export could not be decoded.");
    }
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("This file does not contain valid diagram JSON.");
  }
  return renderDiagramPreview(value, filename);
}

export function renderDiagramPreview(value: unknown, filename: string) {
  if (value && typeof value === "object" && "schemaVersion" in value && value.schemaVersion !== 1)
    throw new Error("This diagram export version is unsupported.");
  // Bound collection sizes before traversing untrusted node and edge records.
  if (
    value &&
    typeof value === "object" &&
    (("nodes" in value && Array.isArray(value.nodes) && value.nodes.length > DIAGRAM_RENDER_MAX_NODES) ||
      ("edges" in value && Array.isArray(value.edges) && value.edges.length > DIAGRAM_RENDER_MAX_EDGES))
  )
    throw new Error(
      `The diagram exceeds the layout limits of ${DIAGRAM_RENDER_MAX_NODES.toLocaleString("en-US")} nodes and ${DIAGRAM_RENDER_MAX_EDGES.toLocaleString("en-US")} relationships.`,
    );
  const diagram = diagramExport.safeParse(value);
  if (!diagram.success)
    throw new Error("This file could not be read as a NoteFlare diagram, or it exceeds the layout limits.");
  const result = tryRenderDiagramSvg(diagram.data, { title: filename });
  if (result.error === "svg_too_large") throw new Error("The rendered diagram exceeds the 2 MiB preview limit.");
  if (result.error) throw new Error("This file could not be rendered as a NoteFlare diagram.");
  return result.svg;
}
