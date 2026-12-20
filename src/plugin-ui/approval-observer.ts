import type { PluginApi } from "./api";

type Status = Awaited<ReturnType<PluginApi["sidebarSaveStatus"]>>;

/** Share a status read across active review, dismissal and host return.
 * A new host connection owns an independent observer. No writes or timers. */
export class ApprovalObserver {
  private readonly reads = new Map<string, Promise<Status>>();
  read(api: PluginApi, id: string) {
    const pending = this.reads.get(id);
    if (pending) return pending;
    const result = api.sidebarSaveStatus(id).finally(() => this.reads.delete(id));
    this.reads.set(id, result);
    return result;
  }
}

export function onReviewReturn(check: () => void) {
  const visible = () => {
    if (document.visibilityState !== "hidden") check();
  };
  window.addEventListener("focus", visible);
  document.addEventListener("visibilitychange", visible);
  return () => {
    window.removeEventListener("focus", visible);
    document.removeEventListener("visibilitychange", visible);
  };
}
