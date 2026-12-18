-- Scoped live-access revocation. Every change still advances the workspace
-- revision, so completion tracking is unchanged, but most revisions now name
-- the user, session, or page they affect. Rooms close only matching sockets.
--
-- workspace_revision is the latest revision that applies to everyone. Every
-- earlier revision was workspace-wide, so existing rows start there.
ALTER TABLE realtime_revocations ADD COLUMN workspace_revision INTEGER NOT NULL DEFAULT 0;
UPDATE realtime_revocations SET workspace_revision=revision WHERE workspace_revision<>revision;

-- One row per subject, holding the latest revision that named it. No foreign
-- key: workspace deletion cascades in an unspecified order, and maintenance
-- prunes rows after every grant they could stop has expired.
CREATE TABLE realtime_revocation_scopes (
  workspace_id TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('user','session','page')),
  subject TEXT NOT NULL,
  user_id TEXT,
  revision INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, scope, subject)
) WITHOUT ROWID;
CREATE INDEX realtime_revocation_scopes_revision ON realtime_revocation_scopes(workspace_id, revision);
CREATE INDEX realtime_revocation_scopes_created ON realtime_revocation_scopes(created_at);

-- Workspace-wide: a role, membership, or visibility change for everyone.
DROP TRIGGER realtime_space_visibility;
CREATE TRIGGER realtime_space_visibility AFTER UPDATE OF visibility ON spaces WHEN NEW.visibility<>OLD.visibility BEGIN
  INSERT INTO realtime_revocations(workspace_id,revision,workspace_revision) VALUES(NEW.workspace_id,1,1)
  ON CONFLICT(workspace_id) DO UPDATE SET revision=revision+1,workspace_revision=revision+1;
END;
DROP TRIGGER realtime_page_space;
CREATE TRIGGER realtime_page_space AFTER UPDATE OF space_id ON pages WHEN NEW.space_id<>OLD.space_id BEGIN
  INSERT INTO realtime_revocations(workspace_id,revision,workspace_revision) VALUES(NEW.workspace_id,1,1)
  ON CONFLICT(workspace_id) DO UPDATE SET revision=revision+1,workspace_revision=revision+1;
END;
DROP TRIGGER realtime_security_generation;
CREATE TRIGGER realtime_security_generation AFTER UPDATE OF generation ON account_security WHEN NEW.generation<>OLD.generation BEGIN
  INSERT INTO realtime_revocations(workspace_id,revision,workspace_revision)
  SELECT workspace_id,1,1 FROM workspace_members WHERE user_id=NEW.user_id
  ON CONFLICT(workspace_id) DO UPDATE SET revision=revision+1,workspace_revision=revision+1;
END;

-- User-scoped: the member's own role or space access changed.
DROP TRIGGER realtime_member_role;
CREATE TRIGGER realtime_member_role AFTER UPDATE OF role ON workspace_members WHEN NEW.role<>OLD.role BEGIN
  INSERT INTO realtime_revocations(workspace_id,revision) VALUES(NEW.workspace_id,1)
  ON CONFLICT(workspace_id) DO UPDATE SET revision=revision+1;
  INSERT INTO realtime_revocation_scopes(workspace_id,scope,subject,user_id,revision,created_at)
  SELECT workspace_id,'user',NEW.user_id,NEW.user_id,revision,CAST(ROUND((julianday('now')-2440587.5)*86400000) AS INTEGER)
  FROM realtime_revocations WHERE workspace_id=NEW.workspace_id
  ON CONFLICT(workspace_id,scope,subject) DO UPDATE SET revision=excluded.revision,created_at=excluded.created_at;
END;
DROP TRIGGER realtime_member_removed;
CREATE TRIGGER realtime_member_removed AFTER DELETE ON workspace_members BEGIN
  INSERT INTO realtime_revocations(workspace_id,revision) SELECT OLD.workspace_id,1
  WHERE EXISTS(SELECT 1 FROM workspaces WHERE id=OLD.workspace_id)
  ON CONFLICT(workspace_id) DO UPDATE SET revision=revision+1;
  INSERT INTO realtime_revocation_scopes(workspace_id,scope,subject,user_id,revision,created_at)
  SELECT workspace_id,'user',OLD.user_id,OLD.user_id,revision,CAST(ROUND((julianday('now')-2440587.5)*86400000) AS INTEGER)
  FROM realtime_revocations WHERE workspace_id=OLD.workspace_id AND EXISTS(SELECT 1 FROM workspaces WHERE id=OLD.workspace_id)
  ON CONFLICT(workspace_id,scope,subject) DO UPDATE SET revision=excluded.revision,created_at=excluded.created_at;
