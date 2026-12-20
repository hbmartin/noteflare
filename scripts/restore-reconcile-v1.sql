ATTACH 'live.db' AS live;
CREATE TEMP VIEW live_workspace AS SELECT id FROM live.workspaces;
CREATE TEMP VIEW live_user AS SELECT id FROM live.user;
CREATE TEMP VIEW workspace_integration AS SELECT id FROM integrations WHERE workspace_id IN live_workspace;
CREATE TEMP VIEW workspace_grant AS SELECT id FROM oauth_grants WHERE workspace_id IN live_workspace;

-- Pages: point each at the epoch that holds its content.
SELECT format('UPDATE pages SET content_epoch = %d, indexed_seq = 0 WHERE id = %Q AND content_epoch = %d;',
              l.content_epoch, r.id, r.content_epoch)
  FROM pages r JOIN live.pages l USING (id) WHERE l.content_epoch > r.content_epoch;
SELECT format('-- review: page %s has epoch %d, above the live database''s %d', r.id, r.content_epoch, l.content_epoch)
  FROM pages r JOIN live.pages l USING (id) WHERE l.content_epoch < r.content_epoch;
SELECT CASE WHEN r.archived_at IS NOT NULL AND r.workspace_id = l.workspace_id
                 AND l.space_id IS NOT NULL
                 AND (NOT EXISTS (SELECT 1 FROM spaces WHERE id = l.space_id)
                      OR (l.parent_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pages WHERE id = l.parent_id)))
            THEN '-- review: archived placement ' || json_object('page',r.id,'space',l.space_id,'parent',l.parent_id)
            ELSE format('-- review: page %s; the live database had it in space %s, under %s, %s', r.id, l.space_id,
                        coalesce(l.parent_id, 'no parent'), iif(l.archived_at IS NULL, 'not archived', 'archived'))
       END
  FROM pages r JOIN live.pages l USING (id)
 WHERE (r.space_id, r.parent_id, r.archived_at IS NULL) IS NOT (l.space_id, l.parent_id, l.archived_at IS NULL);

-- Who can open a space and its pages.
SELECT format('UPDATE spaces SET visibility = %Q WHERE id = %Q;', l.visibility, r.id)
  FROM spaces r JOIN live.spaces l USING (id) WHERE r.visibility <> l.visibility;
-- Promote owners first: a workspace must keep one at every step.
SELECT format('UPDATE workspace_members SET role = %Q WHERE workspace_id = %Q AND user_id = %Q;',
              l.role, r.workspace_id, r.user_id)
  FROM workspace_members r JOIN live.workspace_members l USING (workspace_id, user_id)
 WHERE r.role <> l.role ORDER BY l.role <> 'owner';
SELECT format('DELETE FROM workspace_members WHERE workspace_id = %Q AND user_id = %Q;', r.workspace_id, r.user_id)
  FROM workspace_members r LEFT JOIN live.workspace_members l USING (workspace_id, user_id)
 WHERE l.user_id IS NULL AND r.workspace_id IN live_workspace;
SELECT format('DELETE FROM space_members WHERE space_id = %Q AND user_id = %Q;', r.space_id, r.user_id)
  FROM space_members r LEFT JOIN live.space_members l USING (space_id, user_id)
 WHERE l.user_id IS NULL AND r.space_id IN (SELECT id FROM live.spaces);
SELECT format('UPDATE space_members SET role = %Q WHERE space_id = %Q AND user_id = %Q;',
              l.role, r.space_id, r.user_id)
  FROM space_members r JOIN live.space_members l USING (space_id, user_id) WHERE r.role <> l.role;

-- Links, invitations and publishing.
SELECT format('DELETE FROM share_links WHERE id = %Q;', r.id)
  FROM share_links r LEFT JOIN live.share_links l USING (id)
 WHERE l.id IS NULL AND r.workspace_id IN live_workspace;
SELECT format('UPDATE share_links SET (revoked_at, revoked_by, password_hash, expires_at, include_subpages, '
              || 'allow_indexing, access_generation) = (%s, %s, %s, %s, %d, %d, %d) WHERE id = %Q;',
              quote(l.revoked_at), iif(l.revoked_by IN (SELECT id FROM user), quote(l.revoked_by), 'NULL'),
              quote(l.password_hash), quote(l.expires_at),
              l.include_subpages, l.allow_indexing, l.access_generation, r.id)
  FROM share_links r JOIN live.share_links l USING (id)
 WHERE (r.revoked_at, r.password_hash, r.expires_at, r.include_subpages, r.allow_indexing, r.access_generation)
       IS NOT (l.revoked_at, l.password_hash, l.expires_at, l.include_subpages, l.allow_indexing,
               l.access_generation);
