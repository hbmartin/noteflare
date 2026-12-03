import { z } from "zod";
import { DIAGRAM_PREVIEW_MAX_BYTES } from "../shared/export-format";
import { DIAGRAM_RENDER_MAX_EDGES, DIAGRAM_RENDER_MAX_NODES, renderDiagramSvg } from "../shared/diagram";
import { DIAGRAM_NODE_TYPES } from "../shared/types";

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

export const hostFileResultSchema = z.object({
  contents: z.array(
    z.union([z.object({ uri: z.string(), text: z.string() }), z.object({ uri: z.string(), blob: z.string() })]),
  ),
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
    const bytes = Uint8Array.from(atob(content.blob), (character) => character.charCodeAt(0));
    if (bytes.length > DIAGRAM_PREVIEW_MAX_BYTES) throw previewTooLarge();
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("This file does not contain valid diagram JSON.");
  }
  if (value && typeof value === "object" && "schemaVersion" in value && value.schemaVersion !== 1)
    throw new Error("This diagram export version is unsupported.");
  // Bound collection sizes before traversing untrusted node and edge records.
  if (
    value &&
    typeof value === "object" &&
    (("nodes" in value && Array.isArray(value.nodes) && value.nodes.length > DIAGRAM_RENDER_MAX_NODES) ||
      ("edges" in value && Array.isArray(value.edges) && value.edges.length > DIAGRAM_RENDER_MAX_EDGES))
  )
    throw new Error("This diagram export exceeds the layout limits.");
  const diagram = diagramExport.safeParse(value);
  if (!diagram.success)
    throw new Error("This file could not be read as a NoteFlare diagram, or it exceeds the layout limits.");
  return renderDiagramSvg(diagram.data, { title: filename });
}