END;
DROP TRIGGER realtime_space_role;
CREATE TRIGGER realtime_space_role AFTER UPDATE OF role ON space_members WHEN NEW.role<>OLD.role BEGIN
  INSERT INTO realtime_revocations(workspace_id,revision) SELECT workspace_id,1 FROM spaces WHERE id=NEW.space_id
  ON CONFLICT(workspace_id) DO UPDATE SET revision=revision+1;
  INSERT INTO realtime_revocation_scopes(workspace_id,scope,subject,user_id,revision,created_at)
  SELECT r.workspace_id,'user',NEW.user_id,NEW.user_id,r.revision,CAST(ROUND((julianday('now')-2440587.5)*86400000) AS INTEGER)
  FROM realtime_revocations r JOIN spaces s ON s.workspace_id=r.workspace_id WHERE s.id=NEW.space_id
  ON CONFLICT(workspace_id,scope,subject) DO UPDATE SET revision=excluded.revision,created_at=excluded.created_at;
END;
DROP TRIGGER realtime_space_removed;
CREATE TRIGGER realtime_space_removed AFTER DELETE ON space_members BEGIN
  INSERT INTO realtime_revocations(workspace_id,revision) SELECT workspace_id,1 FROM spaces WHERE id=OLD.space_id
  ON CONFLICT(workspace_id) DO UPDATE SET revision=revision+1;
  INSERT INTO realtime_revocation_scopes(workspace_id,scope,subject,user_id,revision,created_at)
  SELECT r.workspace_id,'user',OLD.user_id,OLD.user_id,r.revision,CAST(ROUND((julianday('now')-2440587.5)*86400000) AS INTEGER)
  FROM realtime_revocations r JOIN spaces s ON s.workspace_id=r.workspace_id WHERE s.id=OLD.space_id
  ON CONFLICT(workspace_id,scope,subject) DO UPDATE SET revision=excluded.revision,created_at=excluded.created_at;
END;
DROP TRIGGER realtime_space_added;
CREATE TRIGGER realtime_space_added AFTER INSERT ON space_members
WHEN NEW.role='viewer' AND EXISTS (
  SELECT 1 FROM spaces space
  JOIN workspace_members member ON member.workspace_id=space.workspace_id
    AND member.user_id=NEW.user_id AND member.role='editor'
  WHERE space.id=NEW.space_id AND space.visibility='workspace'
) BEGIN
  INSERT INTO realtime_revocations(workspace_id,revision)
  SELECT workspace_id,1 FROM spaces WHERE id=NEW.space_id
  ON CONFLICT(workspace_id) DO UPDATE SET revision=revision+1;
  INSERT INTO realtime_revocation_scopes(workspace_id,scope,subject,user_id,revision,created_at)
  SELECT r.workspace_id,'user',NEW.user_id,NEW.user_id,r.revision,CAST(ROUND((julianday('now')-2440587.5)*86400000) AS INTEGER)
  FROM realtime_revocations r JOIN spaces s ON s.workspace_id=r.workspace_id WHERE s.id=NEW.space_id
  ON CONFLICT(workspace_id,scope,subject) DO UPDATE SET revision=excluded.revision,created_at=excluded.created_at;
END;

-- Session-scoped: signing out one device leaves the member's other devices connected.
DROP TRIGGER realtime_session_removed;
CREATE TRIGGER realtime_session_removed AFTER DELETE ON session BEGIN
  INSERT INTO realtime_revocations(workspace_id,revision)
  SELECT workspace_id,1 FROM workspace_members WHERE user_id=OLD.userId
  ON CONFLICT(workspace_id) DO UPDATE SET revision=revision+1;
  INSERT INTO realtime_revocation_scopes(workspace_id,scope,subject,user_id,revision,created_at)
  SELECT r.workspace_id,'session',OLD.id,OLD.userId,r.revision,CAST(ROUND((julianday('now')-2440587.5)*86400000) AS INTEGER)
  FROM realtime_revocations r JOIN workspace_members m ON m.workspace_id=r.workspace_id WHERE m.user_id=OLD.userId
  ON CONFLICT(workspace_id,scope,subject) DO UPDATE SET revision=excluded.revision,created_at=excluded.created_at;
END;

-- Page-scoped: a lock switches the page's open editors to read-only in place.
DROP TRIGGER realtime_page_lock;
CREATE TRIGGER realtime_page_lock AFTER UPDATE OF locked_at ON pages
WHEN (OLD.locked_at IS NULL) <> (NEW.locked_at IS NULL)
BEGIN
  INSERT INTO realtime_revocations(workspace_id,revision) VALUES(NEW.workspace_id,1)
  ON CONFLICT(workspace_id) DO UPDATE SET revision=revision+1;
  INSERT INTO realtime_revocation_scopes(workspace_id,scope,subject,user_id,revision,created_at)
  SELECT workspace_id,'page',NEW.id,NULL,revision,CAST(ROUND((julianday('now')-2440587.5)*86400000) AS INTEGER)
  FROM realtime_revocations WHERE workspace_id=NEW.workspace_id
  ON CONFLICT(workspace_id,scope,subject) DO UPDATE SET revision=excluded.revision,created_at=excluded.created_at;
END;
