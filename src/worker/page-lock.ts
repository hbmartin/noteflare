type Lockable = { locked_at?: number | null };

export function permitsContentChange(page: Lockable, requested?: boolean) {
  return !page.locked_at || requested === false;
}

type LockCommand = {
  pageId: string;
  workspaceId: string;
  actor: string;
  locked: boolean;
  timestamp: number;
} & ({ kind: "standalone"; revision: number } | { kind: "combined" });

/** A standalone lock consumes a revision here. A combined edit consumes it
 * once in the enclosing atomic page batch, even when the lock is unchanged. */
export function preparePageLock(db: D1Database, command: LockCommand) {
  const { locked, timestamp, actor, pageId, workspaceId } = command;
  const at = locked ? timestamp : null;
  const by = locked ? actor : null;
  if (command.kind === "standalone")
    return db
      .prepare(`UPDATE pages SET locked_at=?,locked_by=?,revision=revision+1
      WHERE id=? AND workspace_id=? AND revision=? AND archived_at IS NULL`)
      .bind(at, by, pageId, workspaceId, command.revision);
  return db
    .prepare(`UPDATE pages SET locked_at=?,locked_by=?
    WHERE id=? AND workspace_id=? AND (locked_at IS NULL) <> (? IS NULL)`)
    .bind(at, by, pageId, workspaceId, at);
}
