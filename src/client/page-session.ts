export type LockNotice = { locked: boolean; revision: number };

/** A delayed notice cannot overrule a later one. On conflicting reports of the
 * same revision keep the restriction until the next authoritative observation. */
export function newerLock(previous: LockNotice | null, next: LockNotice) {
  if (previous && (previous.revision > next.revision || (previous.revision === next.revision && previous.locked)))
    return previous;
  return next;
}

export function sessionLock(metadata: LockNotice, room: LockNotice | null) {
  if (!room || room.revision < metadata.revision || room.locked === metadata.locked)
    return { locked: metadata.locked, target: null };
  return { locked: room.locked || room.revision === metadata.revision, target: room.revision };
}

export function pagePermissions(input: {
  editor: boolean;
  synced: boolean;
  locked: boolean;
  metadataLocked: boolean;
  restricted: boolean;
  reading?: boolean;
  task?: boolean;
}) {
  const writable = input.editor && input.synced && !input.locked && !input.restricted;
  const content = writable && !input.reading;
  return { writable, content, title: content && !input.task && !input.metadataLocked };
}
