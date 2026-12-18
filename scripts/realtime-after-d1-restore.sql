-- Run once after D1 is restored with Time Travel or switched to a restored copy: after migrations, before
-- application traffic resumes, against the database the Worker will use. docs/BACKUP_AND_RECOVERY.md has the
-- command and the checks around it.
--
-- Open tabs, document rooms and workspace coordinators keep page and live-access revisions from history the
-- restored D1 no longer has, and each trusts the highest revision it has seen. Revisions grow by one per change,
-- far more slowly than the clock, so both statements move them by the current time in milliseconds, past anything
-- that history reached.
--
-- Every workspace gets a workspace-wide live-access revision. Delivering it reconnects each open live connection
-- once, and rooms then accept connections D1 authorizes and read page locks from the restored D1.
INSERT INTO realtime_revocations(workspace_id,revision,workspace_revision)
SELECT id,unixepoch()*1000,unixepoch()*1000 FROM workspaces WHERE true
ON CONFLICT(workspace_id) DO UPDATE SET
  revision=max(revision,excluded.revision),
  workspace_revision=max(workspace_revision,excluded.workspace_revision);
-- Every page revision moves up by the same amount, so open tabs, page tree refreshes and rooms take the restored
-- metadata, such as an unlock, over what they kept. A title save started from discarded metadata reports a
-- conflict. Semantic search rechecks each page, and pages whose content is unchanged keep their vectors.
UPDATE pages SET revision=revision+unixepoch()*1000;
