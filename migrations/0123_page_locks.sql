-- A locked page keeps its content read-only for every member until an editor unlocks it.
-- Structure, comments and sharing remain available. locked_by is informational and has
-- no foreign key, so deleting an account never touches page rows.
ALTER TABLE pages ADD COLUMN locked_at INTEGER;
ALTER TABLE pages ADD COLUMN locked_by TEXT;

-- Connected editors reconnect with the role the lock now allows.
CREATE TRIGGER realtime_page_lock AFTER UPDATE OF locked_at ON pages
WHEN (OLD.locked_at IS NULL) <> (NEW.locked_at IS NULL)
BEGIN
  INSERT INTO realtime_revocations(workspace_id,revision) VALUES(NEW.workspace_id,1)
  ON CONFLICT(workspace_id) DO UPDATE SET revision=revision+1;
END;

CREATE TRIGGER audit_pages_lock AFTER UPDATE OF locked_at ON pages
WHEN EXISTS(SELECT 1 FROM audit_mutation_context WHERE id=1) AND (OLD.locked_at IS NULL) <> (NEW.locked_at IS NULL)
BEGIN
 INSERT INTO audit_events(id,workspace_id,actor_type,actor_id,action,target_type,target_id,outcome,committed_at,correlation_id)
 SELECT lower(hex(randomblob(16))),coalesce(NEW.workspace_id,workspace_id),actor_type,actor_id,
        CASE WHEN NEW.locked_at IS NULL THEN 'page.unlock' ELSE 'page.lock' END,'page',NEW.id,'success',committed_at,correlation_id
   FROM audit_mutation_context WHERE id=1 AND coalesce(NEW.workspace_id,workspace_id) IS NOT NULL;
END;
