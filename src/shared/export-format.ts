import type { ExportFormat } from "./types";
import type { PageKind } from "./page-kind";
import { filenameWithSuffix } from "./filename";
export const DIAGRAM_PREVIEW_EXTENSION = ".noteflare-diagram";
export const DIAGRAM_PREVIEW_MAX_BYTES = 8 * 1024 * 1024;

const exportExtension = /\.(?:md|html|json|svg|png|pdf|docx|zip|noteflare-diagram)$/i;
const portableSuffix = /-(?:markdown|html|json|svg)\.zip$/i;

export function exportFilename(title: string, format: ExportFormat, portable = false) {
  const suffix = portable
    ? `-${format}.zip`
    : format === "markdown"
      ? ".md"
      : format === "diagram-preview"
        ? DIAGRAM_PREVIEW_EXTENSION
        : `.${format}`;
  const trimmed = title.trim();
  const stem = trimmed.replace(exportExtension, "").trim();
  return filenameWithSuffix(stem || (trimmed ? "Untitled" : "download"), suffix);
}

export function exportDownloadFilename(filename: string) {
  const suffix = filename.match(portableSuffix)?.[0] ?? filename.match(exportExtension)?.[0];
  return suffix ? filenameWithSuffix(filename.slice(0, -suffix.length), suffix) : filename;
}

export const EXPORT_CAPABILITIES: Record<
  ExportFormat,
  { portable: boolean; kinds: readonly PageKind[]; browser: boolean }
> = {
  markdown: { portable: true, kinds: ["document", "table"], browser: false },
  html: { portable: true, kinds: ["document", "table"], browser: false },
  pdf: { portable: false, kinds: ["document", "table", "diagram"], browser: true },
  docx: { portable: false, kinds: ["document"], browser: false },
  json: { portable: true, kinds: ["diagram"], browser: false },
  "diagram-preview": { portable: false, kinds: ["diagram"], browser: false },
  svg: { portable: true, kinds: ["diagram"], browser: false },
  png: { portable: false, kinds: ["diagram"], browser: true },
};
