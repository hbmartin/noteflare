# Configuration reference

Every value the installation reads, and every limit it enforces. Source files are given so a value can
be confirmed rather than trusted.

Portable defaults below are prepared against the locally committed one-click implementation; see [deployment availability](DEPLOYMENT.md#browser-deployment) and its pending native release gate.

## Variables

Set in the environment's `vars` block of `wrangler.jsonc`. Plaintext; visible in the dashboard and in
the repository.

| Name                            | Default                                              | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `BETTER_AUTH_URL`               | portable `auto`; dev localhost                       | The exact origin the installation is served from. Portable deployment resolves `auto` before Vite builds; development uses `http://localhost:5173`. Sets the Better Auth cookie origin, and is the allowlist the `Origin` header is compared against on bootstrap, invite acceptance, and WebSocket upgrades. A request carrying no `Origin` header is not rejected; it is left to the session check. **The production environment must use its deployed HTTPS origin.** |
| `EMAIL_FROM`                    | unset                                                | Sender address for the optional email binding; configure with `SEND_EMAIL`.                                                                                                                                                                                                                                                                                                                                                                                              |
| `EXPANDED_EMBEDS_ENABLED`       | portable/local/E2E `true`, legacy production `false` | Set to `true` to enable Loom, Google, Miro, Spotify, and CodePen frames and the link-preview action. The Worker exposes the flag in `/api/me`. Disabling it preserves stored links and the original YouTube, Vimeo, and Figma frames; `/v1` can round-trip expanded URLs as content while the client renders them as links. Regenerate binding types with `pnpm cf-typegen` after changing the committed value.                                                          |
| `SLACK_DIGEST_DEFAULT_TIMEZONE` | `America/Los_Angeles`                                | IANA timezone used for new digest mappings at 09:00. Later deployment-default changes affect new mappings only. Existing mappings retain their saved schedules.                                                                                                                                                                                                                                                                                                          |

Release flags (`OFFLINE_EDITING_ENABLED`, `NOTION_MARKDOWN_WRITES_ENABLED`, `WORKFLOW_INLINE`) and owner settings are
listed in [Flags and release controls](FLAGS.md).

## Secrets

Set on the intended Worker under **Settings → Variables and Secrets**. The CLI `wrangler secret put --env production` targets the existing named production installation. Never place these in `wrangler.jsonc`.

| Name                         | Required                                         | Notes                                                                                                                                                                                                                                        |
| ---------------------------- | ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BETTER_AUTH_SECRET`         | Yes                                              | At least 32 random bytes. Signs sessions **and** is the `x-notes-internal` shared secret for Worker-to-Durable-Object calls. Rotation has a wider blast radius than it appears; see [Operations](OPERATIONS.md#rotating-better_auth_secret). |
| `BOOTSTRAP_TOKEN`            | Yes, until bootstrap                             | One-time operator install credential, compared in constant time against a SHA-256 digest. Delete or rotate after the owner exists.                                                                                                           |
| `OBSERVABILITY_PROBE_TOKEN`  | Yes                                              | High-entropy bearer value accepted only in `X-Observability-Token` on `GET /api/health/ready`. Store the same value in GitHub Actions.                                                                                                       |
| `DO_LOCATION_HINT`           | No                                               | One of `wnam`, `enam`, `sam`, `weur`, `eeur`, `apac`, `oc`, `afr`, `me`. If unset, derived from the bootstrap request's `cf.continent`, defaulting to `wnam`.                                                                                |
| `SLACK_CLIENT_ID`            | No                                               | Slack app client ID shared by the separate bot-install and Slack OpenID flows. Slack remains visibly disabled unless all four Slack values are set.                                                                                          |
| `SLACK_CLIENT_SECRET`        | No                                               | Slack app client secret. Register both `/api/slack/oauth/callback` and `/api/auth/callback/slack`; OpenID uses only `openid profile email`.                                                                                                  |
| `SLACK_SIGNING_SECRET`       | No                                               | Verifies slash commands, events, and interactive shortcuts; requests older than five minutes and signature replays are rejected.                                                                                                             |
| `SLACK_TOKEN_ENCRYPTION_KEY` | No                                               | High-entropy key used to encrypt bot access and refresh tokens with AES-GCM before D1 storage. Rotate by reinstalling Slack with the new key before removing the old deployment.                                                             |
| `WEBHOOK_ENCRYPTION_KEY`     | For webhooks                                     | Exactly 32 random bytes encoded as 43 characters of unpadded base64url. Encrypts integration webhook verification tokens with AES-GCM; webhook subscription creation and delivery remain unavailable when it is unset or malformed.          |
| `OPENAI_API_KEY`             | For workspace API writing                        | Operator API credential. Set as a Worker secret; the owner must also enable writing and API funding and configure usable models.                                                                                                             |
| `AI_TOKEN_ENCRYPTION_KEY`    | For ChatGPT plan connections                     | Independent high-entropy AES-GCM key for connection tokens and OAuth state. Preserve across deployments; rotation needs migration or reconnection.                                                                                           |
| `CHATGPT_CLIENT_SECRET`      | If provisioned client authentication requires it | Hosted OpenAI client secret. Only set after the hosted client contract is provisioned.                                                                                                                                                       |

`DO_LOCATION_HINT` is frozen into `workspaces.location_hint` at bootstrap and is **immutable in v1**.
Changing the secret later has no effect on an existing workspace. It influences first Durable Object
placement only; it is an optimization, not a data-residency boundary. D1 and other Cloudflare metadata
are not constrained by it.

For local development these live in `.dev.vars`; copy `.dev.vars.local.example`. The auto-discovered
`.dev.vars.example` contains only the private setup key for browser deployment. Portable deployments
generate missing internal secrets before owner initialization and preserve all existing secrets; see
[Browser deployment](DEPLOYMENT.md#browser-deployment).

## AI writing credentials

Workspace API writing and ChatGPT plan connections are independent funding paths. See [Operations](OPERATIONS.md#ai-writing-setup) for activation and verification.

| Name                         | Default | Notes                                                                                                             |
| ---------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------- |
| `CHATGPT_CONNECTION_ENABLED` | `false` | Enable hosted plan connections only after approval and live acceptance; this does not gate workspace API writing. |
| `CHATGPT_CLIENT_ID`          | unset   | Actual provisioned hosted client ID beginning with `oaiapp_`; other prefixes fail the connection gate.            |
| `CHATGPT_TOKEN_AUTH_METHOD`  | unset   | Provisioned `none` or `client_secret_basic` contract; the latter needs `CHATGPT_CLIENT_SECRET`.                   |
| `CHATGPT_SCOPES`             | unset   | Exact approved hosted inference scopes. Identity-only scopes cannot fund inference.                               |
| `CHATGPT_PLUGIN_ID`          | unset   | Installed NoteFlare plugin ID from its ChatGPT plugin URL. Enables citation deep links into the sidebar app.      |
| `CHATGPT_PLUGIN_MARKETPLACE` | unset   | Marketplace name for native deep links to a privately installed plugin. Leave unset for direct publication.       |

Never substitute a local/loopback identity for a hosted Worker client. The exact callback is the configured HTTPS `BETTER_AUTH_URL` followed by `/api/ai/chatgpt/callback`. Secret values belong in Worker secrets or the local example's private copy, not in client forms or tracked files.

## Bindings

Declared in `wrangler.jsonc`, typed in `src/worker/env.ts`.
Portable top-level defaults use `noteflare`; Cloudflare-selected names and provisioned IDs are reused.
The named legacy `production` environment retains the `cloudflare-realtime-notes` targets below so
existing data and infrastructure remain in place. The portable template also binds
`DELIVERY_DEAD_LETTER_QUEUE` so the native form provisions the consumer's dead-letter queue.

| Binding                          | Kind           | Target                                                                                                                                                             |
| -------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `DB`                             | D1             | `cloudflare-realtime-notes`, migrations in `migrations/`                                                                                                           |
| `BUCKET`                         | R2             | `cloudflare-realtime-notes`, preview `cloudflare-realtime-notes-preview`                                                                                           |
| `DOCUMENT`                       | Durable Object | class `Document`, SQLite-backed, hibernating                                                                                                                       |
| `TABLE`                          | Durable Object | class `TableAuthority`, SQLite-backed, server-ordered commands and disposable D1 projections                                                                       |
| `WORKSPACE_EVENTS`               | Durable Object | class `WorkspaceEvents`, SQLite-backed, hibernating, audience-filtered                                                                                             |
| `PASSWORD_CRYPTO`                | Durable Object | required class `PasswordCrypto`; 16 stateless shards run Better Auth scrypt through private RPC                                                                    |
| `NOTES_WORKFLOW`                 | Workflow       | resumable imports, exports, template clones, migrations, and reindexing                                                                                            |
| `DELIVERY_QUEUE`                 | Queue          | notification, email, Slack, and digest fan-out; configured with a DLQ                                                                                              |
| `DELIVERY_DEAD_LETTER_QUEUE`     | Queue          | Portable provisioning alias for the consumer’s dead-letter queue. Named production retains its existing queue association; this alias does not add a DLQ consumer. |
| `BROWSER`                        | Browser Run    | optional PDF generation and private Slack diagram SVG-to-PNG rasterization                                                                                         |
| `SEND_EMAIL`                     | Email Service  | optional email delivery; the UI reports it unavailable when absent                                                                                                 |
| `API_SOURCE_BURST_LIMIT`         | Rate Limit     | Pre-authentication `/v1` throttle: 300 requests per source per 10 seconds                                                                                          |
| `API_SOURCE_MINUTE_LIMIT`        | Rate Limit     | Pre-authentication `/v1` throttle: 1,800 requests per source per minute                                                                                            |
| `API_BURST_LIMIT`                | Rate Limit     | Authenticated `/v1` throttle: 100 requests per integration per 10 seconds                                                                                          |
| `API_MINUTE_LIMIT`               | Rate Limit     | Authenticated `/v1` throttle: 600 requests per integration per minute                                                                                              |
| `CLIENT_TELEMETRY_PREAUTH_LIMIT` | Rate Limit     | Browser telemetry pre-authentication throttle: 300 requests per hashed source IP per minute                                                                        |
| `CLIENT_TELEMETRY_LIMIT`         | Rate Limit     | Authenticated browser error reports: 20 requests per hashed user ID per minute                                                                                     |
| `OBSERVABILITY`                  | Analytics      | Fixed-position operational metrics; production dataset retained 3 months                                                                                           |
| `CF_VERSION_METADATA`            | Version        | Active Worker version ID, tag, and deployment timestamp                                                                                                            |
| `ASSETS`                         | Fetcher        | Static assets supplied by the Vite/Wrangler assets integration.                                                                                                    |

No KV, Workers AI, Vectorize, Hyperdrive, or Containers bindings are used. Slack is
inactive until its four secrets are configured. Verified integration webhooks can make outbound HTTPS
requests and require `WEBHOOK_ENCRYPTION_KEY`.

Durable Object class migrations are append-only:

```jsonc
"migrations": [
  { "tag": "v1", "new_sqlite_classes": ["Document"] },
  { "tag": "v2", "new_sqlite_classes": ["WorkspaceEvents"] },
]
```

Never rename or delete a class or binding without a Cloudflare Durable Object migration plan.

## Worker settings

| Setting                     | Value                                           | Effect                                                                                                                        |
| --------------------------- | ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `compatibility_date`        | `2026-08-14`                                    | Runtime behavior baseline                                                                                                     |
| `compatibility_flags`       | `nodejs_compat`, `global_fetch_strictly_public` | Required by Better Auth and to keep outbound webhook fetches on public network destinations                                   |
| `observability.logs`        | enabled, sampling `1`, invocation logs enabled  | 100% structured production and local Workers Logs                                                                             |
| `observability.traces`      | production `0.05`, local/E2E `1`                | Automatic and custom Workers Traces                                                                                           |
| `upload_source_maps`        | `true`                                          | Symbolicated stack traces in logs                                                                                             |
| `preview_urls`              | `false`                                         | Disabled; Durable Object Workers do not receive preview URLs                                                                  |
| `assets.not_found_handling` | `single-page-application`                       | SPA fallback                                                                                                                  |
| `assets.run_worker_first`   | `["/api/*", "/parties/*", "/v1/*", "/share/*"]` | Browser APIs, collaboration sockets, Notion-compatible APIs, and public shares invoke the Worker before static-asset fallback |
| `triggers.crons`            | `*/15 * * * *`                                  | Outbox recovery, digests, expiry, and cleanup; **required**                                                                   |

Cloudflare does not generate preview URLs for Workers that implement a Durable Object, and this
The Worker exports two Durable Object classes, so per-version preview URLs are unavailable. See
[Continuous deployment](CONTINUOUS_DEPLOYMENT.md#preview-urls-do-not-exist-for-this-worker).

## R2 key layout

| Prefix                                          | Contents                                         |
| ----------------------------------------------- | ------------------------------------------------ |
| `documents/{pageId}/epochs/{epoch}/current.bin` | Current Yjs snapshot for an epoch                |
| `documents/{pageId}/versions/{versionId}.bin`   | Immutable version snapshots                      |
| `diagrams/{pageId}/epochs/{epoch}/current.bin`  | Current diagram Yjs snapshot for an epoch        |
| `diagrams/{pageId}/epochs/{epoch}/projections/` | Structured diagram JSON projections              |
| `diagrams/{pageId}/epochs/{epoch}/thumbnails/`  | Generated private SVG thumbnails                 |
| `diagrams/{pageId}/versions/{versionId}.bin`    | Immutable diagram version snapshots              |
| `assets/{workspaceId}/{uuid}`                   | Attachment bodies, server-generated private keys |
| `link-previews/{workspaceId}/{hash}`            | Disposable raster images for cached link cards   |

## Tunable constants

These are compile-time constants. Changing one requires a code edit and a redeploy; none is
configurable at runtime.

| Constant                                                | Value                                                                    | Source                                          |
| ------------------------------------------------------- | ------------------------------------------------------------------------ | ----------------------------------------------- |
| Yjs save debounce                                       | 1 s, 5 s maximum                                                         | `src/worker/document.ts` `callbackOptions`      |
| `COMPACTION_DELAY_MS`                                   | 30 s                                                                     | `src/worker/document.ts`                        |
| `ALARM_RETRY_DELAY_MS`                                  | 5 s — the transition-deferral delay, and the base of the restore backoff | `src/worker/document.ts`                        |
| `RESTORE_RECONCILIATION_MAX_DELAY_MS`                   | 5 min — the ceiling that backoff holds at                                | `src/worker/document.ts`                        |
| `VERSION_INTERVAL_MS`                                   | 15 min                                                                   | `src/worker/document.ts`                        |
| `VERSION_RETENTION_MS`                                  | 30 days, and at most 200 versions per page                               | `src/worker/document.ts`, `pruneVersions`       |
| `WARN_BYTES`                                            | 16 MiB                                                                   | `src/worker/document.ts`                        |
| `READ_ONLY_BYTES`                                       | 24 MiB                                                                   | `src/worker/document.ts`                        |
| Connections per document epoch                          | 30, then close `4429`                                                    | `src/worker/document.ts` `onConnect`            |
| Connection grant lifetime                               | `min(session expiry, now + 5 min)`                                       | `src/worker/index.ts` `handlePartyRequest`      |
| `UPDATE_CHUNK_BYTES`                                    | 1 MiB                                                                    | `src/shared/bytes.ts`                           |
| `MAX_UPLOAD_BYTES` (single-shot form upload)            | 10 MiB                                                                   | `src/worker/attachments.ts`                     |
| `MAX_ATTACHMENT_BYTES` (chunked multipart upload)       | 10 GiB                                                                   | `src/worker/attachments.ts`                     |
| Multipart part size                                     | 8 MiB default, clamped to 5-64 MiB                                       | `src/worker/attachments.ts`                     |
| `UPLOAD_SESSION_TTL_MS`                                 | 24 h; each accepted part pushes the deadline out                         | `src/worker/attachments.ts`                     |
| `PAGE_BATCH_MAX`                                        | 50 pages per batched create                                              | `src/worker/index.ts`                           |
| `TABLE_LEASE_DURATION_MS`                               | 60 s                                                                     | `src/worker/index.ts`                           |
| Table row limit (`TABLE_MAX_ROWS`)                      | 20000, enforced on write only                                            | `src/shared/table-limits.ts`                    |
| Table page size (`TABLE_PAGE_DEFAULT`/`TABLE_PAGE_MAX`) | 500 default and maximum rows per read                                    | `src/shared/table-limits.ts`                    |
| Sorted table depth (`TABLE_SORT_MAX_OFFSET`)            | 5000 rows reachable by offset when sorting                               | `src/shared/table-limits.ts`                    |
| Bulk write caps                                         | 50 columns, 200 rows, 2000 cells, 1 MiB body per request                 | `src/shared/table-limits.ts`                    |
| Bulk receipt retention                                  | Durable until the table/page cascade removes it                          | `table_bulk_writes`                             |
| Page-create receipt retention                           | Durable until the page/workspace cascade removes it                      | `page_create_receipts`                          |
| `PAGE_MOVE_RECEIPT_RETENTION_MS`                        | 7 days; expired receipts are pruned on each cron tick                    | `src/shared/page-move.ts`                       |
| `PAGE_MOVE_RECEIPT_PRUNE_BATCH_SIZE`                    | 1000 expired receipts per delete                                         | `src/shared/page-move.ts`                       |
| `PAGE_MOVE_RECEIPT_PRUNE_MAX_BATCHES`                   | 10 delete batches per cron tick                                          | `src/shared/page-move.ts`                       |
| `DELETION_TARGET_BATCH_SIZE`                            | 50                                                                       | `src/worker/index.ts`                           |
| `CLEANUP_LEASE_MS`                                      | 15 min                                                                   | `src/worker/cleanup.ts`                         |
| `DOCUMENT_PURGE_TIMEOUT_MS`                             | 30 s                                                                     | `src/worker/cleanup.ts`                         |
| `ARCHIVE_DISCONNECT_BATCH_SIZE`                         | 25                                                                       | `src/worker/archive.ts`                         |
| `ARCHIVE_DISCONNECT_TIMEOUT_MS`                         | 30 s                                                                     | `src/worker/archive.ts`                         |
| `ARCHIVE_DISCONNECT_LEASE_MS`                           | 60 s                                                                     | `src/worker/archive.ts`                         |
| Search results / terms / query length                   | 30 / 20 / 200 chars                                                      | `src/worker/index.ts`                           |
| Mentions per page                                       | 100                                                                      | `src/worker/index.ts`                           |
| Mention suggestions                                     | 10 pages + 10 members                                                    | `src/worker/index.ts`                           |
| Invite lifetime                                         | 7 days, one use                                                          | `src/worker/index.ts`                           |
| Hidden-tab disconnect                                   | 30 s                                                                     | `src/client/collaboration.ts`                   |
| Client reconnect backoff                                | `min(30 s, 1 s × 2^min(attempt, 5))`, jittered                           | `src/client/retry.ts`                           |
| Restore reconciliation backoff                          | `min(5 min, 5 s × 2^attempt)`, jittered                                  | `src/worker/document.ts`, `src/shared/retry.ts` |

Both backoffs draw from `jitteredBackoff` in `src/shared/retry.ts`, which applies equal jitter: the
delay lands anywhere in `[ceiling / 2, ceiling]`, so a fleet that failed together does not retry in
lockstep. For a pending restore the ceilings run 5 → 10 → 20 → 40 → 80 → 160 → 300 seconds and then
hold. The attempt count and the time the next attempt is due are persisted in the room's own SQLite
(`document_meta.restore_attempts` and `restore_retry_at`) because the Durable Object hibernates; both
reset when the restore resolves or a new one starts. See
[Troubleshooting](TROUBLESHOOTING.md#pending-restore-backoff).

The 24 MiB read-only flag is **sticky**. It is written as
`read_only = CASE WHEN ? THEN 1 ELSE read_only END`, so shrinking a document never clears it. Recovery
requires restoring an earlier version into a fresh epoch. See
[Operations](OPERATIONS.md#document-size-and-the-sticky-read-only-flag).

## Cron drain rates and backoff

The scheduled handler runs every 15 minutes (`triggers.crons`) and processes retry queues and retention
cleanup with per-tick caps. These determine how long a backlog takes to clear, and whether a stalled row
is broken or merely waiting. Four ticks per hour, so multiply any per-tick cap by four for hourly capacity.

| Work item                    | Per tick | Backoff                                 | Effective ceiling |
| ---------------------------- | -------- | --------------------------------------- | ----------------- |
| `deletion_jobs`              | 10       | `min(24 h, 1 h × 2^min(attempts-1, 4))` | 16 h              |
| `archive_disconnect_targets` | 50       | `min(1 h, 10 s × 2^min(attempts-1, 8))` | 42 min 40 s       |
| `attachment_uploads`         | 50       | `min(1 h, 10 s × 2^min(attempts-1, 8))` | 42 min 40 s       |
| Expired `page_move_receipts` | 10000    | n/a; oldest receipts first              | n/a               |

The outer `min` in each expression is never reached: the attempt clamp caps the exponent first, at
`1 h × 2^4` and `10 s × 2^8` respectively. Read the effective ceiling column, not the outer bound.

Two consequences worth internalising:

- A deletion job's **first** retry is a full hour away. A job that fails once will not be retried
  sooner, no matter how transient the cause.
- At 10 jobs per tick and four ticks per hour, a backlog of 60 deletion jobs takes at least 90 minutes to
  drain even if every attempt succeeds.

Archive disconnects are far more forgiving: 50 per tick with a 10-second initial backoff.

An outbox sweep is bounded to five batches of 50 rows and protected by a five-minute singleton lease.
Producers that encounter the lease request an atomic rescan from its owner. If immediately available rows
remain at the cap, the owner queues a continuation; contended continuation deliveries back off, and the cron
remains the recovery path if that queue send fails.

Word (.docx) imports create one document page after preview and confirmation. Tables allow at most
256 logical columns, 10,000 cumulative source rows, and 10,000 cumulative expanded cells across the
document, including empty/nested tables, merged spans and padding. Malformed span text and nonpositive
spans become 1; finite fractions truncate and rowspans clamp to the remaining source rows. Simplifications
appear in import issues. Excessive column/cell expansion, numeric overflow and infinity fail with
`docx_tables_too_large`. Consecutive Code-style paragraphs become one plain code block separated by newlines.
Word exports are
available for document pages and produce a single file without requiring Browser Rendering. They
preserve rich text, nested lists, basic tables, and embedded PNG/JPEG/GIF images. Uploads are limited
to 24 MiB; expanded archives and exported files are limited to 64 MiB, with a 24 MiB embedded-image
budget counting unique embedded assets. Main document parts are resolved from package relationships and validated ZIP entries are reused for conversion. Our generated export title is removed on reimport; external title paragraphs remain body content and filenames supply page names. Code preserves line breaks/tabs. Export preserves merged spans; import expands them into aligned editor cells. External images and attached files remain links. Word layout, nested tables, and
custom blocks may be simplified; the import preview or export job reports warnings. Headers,
footers, precise pagination, review metadata, and offline Word operations are not preserved.

PDF and portable HTML exports accept at most 64 accessible linked-diagram thumbnails and load them
sequentially. PDF rejects more than 24 MiB of thumbnail bytes; portable HTML uses the export's 64 MiB
artifact limit. Non-portable exports resolve diagram links in bounded query batches without loading thumbnails.

Expired move receipts are retention cleanup, not retry work. Each pass deletes up to ten batches of
1000 rows. Reaching that catch-up limit emits a warning because expired rows may remain; a sustained
expiration rate above 40000 receipts per hour (10000 per tick, four ticks) will outgrow the configured
cleanup capacity.

## Security headers

Served from `public/_headers` for all asset paths:

```
X-Content-Type-Options: nosniff
Referrer-Policy: strict-origin-when-cross-origin
Permissions-Policy: camera=(), microphone=(), geolocation=()
Content-Security-Policy: default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' blob: data:;
  style-src 'self' 'unsafe-inline'; font-src 'self' data:; script-src 'self'; object-src 'none';
  base-uri 'self'; frame-ancestors 'none'
```

## Authentication policy

| Property                   | Value                                                                                          |
| -------------------------- | ---------------------------------------------------------------------------------------------- |
| Password minimum           | 8 characters                                                                                   |
| Public sign-up             | Blocked; `/api/auth/sign-up/email` returns `registration_closed`                               |
| Email verification         | Not implemented, by design                                                                     |
| Password reset             | Not implemented, by design — an owner revokes and reinvites                                    |
| Invites                    | One use, SHA-256 hashed, 7-day lifetime                                                        |
| Roles                      | `owner`, `editor`, `viewer`                                                                    |
| Connection reauthorization | Every 5 minutes                                                                                |
| Application rate limiting  | `/v1` and browser telemetry use Worker Rate Limit bindings; authentication still relies on WAF |

## Slack thread mirrors

Channel mappings remain one-way until an owner with a verified Slack identity selects **Validate and enable mirror**
in Slack Settings. The bot and the owner must be channel members. Mirroring requires `chat:write`, `channels:read`,
`groups:read`, `channels:history`, `groups:history`, and `users:read`; public/private channels are supported, while DMs,
MPIMs, Slack Connect, and archived channels are rejected. Existing search, unfurls, and notifications retain their
original scope requirements.

A page mirror takes precedence over its space mirror when a new thread link is reserved. Existing links keep their
original mapping while it remains enabled and covers the page. Mirroring covers new comments and resolution changes
independently of one-way notification filters/cadence; enabling it does not backfill history. Disabling or deleting a
mapping retires its roots. Re-enabling permits a new root on the next eligible event. Muted/snoozed mappings suppress
new roots and channel notifications, but replies on existing roots continue.

One-way notifications have separate channel health from mirror validation. Shared channels may receive one-way
notifications even though they cannot host mirrors. A definitive channel failure blocks that mapping's notifications
and discards waiting events; an owner can verify bot access in Settings to resume with new events. An installation token
failure is shown separately and requires reauthorization; it does not disable mirrors or mislabel a channel as lost.

Slack replies require a current OpenID-verified member, channel membership, and current page access. Resolve/Reopen
uses NoteFlare's existing resolution permission. Bot messages, edits, deletes, and unsupported message subtypes are
ignored. A `thread_broadcast` pointer is resolved against the actual threaded reply before import and deduplicated
against an ordinary message event by its reply timestamp. Conversion accepts at most 16 KiB of Slack text, 50 distinct mention tokens, 201 text blocks, and 300 inline
nodes before the existing 32 KiB comment validation. Unknown mentions remain plain text. Delivery rechecks current
authority; disconnect invalidates queued work and requires identity verification and mirror opt-in after reconnect.

Outbound posts carry an opaque delivery marker. A lost response or abandoned send stays pending through a
60-second settle window from the send attempt. History verification starts after that window, processing one page
of up to 100 messages per invocation and persisting progress in `slack_history_verifications` without a fixed total
page cap. The search window is then fixed and timestamp pagination resumes across invocations. Replies waiting
for an earlier delivery stay pending; Settings shows waiting and
unresolved reconciliation separately. An uncertain send is never blindly reposted. Do not reset a `sending` record
to `pending`: Slack may already have accepted it. Installation authentication outages and failed history lookups pause
the reconciliation clock. After 24 eligible hours without confirmation, an uncertain reply is skipped and later
replies can continue. An uncertain root retires its link, so a later eligible event can establish a new root.
History permission loss holds the send for owner verification or reauthorization. Disabling the mirror retires its
unsent work without deleting Slack history.
Ephemeral denials are best effort and never fall back to public channel messages.
Definitively rejected replies are recorded as failed and skipped so later replies continue; a rejected root retires
its link. Pending receipts and deliveries are redriven with bounded backoff, at most eight eligible redrives or 24
eligible hours. Authentication outages pause those limits; ordering waits consume no redrive budget. Slack Settings
retains terminal delivery failures, including after mapping deletion, until an owner acknowledges their visibility.
Acknowledgment does not retry or remove a delivery. Owners can Verify and resume after repairing channel access.
Unapplied buttons expire after ten minutes.

### Discussions under page links

On a mirrored channel, an owner can also select **Save replies under links**. It is off by default. The first reply under
a message that links to exactly one NoteFlare page then starts a comment thread on that page, and the thread syncs like
any other mirror. This covers links that members post and pages shared by the bot.

- The replying member needs a connected Slack account and access to the page. Other replies stay in Slack, without a
  notice.
- NoteFlare never edits a member's message. It posts one notice in the Slack thread saying that replies are saved, with
  **Resolve** and **Reopen** buttons.
- The page must be covered by the channel's mapping, and the channel must not be muted or snoozed when the thread starts.
  A mirrored mapping of the page itself decides instead of its space's.
- A message that links to two or more different pages starts nothing, even if some of them are archived or private.
- The person who posted the link does not need a NoteFlare account. NoteFlare notes which messages in mapped channels have
  a link, in `slack_linked_messages`, for 90 days. When a reply arrives it reads that message from Slack, so an edited
  message counts as it reads now. Replies under other messages are ignored without being saved. The text of a reply that
  may start a thread is also read from Slack at that time, and is not kept while it waits.

Turning the switch off stops new threads. Threads that already started keep syncing until mirroring is turned off.

## Interactive Slack workspace

`/notes <query>` opens a search modal with space, tag, page-kind, and archive filters. Search and pagination
show ten currently accessible results at a time. Search matches meaning as well as words when
`SEMANTIC_SEARCH_ENABLED` is on. A ranked result set lasts five minutes; paging after that restarts from the first page
and says so. **Share** on a result posts its page card to an internal channel that both the member and the bot belong
to, with an optional note. Pages in private spaces can go only to channels mapped to that space or page. Access is
checked again before posting, a share older than ten minutes is dropped, and `slack_posts` holds the receipt used to
find a post whose response was lost. The Slack App Home Mentions tab shows ten mentions per page,
with unread state and a **Mark inbox read** action. Opening Home starts a fresh inbox snapshot; Next and Previous
continue within that snapshot. Configure the manifest's interactivity **Options Load URL** alongside its Request URL
to load Space and Tags options. Members must verify their Slack identity from NoteFlare Settings
before searching. New mentions use the actor of the update that introduced them; historical or automated mentions
without proven provenance display “A collaborator.”

Canonical thread roots offer Resolve/Reopen and page Watch/Unwatch. A page Unwatch also overrides a watched
space. Workspace owners can Mute/Unmute or Snooze the mapping for 1, 8, or 24 hours. Unmute clears both mute
and snooze; Snooze replaces an indefinite mute. These controls also appear in Slack Settings without requiring an
active root. Wholly missed daily digest windows are dropped; uncertain sends remain available for reconciliation.
Each digest message contains at most ten pages. Unchanged open work fills unused slots in the first message
only; later messages and late-event continuations contain qualifying changes. Retries preserve the first
message's selected pages. Retryable delivery receipts allow eight successful redrive enqueues with backoff;
confirmed digest-partition progress resets that budget. Paused destinations and uncertain sends preserve
their evidence. Import publication retains Activity while suppressing channel posts. Multi-page moves/archives
send one title-free summary immediately for both cadences, and their events are excluded from scheduled digests.
Pending digests are discarded on mute or snooze, and unmute resumes with new events. Owners can create
or view the current public share from a supported root or mapped page unfurl. The link is returned as a channel-level
ephemeral to the acting user while they are active in Slack; an uncertain send is never blindly reposted. These actions
recheck current identity, membership, mapping, and page permissions when delayed work runs; old buttons and
saved modal state do not grant access. Owners may create a replacement share privately from a revoked pinned reference; its old public URL stays revoked.

Page links posted in Slack show the space, kind, last editor, and, for tasks, status, assignee, and due date. When
someone without a connected account posts a NoteFlare page link, Slack privately invites them to connect, at most once a
week. The invitation reads the same whether or not the page exists, and is not sent to guests, bots, or people in
channels shared with another organization.

### Tasks and pages as Slack Work Objects

With `SLACK_WORK_OBJECTS_ENABLED` on, a page link becomes a
[Slack Work Object](https://docs.slack.dev/messaging/work-objects-implementation). Selecting its preview opens a panel
with the page's details and comments. The Slack app needs **Work Object Previews** turned on, which the manifest from
Slack Settings does. No new permission is needed. If Slack does not accept a Work Object, the ordinary preview is sent
and `slack.work_object.rejected` is logged.

- NoteFlare checks the viewer's connected account and page access each time Slack asks for the panel. Slack must still
  report the account as an active full member. A page they cannot open and a page that does not exist give the same
  answer. Slack may show a panel again for up to ten minutes without asking.
- People who can edit a task can change its title, status, assignee and due date. If someone else changed the same field
  in the meantime, the form names their value and asks before replacing it. Changes to other fields are kept.
  The assignee menu lists everyone who can be given the task. Teams of 100 people or more get Slack's own list instead,
  which works for people who have connected their Slack account.
- The Comments tab shows open discussions from oldest to newest, starting with the latest 30. Members can comment, reply,
  and edit or delete their own comments. A comment with formatting that Slack cannot show can be edited only in
  NoteFlare. Resolved discussions stay in NoteFlare, and accept no replies from Slack.
- A person mentioned in Slack is notified if they have connected their account and can open the page. Otherwise the
  comment says “@Slack member.”

### Live tables in Slack

Editors of a table can choose **Post to Slack** on a saved view that is not personal. The channel must be mapped to the
table's space or page and validated, and both the editor and NoteFlare must be members of it. Private channels are
offered only to their members and to workspace owners.

- The message shows the view's filter, order, and properties, up to 200 rows and 20 properties. Long tables say how much
  is shown. Relations are not included, because their titles can come from other spaces.
- **Everyone in the channel can read the message**, including people who cannot open the table in NoteFlare.
- Edits update the message about once a minute at most. An edit made while Slack is unavailable is retried.
- Each update checks access again. If the person who posted it loses access, the mapping is removed or fails validation,
  the channel is shared with another organization, or the table or view is archived, moved out of reach, deleted, or made
  personal, the message is replaced with “This NoteFlare table is no longer shared here.”
- Clearing a message is repeated until Slack does it, through outages and lost authorization. The record outlasts a
  deleted table for that long. If Slack is disconnected, NoteFlare is removed from the channel, or the channel is
  archived, NoteFlare cannot edit the message anymore, so delete it in Slack.
- A view that needs repair keeps its last contents, because it would otherwise show rows that its filter leaves out.
- The person who posted it and workspace owners can choose **Stop sharing**, which clears the message the same way.
  Someone who can no longer edit the table finds it under **Slack posts**.

Posts are tracked in `slack_posts` and sent from the `slack_post` topic. Triggers from migration
`0132_slack_live_tables.sql` queue an update when the table, its page, or its access changes.

### Form responses in Slack

An owner can send new form responses to a mapped, validated channel from **Forms → Slack** on the table. The post is
saved in the same D1 batch as the response, so repeated submissions and recovery never add a second one. A form without
a channel, or a disconnected Slack app, never keeps a response from being saved.

- **Answers are hidden** until the owner selects them, up to 10 per form. Everyone in the channel can read the selected
  ones. Answers are sent as literal text, so anonymous people cannot mention the channel or hide a link.
- **Claim** adds the person who clicked to a person property. The first of two people gets the response.
- **Status** is a menu for a status or select property with up to 100 options. The channel always sees its current
  value, also when that property is a question on the form. A message lists the options that existed when it was last
  drawn. Choosing one, or changing the response, brings the list up to date.
- Both buttons need a connected Slack account and edit access to the table. Anyone else gets a private notice, and
  nothing changes.
- The message follows later edits to that response in NoteFlare. It is cleared when the response or its table is deleted.
- When NoteFlare finds that the channel is shared with another organization, every form response there is cleared. With
  `SLACK_CHANNEL_VALIDATION_ENABLED` it checks about every 15 minutes, and it always checks before showing answers.
- A response is still posted up to 24 hours after a Slack outage. If the latest one could not be posted, the form
  builder says why.

Removing the channel mapping, archiving the table, or choosing **Nowhere** stops new posts and disables the buttons on
earlier ones. Earlier messages keep the answers they already show until their response changes or someone clicks a
button, which clears them. In the same way, an answer that is no longer selected stays in earlier messages until then.
Delete those messages in Slack to remove the answers at once.

The settings are in `public_forms.slack_json`, the posts are in `slack_posts` with kind `triage`, and clicks are saved
in `slack_interaction_receipts` and applied from the `slack_triage_action` topic.

Personal Slack messages are off until a member sets Slack to **Immediate** for an event in notification preferences. A
message shows the comment it is about and offers only what that member can do at that moment:

| Message          | Buttons                                                              |
| ---------------- | -------------------------------------------------------------------- |
| Mention or reply | **Reply**, **Resolve** (editors and the thread's author), **Snooze** |
| Task assigned    | **Mark done** (editors of the task list), **Snooze**                 |
| Reminder         | **Snooze**                                                           |

**Reply** opens a form, so NoteFlare never reads direct messages. Each press is saved in `slack_interaction_receipts`
and runs once from the `slack_dm_action` topic. It works only for the recipient, rechecks their Slack identity and page
access in the transaction that makes the change, and is dropped after ten minutes. The message then updates to show the
result; if the member has lost access, its text is removed. **Snooze** sends the message again after an hour, at 9:00
the next morning, or at 9:00 on the next Monday, in the time zone from the member's notification preferences. The last
choice counts, and it counts from the press. Snoozing makes the notification unread again. A snoozed message is not sent
if, after the press, the notification was read or archived, the thread or task was finished, the date reminder was
removed or moved, access was lost, or Slack messages were turned off. Changing from immediate messages to a digest does
not cancel it. If Slack cannot update a message after a press, the update is retried with other Slack work for up to 24
hours.

Captured threads use Slack display names and the capturing member's time zone. NoteFlare reads up to 50 profiles per
capture through `users:read`; any it cannot read appear as “Slack member.”

Before first Slack deployment, apply all forward migrations through `0079_slack_verified_recovery.sql` and
configure `SLACK_DIGEST_DEFAULT_TIMEZONE` for new mappings. Follow the
[Slack review follow-up migration procedure](UPGRADING.md#slack-review-follow-up-migration): pause queue delivery,
disable validation, wait 16 minutes for existing invocations to drain, export D1, then apply migrations and deploy
while delivery remains paused through verification. The migration adds persisted history progress,
method cooldowns, mapping recovery indexes, and verified-only authorization; it drops link tokens without converting
or replaying historical Slack records. Deployment and production activation are separate from code preparation.
Channel revalidation runs independently when validation is enabled. Saved schedules and delivery fences remain intact.

Queue transport failures retry with sanitized error text and exponential backoff from ten seconds to one hour.
They spend no delivery redrive budget. An ordinary recovery enqueue keeps its intent through transport failures
and charges the eight-redrive budget once after a successful enqueue; validation coordination stays exempt.
Recovery deduplicates sibling rows by receipt. A scope-paused sibling defers its unpaused siblings for thirty
minutes without consuming a recovery attempt. Stale checkpoints receive a fenced two-second recheck;
newer consumer schedules and scope pauses remain intact. Activity outbox rows retain Round 2 ownership
while validation is disabled and resume when it is enabled.

Digests filter actor access, templates, and mapping ownership before selection limits, with at most 200
denied events retired per pass. Bulk summaries validate each unpaused contributing mapping before selection.
Temporary validation failures preserve pending events and undo sending checkpoints before dispatch. Only
`channel_not_found`, `not_in_channel`, `is_archived`, `shared_channel`, and `unsupported_channel_type` permanently
invalidate a channel during validation. Pending digest events lose replay eligibility when their actor loses
membership, account protection, or applicable integration authority, including events never assigned to a
message. Uncertain sends retain their evidence. Page departures can still use sanitized messages.

Share responses require the verified identity captured when the request was accepted. Missing or malformed identity
evidence remains blocked; runtime recovery never reconstructs a historical grant. Current owner, page, share,
channel membership, and final authorization checks still apply.

Reauthorization resumes each scope-paused operation only when its required permissions are present.
Text notifications can resume without `files:write`; mirroring retains all mirror permissions and unfurls
retain `links:write` regardless of the share-refresh flag. Round 2 retry budgets survive reauthorization.
Channel-validation scope failures retain the channel state and are cached until credentials or the
destination change or an explicit repair proves access. Thumbnail delivery checks Browser Rendering before upload permissions; an absent
binding fails the artifact, while a missing upload scope preserves its existing file allocation and pauses that job.

Notification repair returns success once the configuration is saved and wakes eligible pending work.
Verification of older uncertain deliveries runs in the background. If Slack limits that verification or another
worker owns the claim, the older delivery stays unresolved and protected from duplicate posting. Owners
can use **Verify and resume delivery** to retry verification; no automatic verification workflow is added.

Each Round 2 recovery pass on the existing 15-minute cron examines at most 200 indexed outbox candidates
and attempts to enqueue at most 50 distinct receipts, ordered by effective deadline and ID. Examined paused
or blocked work moves 30 minutes forward without changing evidence or retry counts. Explicit recovery
wakes eligible work immediately. Claim rechecks have separate deadlines so a crashed claim can recover
on the next maintenance pass despite a long delivery backoff. Invalid payloads retain their rows and record
`invalid_round2_payload` with recovery deadlines cleared. Large backlogs may need several passes; delivery
history is retained and no recovery continuations or cron-frequency changes are introduced.

Paused outbox permissions use cumulative clauses with alternatives inside each clause. Conversation
read/history permissions follow the affected channel type; mirror permissions remain cumulative.
Reauthorization resumes only eligible jobs and preserves Round 2 retry budgets. Settings and Slack
unmute controls, snooze expiry, and successful authentication recovery wake safe pending receipts;
healthy token rotation preserves ordinary backoff. Bulk receipts participate in delivery verification.

Abandoned thumbnail allocations are recorded in `slack_file_cleanup_jobs` before their artifact ID is
cleared or the artifact is retired/deleted. Successfully uploaded files are excluded. Cleanup does not
require `BROWSER` or enabled thumbnail flags, but needs `files:write` and credentials for the saved Slack
team/bot identity. The initial deletion counts toward a maximum of **two total deletion attempts**.
Credential/scope prechecks spend no attempt. A failed first dispatch retries no sooner than 15 minutes,
respecting longer Slack retry delays; each cron pass examines at most 25 due cleanup jobs.
Reauthorization can resume paused cleanup but never resets its attempt budget. Authentication failures
from cleanup also mark the installation unhealthy so Settings offers reauthorization. Allocations returned
after claim takeover or artifact removal enter the same ledger with their original Slack identity.

Permanent failures, exhausted attempts, and unverifiable ownership appear in Slack delivery health as
thumbnail cleanup failures. Clearing that notice acknowledges it without restarting cleanup. Operators
can inspect `id`, `file_id`, `team_id`, `bot_user_id`, `attempt_count`, and `last_error` in the cleanup ledger,
then remove the file using the owning Slack identity or confirm its absence in Slack. `file_not_found`
does not prove deletion because Slack also returns it for inaccessible files. Keep the ledger record;
manual remediation does not grant another automatic attempt or require a new owner retry workflow.
To inspect manual-attention records in the D1 console, run:

```sql
SELECT id, file_id, team_id, bot_user_id, attempt_count, last_error
FROM slack_file_cleanup_jobs
WHERE state = 'failed'
ORDER BY updated_at, id;
```

## Documents, task lists, and Slack capture

Use the sidebar's contextual creation menu to create a Document, Table, Task List, or Diagram at the displayed destination. Document width is saved per page; sidebar width, collapse state, recent pages, and task view are saved per user in the browser. Home lists recent pages, and normal startup restores the last accessible page. The unified Inbox contains notifications and mentions. Background work is listed under **Imports & exports**.

Retirement or purge during a pending Notion write or receipt lookup returns `409 conflict_error` with
“The mutation outcome is unknown. Fetch the page before retrying.” The document room retains its `410` response.
Synchronous and asynchronous Markdown handlers stop without automatically repeating that mutation.

Task lists use existing table rows and linked documents. **Edit tasks** acquires the table's exclusive lease; **Finish editing** releases it. Table and Board show the same assignee, status, and due date. **My Tasks** lists assignments across accessible spaces. Task descriptions and comments use normal document collaboration. Task property changes from My Tasks or Slack acquire a short lease and return an actionable conflict while any table editor holds the lease. Retry is explicit; metadata changes are never silently queued. Due-date filters currently use UTC. Anonymous public task-list shares show “Assigned” without exposing account names or IDs.

`/notes new` opens document creation, `/notes task-list` creates a task list, `/notes task` creates a task, and `/notes tasks` opens My Tasks with edit controls. Message shortcuts capture one message or a thread into a document or task at an explicit destination, with source attribution. Captured content is staged and published through the verified import Workflow, so a failed capture leaves no partial page; the Activities tray offers a retry, and repeated form delivery or Slack retries return the same capture receipt. Rich editing opens NoteFlare. App Home also shows recent Inbox updates and assigned tasks. Existing channel discussion mirroring and public-share controls continue to apply to task detail documents.

Apply additive migration `0047_workspace_experience.sql` together with this release. Existing tables remain ordinary tables. Reimport the updated Slack manifest to expose the command hints; capture uses the existing channel/history permissions and requires current channel membership and verified identity. This release does not add external guest editing or simultaneous table editing.

## Environments

`wrangler.jsonc` declares portable new-install defaults at the top level and two named environments: `production` retains the existing installation, and `notes-checks-e2e` serves the local browser harness. Ordinary local `pnpm build`, `pnpm run deploy`, and `pnpm run deploy:production` select named production; `pnpm run deploy:one-click` selects the portable target. Workers Builds resolves its target before building, as described in [Deployment](DEPLOYMENT.md#portable-updates-and-custom-domains).

Default `pnpm dev` overrides the Worker and R2 identities in `vite.config.ts` to preserve existing local storage: `cloudflare-realtime-notes` for the Worker and bucket, and `cloudflare-realtime-notes-preview` for the preview bucket. D1 keeps its existing local identity. This compatibility override applies only to default development; named environments, E2E, and portable deployments retain their selected identities.

There is no staging environment. `nightly.yml` refers to a `STAGING_BASE_URL` repository variable for
its realtime load check, but no configuration in this repository deploys such an environment; it must
be created and maintained separately if wanted. See
[Operations](OPERATIONS.md#known-gaps).

Disabling channel validation holds all channel and digest delivery. Backlog and recovery markers are retained and
excluded from runnable health counts. Enabling validation resumes the backlog without spending another retry.
Verify and Repair process one bounded batch: at most five receipts, five history calls, and twenty seconds.
Responses report checked, confirmed, blocked, pending, and paused work, with `nextCursor` and `retryAt` for
continued verification. Recent uncertain sends remain incomplete through the 60-second settle window without
making history calls. After settling, incomplete searches retain timestamp progress and their fixed search window.

## Cloudflare platform options

See [the coordinated release runbook](implementation/cloudflare-platform-release.md) for dependency order, Free allowances and deployment gates. No optional paid resources are automatically provisioned.

| Name                          | Meaning                                                                                         |
| ----------------------------- | ----------------------------------------------------------------------------------------------- |
| `CANONICAL_REDIRECTS_ENABLED` | Redirect workers.dev in managed releases. Disable that ingress before setting this to `false`.  |
| `PUBLIC_OPERATOR_SETTINGS`    | Private service binding for reading public Worker settings in the owner dashboard.              |
| `PUBLIC_CONTENT`              | Public Worker's private binding to the application entry point for shares and form submissions. |

| Name                         | Meaning                                                                                                                                                                         |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PLATFORM`                   | SQLite PlatformCoordinator binding; durable background recovery in separate alarm invocations.                                                                                  |
| `PLATFORM_QUEUE`             | Optional dedicated Queue producer/consumer; use batch size one. D1 intents survive queue expiry.                                                                                |
| `AI`                         | Optional Workers AI binding; required when semantic retrieval is enabled.                                                                                                       |
| `SEMANTIC_INDEX`             | Optional Vectorize index; 384 dimensions, cosine similarity. Create indexed spaceId metadata before backfill.                                                                   |
| `SEMANTIC_MAX_STORED_CHUNKS` | Active vector chunk budget; default 10000, reserve replacement headroom.                                                                                                        |
| `SEMANTIC_DAILY_TOKEN_LIMIT` | Application embedding token budget; default 100000. Not equivalent to the account neuron quota.                                                                                 |
| `SEMANTIC_DAILY_QUERY_LIMIT` | Daily query embedding ceiling; default 2000.                                                                                                                                    |
| `D1_READ_REPLICATION_ROUTES` | Comma-separated tree,backlinks,search,v1; omit a route for primary-only rollback.                                                                                               |
| `AUTH_MODE`                  | local (default) or access_required. Enforced mode requires a canonical custom app origin.                                                                                       |
| `ACCESS_TEAM_DOMAIN`         | Trusted HTTPS cloudflareaccess.com issuer origin.                                                                                                                               |
| `ACCESS_AUD`                 | Access application audience; distinct per environment.                                                                                                                          |
| `TURNSTILE_SITE_KEY`         | Public widget key. Configure app/public challenge hostnames.                                                                                                                    |
| `TURNSTILE_SECRET_KEY`       | Worker secret for Siteverify. Verification failures fail closed.                                                                                                                |
| `PUBLIC_BASE_URL`            | Canonical custom HTTPS public origin, separate from the private app.                                                                                                            |
| `PUBLICATIONS_BUCKET`        | Separate private R2 publication bucket. Never alias the original attachment bucket.                                                                                             |
| `IMAGES`                     | Optional Images binding for persisted sanitized derivatives.                                                                                                                    |
| `FORMS_DAILY_LIMIT`          | Successful submissions per form/day; default 100. Idempotent retries do not count twice.                                                                                        |
| `CF_ZONE_ID`                 | Cloudflare zone used for customer hostname provisioning.                                                                                                                        |
| `CF_ACCOUNT_ID`              | Cloudflare account identifier for optional platform operations.                                                                                                                 |
| `CF_SAAS_API_TOKEN`          | Secret with scoped custom hostname permissions for the configured zone.                                                                                                         |
| `CF_CACHE_PURGE_API_TOKEN`   | Optional zone-scoped Cache Purge token on the private Worker; requires `CF_ZONE_ID`, `PUBLIC_BASE_URL` and `PLATFORM`. Batched cleanup never replaces access-generation checks. |
| `SAAS_CNAME_TARGET`          | Operator-owned fallback CNAME target for verified customer subdomains.                                                                                                          |
| `SLACK_ENCRYPTION_KEYS`      | Optional Secrets Store keyring binding for Slack; separate values per environment.                                                                                              |
| `WEBHOOK_ENCRYPTION_KEYS`    | Optional Secrets Store keyring binding for webhook ciphertext.                                                                                                                  |
| `AI_ENCRYPTION_KEYS`         | Optional Secrets Store keyring binding for AI credentials.                                                                                                                      |
| `AUDIT_BUCKET`               | Optional private R2 archive bucket; defaults to the existing private BUCKET under audit/.                                                                                       |
| `AUDIT_HOT_DAYS`             | Searchable audit retention; default 30, range 1–365 days; archive verification precedes pruning.                                                                                |
| `AUDIT_ARCHIVE_DAYS`         | Verified R2 audit archive retention; default 365, range 1–3650 days.                                                                                                            |
| `AUDIT_ARCHIVE_LOCK_DAYS`    | Minimum age of both archive objects before cleanup. The managed release supplies 365 to match the dedicated bucket lock.                                                        |
| `AUDIT_PIPELINE`             | Optional Basin audit stream binding. A send acknowledgement is not archive proof.                                                                                               |
| `HEATMAP_PIPELINE`           | Optional Basin aggregate-only analytics stream binding.                                                                                                                         |
| `HEATMAP_HMAC_KEY`           | Separate secret of at least 32 characters for page/week reader pseudonyms; never exported.                                                                                      |

## Page usage reporting

| Name                     | Default              | Notes                                                                                                                                                     |
| ------------------------ | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `COST_REPORTING_ENABLED` | `false`              | Enables request-scoped page usage events and the owner cost API. The coordinated platform release profile enables it after resource and secret preflight. |
| `OBSERVABILITY_DATASET`  | unset                | Existing Analytics Engine dataset identifier. Production uses `cloudflare_realtime_notes_production`; staging has a separate dataset.                     |
| `CF_ANALYTICS_API_TOKEN` | unset; Worker secret | Account-scoped **Account Analytics Read** token for the application Worker only. Never bind it to public delivery.                                        |

The owner API accepts bounded 24-hour, seven-day and 30-day windows. Reports include sampling-adjusted resource counts and gross variable equivalents using the dated rate card in `src/shared/platform-costs.ts`. They exclude fixed subscriptions, CPU, live storage byte-days and D1 row counts unavailable from `first`/`raw` results. Counts cannot reconstruct page attribution before collection began. See the [production enablement runbook](implementation/cloudflare-production-enablement.md).
