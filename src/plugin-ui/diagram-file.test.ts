import { expect, it } from "vitest";
import { previewDiagramFile, renderDiagramPreview } from "../shared/diagram-preview";
import { DIAGRAM_RENDER_MAX_EDGES, DIAGRAM_RENDER_MAX_NODES } from "../shared/diagram";

it("rejects invalid, unsupported, and oversized diagram files", () => {
  expect(() => previewDiagramFile({ text: "broken" }, "diagram")).toThrow("valid diagram JSON");
  expect(() => previewDiagramFile({ text: '{"schemaVersion":2}' }, "diagram")).toThrow("unsupported");
  expect(() => previewDiagramFile({ text: '{"schemaVersion":1,"nodes":[null]}' }, "diagram")).toThrow("layout limits");
  expect(() => previewDiagramFile({ text: "x".repeat(8 * 1024 * 1024 + 1) }, "diagram")).toThrow("8 MiB");
});

it("reports unreadable base64 and invalid UTF-8 as decode errors", () => {
  expect(() => previewDiagramFile({ blob: "%" }, "diagram")).toThrow("could not be decoded");
  expect(() => previewDiagramFile({ blob: btoa("\xff") }, "diagram")).toThrow("could not be decoded");
});

it("reports diagram collection and rendered size limits separately", () => {
  const envelope = { schemaVersion: 1, pageId: "diagram", contentEpoch: 1, sequence: 1 };
  for (const [field, count] of [
    ["nodes", DIAGRAM_RENDER_MAX_NODES],
    ["edges", DIAGRAM_RENDER_MAX_EDGES],
  ] as const) {
    expect(() =>
      renderDiagramPreview({ ...envelope, nodes: [], edges: [], [field]: Array(count + 1).fill(null) }, "diagram"),
    ).toThrow("exceeds the layout limits");
  }
  const node = {
    type: "process",
    color: "blue",
    x: 0,
    y: 0,
    width: 100,
    height: 50,
    zIndex: 0,
    parentId: null,
    assetId: null,
    notes: "",
    label: "",
  };
  const nodes = [
    { ...node, id: "start" },
    { ...node, id: "end", x: 200 },
  ];
  const edges = Array.from({ length: DIAGRAM_RENDER_MAX_EDGES }, (_, index) => ({
    id: `edge-${index}`,
    source: "start",
    target: "end",
    sourceHandle: "right",
    targetHandle: "left",
    path: "straight",
    label: "&".repeat(100),
    arrow: true,
    color: "slate",
  }));
  expect(() => previewDiagramFile({ text: JSON.stringify({ ...envelope, nodes, edges }) }, "diagram")).toThrow(
    "rendered diagram exceeds the 2 MiB preview limit",
  );
});
