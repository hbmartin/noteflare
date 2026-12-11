import { detectMediaType, FILE_SIGNATURE_BYTES, isGenericMediaType } from "../shared/file-signature";

/**
 * Returns the file with its type filled in from its first bytes when it arrived without a specific one.
 * Name, contents and modification time are kept; a file that cannot be read is returned unchanged.
 */
export async function withDetectedType(file: File): Promise<File> {
  if (!isGenericMediaType(file.type)) return file;
  try {
    const type = detectMediaType(new Uint8Array(await file.slice(0, FILE_SIGNATURE_BYTES).arrayBuffer()));
    return type ? new File([file], file.name, { type, lastModified: file.lastModified }) : file;
  } catch {
    return file;
  }
}

/** Data types BlockNote handles ahead of files, so a transfer carrying any of them is not a file insertion. */
const PREFERRED_TYPES = ["vscode-editor-data", "blocknote/html", "text/markdown", "text/html", "text/plain"];

/**
 * The files of a drop or paste that BlockNote would insert as file blocks, when at least one of them has no
 * specific type; otherwise null and the event is left alone.
 */
export function untypedTransferFiles(transfer: Pick<DataTransfer, "types" | "items"> | null) {
  if (!transfer || !transfer.types.includes("Files")) return null;
  if (PREFERRED_TYPES.some((type) => transfer.types.includes(type))) return null;
  const items = Array.from(transfer.items).filter((item) => item.kind === "file");
  if (!items.some((item) => isGenericMediaType(item.type))) return null;
  const files = items.map((item) => item.getAsFile()).filter((file): file is File => file !== null);
  return files.length ? files : null;
}
