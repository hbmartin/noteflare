-- Run once after D1 is restored with Time Travel or switched to a restored copy: after migrations, before
-- application traffic resumes, against the database the live Worker uses. docs/BACKUP_AND_RECOVERY.md has the
-- command and the checks around it.
--
-- Open tabs, document rooms and workspace coordinators keep page and live-access revisions from history the
-- restored D1 no longer has, and each trusts the highest revision it has seen. Both kinds are lifted to at least the
-- current time in milliseconds. Revisions grow by one per change, far more slowly than the clock, so that is above
-- anything history reached since this file stopped adding the clock to page revisions. Page revisions also go above
-- the highest page revision D1 had before the restore, which the operator records first in restore_revision_floor.
-- That covers history from runs that added the clock, which a restore from an older backup can bring back.
--
-- Stop here, before anything changes, unless the floor was recorded. A missing table fails to resolve, and an empty
-- one fails the NOT NULL constraint.
DROP TABLE IF EXISTS restore_floor_check;
CREATE TABLE restore_floor_check(revision INTEGER NOT NULL);
INSERT INTO restore_floor_check SELECT max(revision) FROM restore_revision_floor;
-- Every workspace gets a workspace-wide live-access revision. Delivering it reconnects each open live connection
-- once, and rooms then accept connections D1 authorizes and read page locks from the restored D1.
INSERT INTO realtime_revocations(workspace_id,revision,workspace_revision)
SELECT id,CAST(ROUND((julianday('now')-2440587.5)*86400000) AS INTEGER),
  CAST(ROUND((julianday('now')-2440587.5)*86400000) AS INTEGER) FROM workspaces WHERE true
ON CONFLICT(workspace_id) DO UPDATE SET
  revision=max(revision,excluded.revision),
  workspace_revision=max(workspace_revision,excluded.workspace_revision);
-- Every page revision is lifted, so open tabs, page tree refreshes and rooms take the restored metadata, such as an
-- unlock, over what they kept. A title save started from discarded metadata reports a conflict. Semantic search
-- reindexes a page whenever its revision changes, which this change doesn't call for, so its state is copied aside
-- and put back unchanged. AI Writing uses a document or diagram's semantic evidence only at the page revision it
-- was indexed at, so an index that was current moves with its page. Tables are indexed at their own revision.
DROP TABLE IF EXISTS restore_semantic_dirty;
CREATE TABLE restore_semantic_dirty AS SELECT * FROM semantic_dirty;
DROP TABLE IF EXISTS restore_page_revision;
CREATE TABLE restore_page_revision AS SELECT id,revision FROM pages;
UPDATE pages SET revision=max(revision+1,CAST(ROUND((julianday('now')-2440587.5)*86400000) AS INTEGER),
  (SELECT revision+1 FROM restore_floor_check));
DELETE FROM semantic_dirty WHERE page_id NOT IN (SELECT page_id FROM restore_semantic_dirty);
UPDATE semantic_dirty SET workspace_id=kept.workspace_id,generation=kept.generation,updated_at=kept.updated_at,
  pending=kept.pending
FROM restore_semantic_dirty kept WHERE kept.page_id=semantic_dirty.page_id;
UPDATE semantic_documents SET revision=p.revision
FROM pages p JOIN restore_page_revision old ON old.id=p.id
WHERE semantic_documents.page_id=p.id AND p.kind<>'table' AND semantic_documents.revision=old.revision;
DROP TABLE restore_page_revision;
DROP TABLE restore_semantic_dirty;
DROP TABLE restore_floor_check;
DROP TABLE restore_revision_floor;
