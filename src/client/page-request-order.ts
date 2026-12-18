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

/**
 * Publishes page metadata an open page received. `requestedAt` is the {@link pageRequestOrder} position taken when
 * the request was sent, if the metadata came from one.
 */
export type PageChanged = (page: Page, requestedAt?: number) => void;
