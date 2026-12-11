import { describe, expect, it } from "vitest";
import { untypedTransferFiles, withDetectedType } from "./file-type";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);

function transfer(types: string[], files: File[]) {
  return {
    types,
    items: files.map((file) => ({ kind: "file", type: file.type, getAsFile: () => file })),
  } as unknown as DataTransfer;
}

describe("detected file types", () => {
  it("re-types an untyped photo and keeps its name, contents and date", async () => {
    const original = new File([PNG], "IMG_0042", { type: "", lastModified: 1_700_000_000_000 });
    const typed = await withDetectedType(original);
    expect(typed).not.toBe(original);
    expect(typed).toMatchObject({ name: "IMG_0042", type: "image/png", lastModified: 1_700_000_000_000 });
    expect(new Uint8Array(await typed.arrayBuffer())).toEqual(PNG);
  });

  it("leaves typed, unrecognized and unreadable files alone", async () => {
    const typed = new File([PNG], "a.png", { type: "image/png" });
    expect(await withDetectedType(typed)).toBe(typed);
    const unknown = new File(["plain words"], "notes", { type: "application/octet-stream" });
    expect(await withDetectedType(unknown)).toBe(unknown);
    const unreadable = new File([PNG], "broken", { type: "" });
    unreadable.slice = () => {
      throw new Error("gone");
    };
    expect(await withDetectedType(unreadable)).toBe(unreadable);
  });

  it("intercepts only file transfers BlockNote inserts as files that include an untyped file", () => {
    const untyped = new File([PNG], "photo", { type: "" });
    const typed = new File([PNG], "photo.png", { type: "image/png" });
    expect(untypedTransferFiles(transfer(["Files"], [typed, untyped]))).toEqual([typed, untyped]);
    expect(untypedTransferFiles(transfer(["Files"], [typed]))).toBeNull();
    // Pasted text wins over files in BlockNote, so mixed transfers are left to it.
    expect(untypedTransferFiles(transfer(["text/html", "Files"], [untyped]))).toBeNull();
    expect(untypedTransferFiles(transfer(["text/plain"], []))).toBeNull();
    expect(untypedTransferFiles(null)).toBeNull();
  });
});
