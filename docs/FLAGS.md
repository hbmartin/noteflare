# Flags and release controls

Every switch that turns behavior on or off. For other variables, secrets, and limits, see
[Configuration](CONFIGURATION.md).

Portable defaults are integrated on `main`. The [native release gate](evidence/ONE_CLICK_DEPLOYMENT_VERIFICATION.md#remaining-release-gate) remains pending; the named production defaults below still describe the existing installation.

## Environment flags

These are set in the `vars` block of each environment in `wrangler.jsonc`. Only the exact string `"true"` enables a
flag; any other value or an unset variable disables it.

| Flag                               | Local / E2E           | Legacy production | When off                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------------------------------- | --------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `EDITOR_BLOCKS_V2_ENABLED`         | `false`               | `false`           | New status, tabs, footnotes, linked table and page list insertion is disabled. Existing content stays readable and exportable; schema capability checks still protect it.                                                                                                                                                                                                                                           |
| `TABLE_BOARD_ENABLED`              | off / E2E on          | `false`           | Creates or changes a saved view to Board. Existing Board views remain readable and editable.                                                                                                                                                                                                                                                                                                                        |
| `TABLE_CALENDAR_ENABLED`           | off / E2E on          | `false`           | Creates or changes a saved view to Calendar. Existing Calendar views remain readable and editable.                                                                                                                                                                                                                                                                                                                  |
| `TABLE_TIMELINE_ENABLED`           | off / E2E on          | `false`           | Creates or changes a saved view to Timeline. Existing Timeline views remain readable, and their bars can still be moved.                                                                                                                                                                                                                                                                                            |
| `TABLE_RELATIONS_ENABLED`          | E2E + Worker tests on | `false`           | Enables relation definition/link commands and their pilot UI. Readers remain available when off. Keep off until relational format compatibility and the release matrix in the small-team implementation ledger are complete.                                                                                                                                                                                        |
| `TABLE_AUTHORITY_ENABLED`          | off / E2E on          | `false`           | Owners cannot start table migration. Already migrated tables keep using their DO authority and views. Enable only after table release acceptance.                                                                                                                                                                                                                                                                   |
| `BLOCK_LINKS_ENABLED`              | `true`                | `false`           | Block actions omit private deep links and navigation highlighting.                                                                                                                                                                                                                                                                                                                                                  |
| `LIVE_DIAGRAM_EMBEDS_ENABLED`      | `true`                | `false`           | Linked diagrams retain their authorized static thumbnail.                                                                                                                                                                                                                                                                                                                                                           |
| `DIFF_DIGESTS_ENABLED`             | `true`                | `true`            | Digests retain activity summaries; no new comparison checkpoints or eligibility rows are recorded. Retention cleanup still runs.                                                                                                                                                                                                                                                                                    |
| `EXPANDED_EMBEDS_ENABLED`          | `true`                | `false`           | Only YouTube, Vimeo, and Figma frame; other provider URLs render as links. `POST /api/link-previews` and `GET /api/link-previews/:id/image` return 404 `preview_disabled`. Stored URLs are unchanged, and preview cache cleanup still runs.                                                                                                                                                                         |
| `OFFLINE_EDITING_ENABLED`          | legacy local `true`   | `false`           | Retained for compatibility; the current client policy always requires an authenticated synchronized connection for authoring. Cached documents remain available for reading. This switch no longer activates offline editing.                                                                                                                                                                                       |
| `NOTION_MARKDOWN_WRITES_ENABLED`   | `true`                | `true`            | When false, `PATCH /v1/pages/:id/markdown` returns 404 `object_not_found`, and queued async Markdown tasks are neither run nor recovered. New MCP create/update writes and staged-create resumption return retryable `markdown_writes_disabled`; the plugin UI is read-only. Completed MCP operation receipts remain replayable after current authorization checks. Markdown reads and MCP comments are unaffected. |
| `WORKFLOW_INLINE`                  | E2E only              | unset             | Import and export jobs run on the `NOTES_WORKFLOW` Workflow. When it is `true`, jobs run inline instead, so the E2E environment needs no Workflows. **Never set it in production.**                                                                                                                                                                                                                                 |
| `WORKSPACE_ACTIVITY_ENABLED`       | off / E2E on          | `true`            | Hides Activity/Open work and disables canonical event recording. Recorded metadata still expires after 30 days.                                                                                                                                                                                                                                                                                                     |
| `SLACK_CHANNEL_VALIDATION_ENABLED` | `false`               | `true`            | Holds all channel delivery and its recovery scheduling. Enabling resumes the existing backlog without spending another retry.                                                                                                                                                                                                                                                                                       |
| `SLACK_SHARE_REFRESH_ENABLED`      | `false`               | `true`            | Stops queued attachment refresh effects and new lifecycle hooks; preserves recovery markers for paused queued work.                                                                                                                                                                                                                                                                                                 |
| `SLACK_RICH_DIGESTS_ENABLED`       | `false`               | `true`            | Sends grouped text without images; saved scheduling, validation and receipts continue when strict validation is enabled.                                                                                                                                                                                                                                                                                            |
| `SLACK_WORK_OBJECTS_ENABLED`       | `false`               | `false`           | Page links show the ordinary preview card. A panel that is still open in Slack shows nothing and saves nothing. Enable it with the Deploy workflow's `slack-work-objects` feature, after turning on Work Object Previews in the Slack app.                                                                                                                                                                          |

Block links, live diagram embeds, diff digests, expanded embeds and offline editing also default to `true` for a new portable installation. New editor block creation and table authority/view creation flags stay disabled until release acceptance. The dedicated E2E environment enables table cutover and view creation for browser tests. The table's
Legacy production column describes the existing named legacy environment. Portable redeployment reads saved
Worker variables so existing feature settings are retained; adjust those in Cloudflare's dashboard
for an existing portable installation. Local development keeps Notion Markdown enabled, while new
portable installations keep it disabled. Owner settings below are unchanged.

The Worker reports these controls through `GET /api/me`: `features.expandedEmbeds`, `features.offlineEditing`,
`features.blockLinks`, `features.liveDiagramEmbeds`, `features.editorBlocksV2`, `features.tableAuthority`, `features.tableBoard`, `features.tableCalendar`, `features.tableTimeline`, and `features.diffDigests`. Open tabs keep the old values until
they reload.

To change a flag:

1. Edit `wrangler.jsonc`.
2. Run `pnpm cf-typegen`.
3. Commit both files together and merge. Check the deployment workflow result; a merge alone does not prove deployment or activation.

A production release keeps the value already set on the live Worker, so editing `wrangler.jsonc` does not change an
existing production flag. It sets the value for a new Worker and records the intended state. Change a live flag in
Cloudflare's Worker settings, or name a listed feature in the Deploy workflow's `enable_platform_features` input. The
workflow log prints the values it deployed.

Flip a production flag only after that phase's live exit matrix passes. The pending flips are steps C2 and C5 in
the [roadmap closeout](roadmap/README.md#round-1-release-closeout). Markdown writes are already enabled in source
and the existing production deployment; C6 still requires its production pilot. The November review fixes preserve
that setting without deploying production code. To roll back, set the flag to `"false"` and deploy again; none of
these flags deletes data.

## AI connection gate

| Name                         | Local and E2E | Legacy production | Behavior                                                                                                                    |
| ---------------------------- | ------------- | ----------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `CHATGPT_CONNECTION_ENABLED` | `false`       | `false`           | Allows hosted ChatGPT plan connection only after hosted approval and live acceptance. Workspace API writing is independent. |

## Owner settings

These live in D1 and are changed at runtime by a workspace owner. They require no deploy.

| Setting                 | Storage                                                 | API                                                                                         | Default | Behavior                                                                                                                                                                                                                                   |
| ----------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| MCP access              | `workspaces.mcp_enabled`                                | `GET`/`POST /api/oauth/workspace`                                                           | off     | Gates OAuth consent and `/mcp`. Disabling bumps `mcp_generation`, revoking every grant and pending code; clients must reconnect after re-enabling.                                                                                         |
| Slack thread mirroring  | `slack_channel_subscriptions.mirror_enabled`            | `PATCH /api/slack/channels/:id/mirror`                                                      | off     | At most one space-wide and one page-specific mirror is allowed, and a page mirror wins. Disabling retires that mapping's thread links (trigger `slack_mirror_disabled`).                                                                   |
| Slack discussions       | `slack_channel_subscriptions.discussions_enabled`       | `PATCH /api/slack/channels/:id/discussions`                                                 | off     | Needs thread mirroring on the same channel. The first reply under a message with exactly one NoteFlare page link starts a comment thread on that page. Turning it off stops new threads; existing ones keep syncing while mirroring is on. |
| Form responses in Slack | `public_forms.slack_json`                               | `PUT /api/pages/:id/forms` (`slack`)                                                        | off     | Posts each new response to one mapped channel with optional Claim and Status controls. Answers are hidden unless the owner selects them. Requires `FORMS_ENABLED`.                                                                         |
| Slack mute and snooze   | `slack_channel_subscriptions.muted_at`, `snoozed_until` | `PATCH /api/slack/channels/:id/pause` (`mute`, `unmute`, or `snooze` for 1, 8, or 24 hours) | off     | Stops new channel notifications, digests, and mirror roots. Replies under existing linked threads still sync.                                                                                                                              |

### AI writing owner controls

Settings → AI writing stores the workspace's writing enablement, API funding enablement, Fast/Best model mappings and context character limits, and daily allowance in `ai_settings.settings_json`. These owner controls require no deployment. Writing starts disabled; workspace API requests also need `OPENAI_API_KEY`, and hosted plan requests need the approved connection contract and encryption key. See [setup](OPERATIONS.md#ai-writing-setup).

## Implicit gates

These capabilities have no switch of their own. Each one turns on when its prerequisites are present.

| Capability                  | Enabled when                                                                                                                                                                               |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Slack integration           | All four of `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, `SLACK_SIGNING_SECRET`, and `SLACK_TOKEN_ENCRYPTION_KEY` are set                                                                     |
| Each Slack capability       | The installation has been granted that capability's scopes (`SLACK_CAPABILITY_SCOPES` in `src/worker/slack.ts`). Slack Settings lists the missing scopes and offers **Reauthorize Slack**. |
| Slack interactions, capture | The acting member has an OpenID-verified Slack identity. Personal notifications require the same verified authorization.                                                                   |
| Integration webhooks        | `WEBHOOK_ENCRYPTION_KEY` is set and valid                                                                                                                                                  |
| Offline app shell           | It is a production client build (`import.meta.env.PROD`). The service worker is not registered in the Vite dev server.                                                                     |

## Test-only switches

| Switch            | Where                     | Effect                                                                          |
| ----------------- | ------------------------- | ------------------------------------------------------------------------------- |
| `MENTION_BENCH=1` | Process environment       | Runs the skipped 10,000-node benchmark in `mention-targets.performance.test.ts` |
| `TEST_MIGRATIONS` | `vitest.worker.config.ts` | Injects the D1 migrations into the Worker test pool; not a runtime binding      |

## Planned

These flags are proposed by Round 2 plans and do not exist yet:

- `SLACK_OPS_ALERTS_ENABLED`, from [Phase 10](roadmap/10-operations-incidents.md).
- `slack_operations_destinations.enabled`. The column exists from migration `0035` but nothing reads it yet.

Add every new flag to this file in the PR that introduces it.

## Slack Round 2 activation

Channel mappings always require a validated public or private channel. Configure `SLACK_DIGEST_DEFAULT_TIMEZONE`
for new digest schedules and apply all forward migrations, including `0079_slack_verified_recovery.sql`, before
first deployment. Configuration sync and maintenance synchronize flags without converting historical records.
Channel revalidation runs independently whenever validation is enabled.

Enable increments in order: strict channel settings, Activity/feed, share refresh, rich digests/images. Workspace
activity and validation must both be enabled before rich digests. Production activation is a separate deployment step.

All four Round 2 flags and `DIFF_DIGESTS_ENABLED` were already `true` on the live production Worker in the deployment of
20 December 2026. `wrangler.jsonc` now records the same values. The live exit matrix is still unverified.

Setting `SLACK_CHANNEL_VALIDATION_ENABLED=false` holds every channel event regardless of its ID or inert
compatibility columns. It also holds digest delivery. Held work retains its backlog and committed retry count;
resuming flags makes it runnable without spending another retry. Other receipt kinds retain their own flags.

Accepted but unconfirmed sends retain their attempt, installation generation, and original destination. Maintenance
queues reconciliation; each queue invocation scans at most one history page. Owner Verify and Repair requests
process at most five receipts and five history calls within twenty seconds, returning a mapping continuation token
and cooldown deadline. Searches persist a fixed window and exclusive timestamp progress instead of Slack cursors.
Only a completed unique match confirms delivery; incomplete searches remain uncertain. Missing, ambiguous, or
permanently unavailable evidence blocks automatic polling until explicit owner verification. Authentication and
supported scope failures pause recovery; transient failures retain progress and retry deadlines. Installation,
generation, and method cooldowns survive subsequent requests. Uncertain messages are never blindly resent.

Owner verification counts obsolete-generation attempted receipts as blocked while preserving their historical uncertainty.
They are traversed once per bounded pass and do not keep continuation verification pending or invoke Slack under the new
installation generation. A rejected generation-bound cursor clears only that mapping's Settings progress; the next Verify
starts a fresh pass. Ordinary transient errors retain the continuation.

## Document ideas activation

Release block links, then live diagrams, then document diff digests independently. Apply `0081_document_changes.sql` and `0082_digest_reliability.sql`
before running the new Worker. Existing block serialization, picker behavior, subscriptions, and digest schedules stay
compatible. A block link conveys no permission; `mode=read` only reduces a normally authorized diagram grant.
Turning diff capture on starts exact coverage from the current projection. Old roll-ups and absent baselines show an
explicit comparison-unavailable summary. Turning the flag off does not delete checkpoints immediately; cleanup
expires them after 30 days. Frozen delivery references remain frozen across retries and flag changes.

Complete the deployed exit matrix in [Phase 11](roadmap/11-document-ideas.md) before marking any feature shipped.
Email and Slack pilots need a user-approved real recipient and test destination; do not send unsolicited test messages.

## Cloudflare platform release controls

All new Boolean controls default to `false`. Preserve durable pending work and old keyrings when rolling back.

| Flag                          | Behavior when enabled                                                                                         |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `SEMANTIC_SEARCH_ENABLED`     | Enable optional hybrid retrieval with AI and Vectorize; keyword remains available.                            |
| `D1_READ_REPLICATION_ENABLED` | Enable primary-anchored read sessions for allowed routes; Cloudflare replica enablement is separate.          |
| `PUBLIC_PUBLISHING_ENABLED`   | Enable publication configuration and asynchronous builds; requires separate private bucket and public origin. |
| `IMAGES_ENABLED`              | Enable sanitized image processing; saved derivatives remain readable on rollback.                             |
| `FORMS_ENABLED`               | Enable canonical public forms; requires TableAuthority and Turnstile.                                         |
| `TABLE_GALLERY_ENABLED`       | Enable creation of gallery views on authoritative tables.                                                     |
| `TURNSTILE_ENABLED`           | Require server-verified browser initiation/public input challenges.                                           |
| `CUSTOM_HOSTNAMES_ENABLED`    | Enable explicit customer CNAME hostname provisioning; provider subscription is separate.                      |
| `AUDIT_ENABLED`               | Enable mutation journals and verified archive maintenance; disabled by default in minimal portable installs.  |
| `BASIN_ENABLED`               | Enable secondary exports to explicitly provisioned Basin streams; requires Workers Paid.                      |
| `HEATMAPS_ENABLED`            | Enable heatmap availability; owner and reader opt-in are still required.                                      |
