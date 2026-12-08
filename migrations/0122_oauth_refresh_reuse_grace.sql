-- A rotated refresh token remembers its successor for a short grace window, so a
-- client that lost the rotation response can replay it and receive the same pair.
-- successor_sealed is cleared by pruning once the window has passed.
ALTER TABLE oauth_refresh_tokens ADD COLUMN successor_hash TEXT;
ALTER TABLE oauth_refresh_tokens ADD COLUMN successor_sealed TEXT;
CREATE INDEX idx_oauth_refresh_sealed ON oauth_refresh_tokens(consumed_at) WHERE successor_sealed IS NOT NULL;
