import { expect, it } from "vitest";
import { previewDiagramFile } from "./diagram-file";

it("rejects invalid, unsupported, and oversized diagram files", () => {
  expect(() => previewDiagramFile({ text: "broken" }, "diagram")).toThrow("valid diagram JSON");
  expect(() => previewDiagramFile({ text: '{"schemaVersion":2}' }, "diagram")).toThrow("unsupported");
  expect(() => previewDiagramFile({ text: '{"schemaVersion":1,"nodes":[null]}' }, "diagram")).toThrow("layout limits");
  expect(() => previewDiagramFile({ text: "x".repeat(8 * 1024 * 1024 + 1) }, "diagram")).toThrow("8 MiB");
});
