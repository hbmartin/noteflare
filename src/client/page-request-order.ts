import type { Page } from "../shared/types";

let latest = 0;

/**
 * A position in one sequence shared by page metadata requests and page removals in this tab. A response to a request
 * that started before a page was removed describes the page from before the removal, so the removal stands even after
 * the page tree has confirmed it and stopped tracking it.
 */
export function pageRequestOrder() {
  latest += 1;
  return latest;
}

/** Only a confirmed creation can admit a new page through a screen callback. */
export type PageChanged = (page: Page, requestedAt: number, source?: "created") => void;

/** Capture the removal fence once, before I/O. Callers only publish their result. */
export function observePage<T = Page>(receive: ((value: T, requestedAt: number) => void) | undefined) {
  const fence = pageRequestOrder();
  return (value: T) => receive?.(value, fence);
}

export function admitCreatedPage(receive: PageChanged) {
  return observePage<Page>((page, fence) => receive(page, fence, "created"));
}