SELECT format('DELETE FROM invites WHERE id = %Q;', id)
  FROM (SELECT * FROM invites EXCEPT SELECT * FROM live.invites) WHERE workspace_id IN live_workspace;
SELECT format('UPDATE publications SET active = 0 WHERE id = %Q;', r.id)
  FROM publications r LEFT JOIN live.publications l USING (id)
 WHERE r.active = 1 AND coalesce(l.active, 0) = 0 AND r.workspace_id IN live_workspace;
SELECT format('DELETE FROM publication_roots WHERE publication_id = %Q AND page_id = %Q;', publication_id, page_id)
  FROM (SELECT * FROM publication_roots EXCEPT SELECT * FROM live.publication_roots)
 WHERE publication_id IN (SELECT id FROM publications WHERE workspace_id IN live_workspace);
SELECT format('UPDATE public_forms SET active = 0 WHERE id = %Q;', r.id)
  FROM public_forms r LEFT JOIN live.public_forms l USING (id)
 WHERE r.active = 1 AND coalesce(l.active, 0) = 0 AND r.workspace_id IN live_workspace;

-- Integrations, webhooks, OAuth clients and Slack.
SELECT format('UPDATE integrations SET (revoked_at, read_content, insert_content, update_content, read_comments, '
              || 'insert_comments, user_information) = (%s, %d, %d, %d, %d, %d, %Q) WHERE id = %Q;',
              quote(l.revoked_at), l.read_content, l.insert_content, l.update_content, l.read_comments,
              l.insert_comments, l.user_information, r.id)
  FROM integrations r JOIN live.integrations l USING (id)
 WHERE (r.revoked_at, r.read_content, r.insert_content, r.update_content, r.read_comments, r.insert_comments,
        r.user_information)
       IS NOT (l.revoked_at, l.read_content, l.insert_content, l.update_content, l.read_comments,
               l.insert_comments, l.user_information);
SELECT format('DELETE FROM integration_tokens WHERE id = %Q;', id)
  FROM (SELECT * FROM integration_tokens EXCEPT SELECT * FROM live.integration_tokens)
 WHERE integration_id IN workspace_integration;
SELECT format('DELETE FROM integration_grants WHERE integration_id = %Q AND root_page_id = %Q;',
              integration_id, root_page_id)
  FROM (SELECT * FROM integration_grants EXCEPT SELECT * FROM live.integration_grants)
 WHERE integration_id IN workspace_integration;
-- A webhook is never turned on: one that differs from its live row is paused, or deleted.
SELECT format('UPDATE webhook_subscriptions SET status = %Q WHERE id = %Q;', target, id)
  FROM (SELECT r.id, r.status,
               CASE WHEN coalesce(l.status, 'deleted') = 'deleted' THEN 'deleted'
                    WHEN (r.url, r.events_json, r.status) IS (l.url, l.events_json, l.status) THEN r.status
                    ELSE 'paused' END target
          FROM webhook_subscriptions r LEFT JOIN live.webhook_subscriptions l USING (id)
         WHERE r.status <> 'deleted' AND r.integration_id IN workspace_integration)
 WHERE status <> target;
SELECT format('DELETE FROM oauth_grants WHERE id = %Q;', id)
  FROM (SELECT * FROM oauth_grants EXCEPT SELECT * FROM live.oauth_grants) WHERE workspace_id IN live_workspace;
SELECT format('DELETE FROM oauth_access_tokens WHERE token_hash = %Q;', token_hash)
  FROM (SELECT * FROM oauth_access_tokens EXCEPT SELECT * FROM live.oauth_access_tokens)
 WHERE grant_id IN workspace_grant;
SELECT format('DELETE FROM oauth_refresh_tokens WHERE token_hash = %Q;', token_hash)
  FROM (SELECT * FROM oauth_refresh_tokens EXCEPT SELECT * FROM live.oauth_refresh_tokens)
 WHERE grant_id IN workspace_grant;
