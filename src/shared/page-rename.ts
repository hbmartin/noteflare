import type { Page } from "./types";

export type RenameReceipt = { operationId: string; pageId: string; committedRevision: number };

// PATCH can still return just the page during a rolling upgrade. A lookup
// without a retained receipt explicitly returns null alongside the live page.
export type RenameResult = { page: Page; receipt?: RenameReceipt | null };
