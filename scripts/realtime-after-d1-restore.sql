-- Run once after D1 is restored with Time Travel or switched to a restored copy: after migrations, before
-- application traffic resumes, against the database the live Worker uses. docs/BACKUP_AND_RECOVERY.md has the
-- command and the checks around it.
--
-- Open tabs, document rooms and workspace coordinators keep page and live-access revisions from history the
-- restored D1 no longer has, and each trusts the highest revision it has seen. Revisions grow by one per change,
-- far more slowly than the clock, so both kinds are lifted to at least the current time in milliseconds. That is
-- above anything any earlier history reached, including history from before an earlier run of this file, which a
-- restore from an older backup can bring back.
--
-- Every workspace gets a workspace-wide live-access revision. Delivering it reconnects each open live connection
-- once, and rooms then accept connections D1 authorizes and read page locks from the restored D1.
INSERT INTO realtime_revocations(workspace_id,revision,workspace_revision)
SELECT id,CAST(ROUND((julianday('now')-2440587.5)*86400000) AS INTEGER),
  CAST(ROUND((julianday('now')-2440587.5)*86400000) AS INTEGER) FROM workspaces WHERE true
ON CONFLICT(workspace_id) DO UPDATE SET
  revision=max(revision,excluded.revision),
  workspace_revision=max(workspace_revision,excluded.workspace_revision);
-- Every page revision is lifted the same way, so open tabs, page tree refreshes and rooms take the restored
-- metadata, such as an unlock, over what they kept. A title save started from discarded metadata reports a
-- conflict. Semantic search reindexes a page whenever its revision changes, which this change doesn't call for, so
-- its state is copied aside and put back unchanged.
DROP TABLE IF EXISTS restore_semantic_dirty;
CREATE TABLE restore_semantic_dirty AS SELECT * FROM semantic_dirty;
UPDATE pages SET revision=max(revision+1,CAST(ROUND((julianday('now')-2440587.5)*86400000) AS INTEGER));
DELETE FROM semantic_dirty WHERE page_id NOT IN (SELECT page_id FROM restore_semantic_dirty);
UPDATE semantic_dirty SET workspace_id=kept.workspace_id,generation=kept.generation,updated_at=kept.updated_at,
  pending=kept.pending
FROM restore_semantic_dirty kept WHERE kept.page_id=semantic_dirty.page_id;
DROP TABLE restore_semantic_dirty;
