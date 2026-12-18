-- Run once after D1 is restored or switched to a restored copy, before application traffic resumes.
--
-- Document rooms and workspace coordinators keep live-access revisions, and the page lock revisions read under
-- them, from history the restored D1 no longer has. Until D1 passes those revisions, rooms refuse connections
-- that D1 now authorizes and keep announcing lock revisions D1 cannot reach. This lifts every workspace's revision
-- to the current time in milliseconds, above any of them, as a workspace-wide revision. The next maintenance run,
-- or the next connection, delivers it: every open live connection reconnects once, and rooms take their page locks
-- from the restored D1. Revisions grow by one per access change, far more slowly than the clock, so the statement
-- is safe to run again after a later restore.
INSERT INTO realtime_revocations(workspace_id,revision,workspace_revision)
SELECT id,unixepoch()*1000,unixepoch()*1000 FROM workspaces WHERE true
ON CONFLICT(workspace_id) DO UPDATE SET
  revision=max(revision,excluded.revision),
  workspace_revision=max(workspace_revision,excluded.workspace_revision);