SELECT format('DELETE FROM oauth_authorization_codes WHERE code_hash = %Q;', code_hash)
  FROM (SELECT * FROM oauth_authorization_codes EXCEPT SELECT * FROM live.oauth_authorization_codes)
 WHERE workspace_id IN live_workspace;
SELECT format('DELETE FROM slack_user_links WHERE installation_id = %Q AND user_id = %Q;',
              r.installation_id, r.user_id)
  FROM slack_user_links r LEFT JOIN live.slack_user_links l USING (installation_id, user_id)
 WHERE l.user_id IS NULL AND r.user_id IN live_user;
SELECT format('DELETE FROM slack_channel_subscriptions WHERE id = %Q;', r.id)
  FROM slack_channel_subscriptions r LEFT JOIN live.slack_channel_subscriptions l USING (id)
 WHERE l.id IS NULL AND r.space_id IN (SELECT id FROM live.spaces);

-- Sign-ins and credentials.
SELECT format('DELETE FROM session WHERE id = %Q;', r.id)
  FROM session r LEFT JOIN live.session l USING (id) WHERE l.id IS NULL AND r.userId IN live_user;
SELECT format('DELETE FROM trusted_browsers WHERE id = %Q;', id)
  FROM (SELECT * FROM trusted_browsers EXCEPT SELECT * FROM live.trusted_browsers) WHERE user_id IN live_user;
SELECT format('DELETE FROM verification WHERE id = %Q;', id)
  FROM (SELECT * FROM verification EXCEPT SELECT * FROM live.verification);
SELECT format('DELETE FROM recovery_codes WHERE code_hash = %Q;', r.code_hash)
  FROM recovery_codes r LEFT JOIN live.recovery_codes l USING (code_hash)
 WHERE l.code_hash IS NULL AND r.user_id IN live_user;
SELECT format('DELETE FROM access_identities WHERE issuer = %Q AND subject = %Q;', r.issuer, r.subject)
  FROM access_identities r LEFT JOIN live.access_identities l USING (issuer, subject)
 WHERE l.subject IS NULL AND r.user_id IN live_user;
SELECT format('DELETE FROM account WHERE id = %Q;', r.id)
  FROM account r LEFT JOIN live.account l USING (id) WHERE l.id IS NULL AND r.userId IN live_user;
SELECT format('UPDATE account SET password = %s WHERE id = %Q;', quote(l.password), r.id)
  FROM account r JOIN live.account l USING (id) WHERE r.password IS NOT l.password;
SELECT format('DELETE FROM passkey WHERE id = %Q;', r.id)
  FROM passkey r LEFT JOIN live.passkey l USING (id) WHERE l.id IS NULL AND r.userId IN live_user;
SELECT format('UPDATE passkey SET counter = %d WHERE id = %Q;', l.counter, r.id)
  FROM passkey r JOIN live.passkey l USING (id) WHERE r.counter < l.counter;
SELECT format('DELETE FROM twoFactor WHERE id = %Q;', r.id)
  FROM twoFactor r LEFT JOIN live.twoFactor l USING (id) WHERE l.id IS NULL AND r.userId IN live_user;
SELECT format('UPDATE twoFactor SET (secret, backupCodes, verified) = (%Q, %Q, %d) WHERE id = %Q;',
              l.secret, l.backupCodes, l.verified, r.id)
  FROM twoFactor r JOIN live.twoFactor l USING (id)
 WHERE (r.secret, r.backupCodes, r.verified) IS NOT (l.secret, l.backupCodes, l.verified);
SELECT format('UPDATE user SET (email, emailVerified, twoFactorEnabled) = (%Q, %d, %d) WHERE id = %Q;',
              l.email, l.emailVerified, l.twoFactorEnabled, r.id)
  FROM user r JOIN live.user l USING (id)
 WHERE (r.email, r.emailVerified, r.twoFactorEnabled) IS NOT (l.email, l.emailVerified, l.twoFactorEnabled);
SELECT format('UPDATE account_security SET (generation, recovery_required, codes_saved, codes_batch) = '
              || '(%d, %d, %d, %s) WHERE user_id = %Q;',
              l.generation, l.recovery_required, l.codes_saved, quote(l.codes_batch), r.user_id)
  FROM account_security r JOIN live.account_security l USING (user_id)
 WHERE (r.generation, r.recovery_required, r.codes_saved, r.codes_batch)
       IS NOT (l.generation, l.recovery_required, l.codes_saved, l.codes_batch);
