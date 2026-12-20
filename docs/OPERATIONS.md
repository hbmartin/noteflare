# Operations

Day-to-day tasks for a running installation. For first-time setup see [Deployment](DEPLOYMENT.md); for
diagnosing a specific error see [Troubleshooting](TROUBLESHOOTING.md).

Every D1 command below is shown with `--remote`. Drop it to run against local state. Timestamps are
stored as epoch milliseconds, so the queries divide by 1000 before formatting.

## Member lifecycle

All member management happens in the application UI as an owner. There is no CLI.

| Task        | How                                                                           |
| ----------- | ----------------------------------------------------------------------------- |
| Invite      | Owner creates an invite; it is one-use, SHA-256 hashed, and expires in 7 days |
| Accept      | Recipient opens the invite link and sets a password (8 characters minimum)    |
| Change role | Owner edits the member; roles are `owner`, `editor`, `viewer`                 |
| Remove      | Owner removes the member; their sessions stop authorizing on the next check   |

Role changes take effect on the next authorization, not instantly. WebSocket connections carry a grant
of at most five minutes, so a demoted editor may retain write access for up to that long.

There is no way to revoke faster than that grant from inside the application. Removing the member and
rotating `BETTER_AUTH_SECRET` stops every new connection and invalidates existing sessions, but an
established socket already holds its role in Durable Object memory, and only the alarm that fires at the
grant's expiry closes it. To cut access off immediately, block the user at the edge and then rotate.

Two D1 triggers protect the last owner, created by `migrations/0001_initial.sql`:

- `prevent_final_owner_demotion`
- `prevent_final_owner_removal`

Attempting either returns `final_owner`. Promote a second owner first. The triggers are deliberately
written so that deleting the whole workspace is still possible.

To confirm the current membership:

```sh
pnpm wrangler d1 execute DB --env production --remote --command \
  "SELECT u.email, m.role FROM workspace_members m JOIN user u ON u.id = m.user_id ORDER BY m.role, u.email;"
```

## Bootstrap token lifecycle

The token is only meaningful before the owner exists. After bootstrap, `/api/install/bootstrap` returns
`already_initialized` regardless of the token.

```sh
pnpm wrangler secret list --env production                     # confirm what is set
pnpm wrangler secret delete BOOTSTRAP_TOKEN --env production   # after the owner is created
```

If you need to re-run bootstrap against an empty installation, set a fresh strong token rather than
reusing the old one.

## Rotating BETTER_AUTH_SECRET

`BETTER_AUTH_SECRET` has two jobs. It signs Better Auth sessions, and it is the `x-notes-internal`
shared secret the Worker presents when calling a Durable Object directly for archive, version restore,
and purge. Both change at once.

Expected blast radius:

- Every session is invalidated. All users must sign in again.
- Internal Durable Object calls fail while the old and new values are both in flight. Archive
  operations that fail land in `archive_disconnect_targets` and are retried by the scheduled cron;
  permanent-delete cleanup lands in `deletion_targets` and is likewise retried. Neither loses data.
- Live WebSocket connections are closed at their next grant expiry, within five minutes.

Procedure:

```sh
pnpm wrangler secret put BETTER_AUTH_SECRET --env production   # paste at least 32 random bytes
```

Then confirm recovery:

```sh
pnpm wrangler d1 execute DB --env production --remote --command \
  "SELECT COUNT(*) pending FROM archive_disconnect_targets;"
```

Rotate during low traffic. Do not rotate while a version restore is in progress.

## Inspecting the work queues

Three D1 tables are the system's asynchronous work queues. Owners can inspect accepted permanent
deletions in Trash; the underlying queues are the first place to look when cleanup appears stuck. See [Configuration](CONFIGURATION.md#cron-drain-rates-and-backoff)
for the drain rates that tell "stuck" from "backed off".

### Deletion jobs

Permanent deletion returns `202` and commits a job. The job purges each document epoch's Durable Object,
then deletes exact attachment keys and complete `documents/{pageId}/` prefixes.
If table evidence cannot be captured, acceptance returns `503 / deletion_evidence_unavailable`;
retry shortly for temporary outages. Malformed or conflicting evidence and blocked projection instead
explain that the original evidence needs repair before acceptance. Ownership or snapshot changes return
`409 / deletion_pending`. Neither response accepts the deletion; raw service errors are never returned.

```sh
pnpm wrangler d1 execute DB --env production --remote --command \
  "SELECT id, root_page_id, attempts, datetime(next_attempt_at/1000,'unixepoch') AS next_attempt, last_error
     FROM deletion_jobs ORDER BY next_attempt_at;"
```

```sh
pnpm wrangler d1 execute DB --env production --remote --command \
  "SELECT job_id, kind, target, attempts, last_error
     FROM deletion_targets WHERE completed_at IS NULL ORDER BY job_id;"
```

`kind` is one of `document_do`, `table_do`, `table_row`, `r2_object`, or `r2_prefix`. `last_error` is truncated to 500
characters. A healthy installation has zero rows in both queries.

Table deletion captures linked row identities through a paged internal manifest; cells and formulas
are not exported. `deletion_evidence_lookup` indexes the retained JSON evidence and is removed with
its job. A dependent row deletion can recover an exact generation proof from the table's purge
tombstone after the whole-table job is gone. If that proof is unavailable, the accepted job keeps its
locks and parks with a diagnostic. Owners can inspect **Pending permanent deletions** in Trash and
choose **Check again**. The action rechecks the same job; it never creates a replacement deletion,
changes captured evidence, or overrides an active cleanup lease. Accepted pages remain unavailable
for restore. Pending jobs, including active cleanup leases, refresh every five seconds while Trash is
open. Waiting retries refresh at their next-attempt time, bounded to 5–60 seconds so completion by another
worker becomes visible. Paused jobs wait for an explicit refresh or recheck.

Network failures and interrupted response-body reads retry automatically, even after successful response
headers. Complete malformed proof responses, missing purge proof, generation conflicts, and conflicting
retained evidence pause immediately. A failed compare-and-swap or a stopped containing table alone is
coordination contention and retries automatically; it is not proof of changed ownership. Row cleanup
waits 1, 2, 4, 8, then 15 minutes between failures, capped at 15 minutes. Physical cleanup retains its
existing hourly backoff. Active claims clear `failure_code`; a recorded 15-minute retry is therefore
not an active cleanup lease, and an owner can still choose **Check again**.

A row deletion whose matching containing-table job is paused instead shows `deletion_dependency_blocked`.
It keeps its original identities and locks and stops calling the stopped table. When that original
generation's purge proof is published, the dependent resumes automatically without a second owner
recheck. Scheduled reconciliation also recognizes proof published by an older worker. Independent
proof, ownership, and generation failures remain paused. An unexpected phase under a current lease
shows `deletion_state_conflict`; operators must repair the original job state before rechecking.
Every checkpoint still verifies the original identities and cleanup lease.

During a rolling deployment, old workers may park jobs at `MAX_SAFE_INTEGER` without `blocked_at`, even
after migration 0094 ran. The list recognizes these as paused and requiring owner recheck without guessing
the original failure. Existing ownership blocks remain paused; they are never automatically unblocked
based on a guess that old code misclassified contention. Inspect the captured identities and evidence,
repair the original proof if necessary, then choose **Check again**. A recheck does not repair evidence,
accept a newer generation, or release locks. These fixes require no migration beyond existing 0094.

`GET /api/deletion-jobs` lists accepted jobs for the current workspace (owners only, 50 per page,
with an opaque `nextCursor`). `POST /api/deletion-jobs/:id/retry` requests a recheck and returns `202`.
The existing repeat-permanent-delete endpoint uses the same retry guard. Its responses include the
accepted `jobId`. If that selected job completes before the recheck, the response remains `202` with
`replayed: true` and `cleanupPending: false`; it acknowledges that original job and never initiates
deletion of a recreated page. The client refreshes Trash without optimistically removing replacement
pages. During mixed-version deployments, verified internal ownership failures retain `table_forbidden`;
state conflicts use its allowlisted `deletionReason: state_conflict` detail. Generation conflicts retain
`table_generation_conflict`, and ordinary contention retains `deletion_pending`.
Summaries expose a safe reason instead of the raw stored `last_error`:

| Reason code                    | Recovery                                                                                             |
| ------------------------------ | ---------------------------------------------------------------------------------------------------- |
| `deletion_dependency_blocked`  | Recheck the containing table deletion; its dependents resume when original purge proof is published. |
| `deletion_state_conflict`      | Inspect and repair the original cleanup phase/target state, then recheck.                            |
| `deletion_proof_unavailable`   | Restore or investigate the original purge tombstone, then recheck.                                   |
| `deletion_proof_invalid`       | Investigate the malformed successful proof response, then recheck.                                   |
| `deletion_generation_conflict` | Reconcile the original captured generation; a newer tombstone is never substituted.                  |
| `deletion_evidence_conflict`   | Investigate retained versus recaptured identities; evidence is not overwritten.                      |
| `deletion_ownership_conflict`  | Resolve the captured identity's ownership before rechecking.                                         |
| `deletion_recheck_required`    | Historical parking has no classified cause; recheck to obtain a current diagnosis.                   |

Malformed successful proofs and missing proofs pause immediately. Network failures, rate limits,
and ordinary service outages retain automatic retry backoff. A table that has not been seeded is
not evidence that its captured rows were deleted. These failures preserve accepted page locks.

Apply migration `0094_deletion_recovery.sql` before deploying the recovery code. It preserves the
existing migration history, backfills available root titles and historical parked-job markers,
and indexes evidence chunk counts without parsing retained JSON on every count.

Structured events `deletion.job.blocked`, `deletion.job.retry_requested`,
`deletion.job.retry_scheduled`, and `deletion.job.completed` carry the job ID, root page, and phase.
Failure events also carry a stable failure code and the table ID when available. Inspect those events
alongside the queue queries above; repeated owner rechecks do not repair absent or conflicting proof.

### Abandoned uploads

A chunked upload holds R2 parts from the moment it starts until it completes or is aborted. Each
accepted part pushes the row's deadline out, so only an upload nobody is still feeding becomes due.

```sh
pnpm wrangler d1 execute DB --env production --remote --command \
  "SELECT id, page_id, name, size, part_count, attempts,
          datetime(next_attempt_at/1000,'unixepoch') AS next_attempt, last_error
     FROM attachment_uploads ORDER BY next_attempt_at;"
```

Rows here are normal while people are uploading. A row whose `next_attempt_at` is more than a cron
interval in the past is one the reaper is failing to clear; `last_error` says why.

**Configure an R2 lifecycle rule to abort incomplete multipart uploads after 7 days.** The reaper
covers every session it has a row for, but a row lost to a D1 restore would otherwise leave its parts
held indefinitely with nothing left to find them by. The lifecycle rule is the backstop for that case
and is set in the Cloudflare dashboard under R2 → your bucket → Settings.

Do not delete a job manually unless every one of its targets has been independently verified as gone.
Removing the job is the only record that the work is outstanding.

### Archive disconnects

Archiving commits page metadata and an `archive_disconnect_targets` row before contacting each document
room. The page disappears from clients immediately; the row exists to guarantee the room is eventually
closed.

```sh
pnpm wrangler d1 execute DB --env production --remote --command \
  "SELECT page_id, room, attempts, datetime(next_attempt_at/1000,'unixepoch') AS next_attempt, last_error
     FROM archive_disconnect_targets ORDER BY next_attempt_at;"
```

Restoring the page cancels its pending target. Otherwise allow the scheduled retry to finish.

### Forcing the scheduled handler

There is no supported way to invoke the deployed cron on demand. Options:

- Wait for the next cron tick (at most 15 minutes).
- Trigger the work indirectly: archiving or permanently deleting anything runs an immediate attempt in
  the same request via `waitUntil`.
- Locally, `pnpm wrangler dev --test-scheduled` exposes a `/__scheduled` endpoint.

Confirm a tick ran with `SELECT * FROM observability_task_runs ORDER BY task_name`; every subtask records its
real last start (`0` means not yet started), success/failure heartbeat, duration, and bounded error. The separate
execution token prevents older overlapping results from replacing newer error or duration state. The invocation
rejects only after all subtasks finish.

## Leases

Three unrelated mechanisms are called leases. Only the first is user-facing.

| Lease                    | Duration | Purpose                                                     |
| ------------------------ | -------- | ----------------------------------------------------------- |
| Table editing lease      | 60 s     | Makes a structured table single-writer; tables have no CRDT |
| Deletion-job claim       | 15 min   | Stops two cron runs processing the same job                 |
| Archive-disconnect claim | 60 s     | Same, for archive targets                                   |

### Table editing leases

Held in `table_leases`, one row per page, storing a SHA-256 hash of an opaque token — never the token
itself. Clients renew every 20 seconds.

```sh
pnpm wrangler d1 execute DB --env production --remote --command \
  "SELECT page_id, holder_user_id, datetime(expires_at/1000,'unixepoch') AS expires,
          expires_at > unixepoch()*1000 AS active FROM table_leases;"
```

**Expiry is passive.** There is no sweeper, no alarm, and no cron for this table. An expired row simply
stops satisfying the `expires_at > ?` guard and is taken over by the next acquire. Rows left by dead
browsers persist in D1 until overwritten or the page is deleted; they are harmless.

A crashed browser locks a table for at most 60 seconds. An owner can clear it immediately with the
force-unlock action in the UI, which deletes the lease row unconditionally. Use it when a user reports
a table stuck as read-only and the holder is known to be gone.

Two tabs of the same session can both acquire, because the acquire condition also matches on
`holder_session_id`. Each acquire rotates the token, so the older tab's next mutation fails with
`table_lease_lost`. This is expected behavior, not a fault.

## Table projection repair

For a migrated table, an owner can start repair with `POST /api/tables/:pageId/repair`.
A background repair returns HTTP 202 with `{ repair, verification: null }`, a `Location`
header pointing to `/api/tables/:pageId/authority/verification`, and `Retry-After: 1`.
Poll that GET endpoint rather than repeating POST: polling does not restart work or reset
the verification retry budget. Pending and blocked responses expose generation, revision,
phase, and a bounded blocked reason without scanning the whole table. Completed repair
returns verification; a POST that completes existing work retains HTTP 200 `{ verification }`.

Repair keeps table writes fenced until content parity succeeds. The first verification mismatch
returns pending and schedules one rebuild; polling does not consume another attempt. A second verification
mismatch parks repair. Resolve the reported ownership or content issue before explicitly
retrying POST. Accepted permanent deletion has its own stop intent and does not start repair.
My Tasks shows affected tasks read-only while D1 reports `repairing`. A fresh read after repair supplies
the revision needed for editing.

After an upgrade, a repair left by an earlier release reports `blocked` until an owner retries POST.
The Durable Object rejects writes with `table_projection_repairing` even when D1 reports `do`.
An owner retry resumes the repair and preserves recorded deletion progress. For older checkpoints that omitted
this progress, the retry can catch up missed property, option, and view deletes while the original fence is
still in place. An ambiguous delete can invalidate a publication again.

A repair starts from the Durable Object's projected revision. If D1 is behind it, for example after a D1
restore, the first turn raises both D1 revisions to it and the rebuild restores the table from the Durable Object.
Effects of changes D1 lost before the repair started, such as closing a form on a deleted property, are not
replayed. After the first turn, a D1 revision behind the Durable Object's projected revision blocks every repair
phase, even while D1 reports `repairing`. A checkpoint from an earlier release that started while D1 was behind is
blocked the same way.

If the D1 fence lifted during drain or bookkeeping, repair can fence the table again when both D1 revisions
match the Durable Object's last projected revision and the remaining journal and bookkeeping have no recorded
replay progress. Bookkeeping also needs a known replay format. After bookkeeping, repair fences the table again
only when both D1 revisions equal the checkpoint revision. They can reach that revision before publish.
If either counter falls below the checkpoint after the fence lifts, repair stays blocked. If repair reports that
replay progress could not be confirmed, recover a consistent D1 and Durable Object state or deploy a compatible
forward fix before retrying. The Durable Object keeps rejecting writes while the checkpoint is blocked.

Use a manual state reset only to undo a verified state-only change. Confirm that the generation and both D1
revisions stayed the same and that D1 retained the repair's writes. Set `table_authority.state` back to `repairing`
with a conditional update matching the page ID, generation, current `do` state, and both observed revisions.
Retry only if the update changes one row.

Publish checks that both D1 revisions still match the values read before content verification. A restore to a
snapshot with the same revisions can still lose repair effects. Finish pending repairs before restoring D1 when
possible. If a restore must overlap a repair, verify the table projection, forms, and publications afterward.

Catch-up skips reused-row deletes. Builds from `e75ae9e` through `f848f4d` skipped them during bookkeeping.
The fix in `731018d` restored that replay. An unfinished repair from an affected build can have missed the
publication invalidation triggered by a row delete. If a row was deleted and recreated with the same ID during
that repair, check publications that include the table for stale content after the repair completes.

A checkpoint that this release doesn't recognize, for example after a rollback from a later release, reports
`blocked` with a reason that says this release can't resume it. Retrying POST returns
`409 table_repair_format_unsupported` and changes nothing, and writes stay fenced. To clear it, deploy a release
that supports the checkpoint, normally the one that wrote it. Let the repair finish until the verification
endpoint reports `repair.state = 'complete'` with `verification.projectionMatches = true`, then deploy this
release again.

When a publish checkpoint remains after D1 returns to `do` at the checkpoint revision, repair checks the current
projection before acknowledging it. If the projection is stale, repair acquires a fence and verifies the rebuilt
content before publishing. A lower D1 revision blocks the repair as described above. If D1 is ahead of the Durable
Object, repair returns `409 table_revision_conflict` and keeps the checkpoint and journal. Resolve the revision
mismatch before retrying. If the fence lifted while a legacy
repair still had ambiguous deletion work, recover from a consistent backup or deploy a compatible forward fix.

## Document size and the sticky read-only flag

Documents warn at 16 MiB and are forced read-only by the server at 24 MiB.

```sh
pnpm wrangler d1 execute DB --env production --remote --command \
  "SELECT id, title, oversized, length(plain_text) AS text_len FROM pages WHERE oversized = 1;"
```

The read-only flag lives in the Durable Object, not D1, and it is **sticky**: it is written as
`read_only = CASE WHEN ? THEN 1 ELSE read_only END`, so deleting content never clears it. Recovery is
to restore an earlier version through the owner-only History panel, which seeds a fresh epoch whose
read-only flag starts clear.

Prevention is better: the 16 MiB warning is broadcast to editors, and large pages should be split
before they reach it. Pages accumulate size from embedded images and long edit histories.

## Capacity review

| Resource      | Limit                              | Check                            |
| ------------- | ---------------------------------- | -------------------------------- |
| D1 database   | 10 GB                              | Cloudflare dashboard, D1 metrics |
| Document size | 16 MiB warn / 24 MiB read-only     | Query above                      |
| Table rows    | 20000 per table, enforced on write | Rejected with `table_row_limit`  |
| Attachments   | 10 MiB single-shot, 10 GiB chunked | Rejected with `upload_too_large` |
| Connections   | 30 per document epoch              | Excess closed with `4429`        |
| Versions      | 30 days, 200 per page              | Checked during compaction        |

Table reads are paged, so a table that grows past the write limit through an out-of-band
write still reads back correctly. Inserting table rows directly in D1 is still unwise: it
bypasses the lease and revision guards, so a concurrent editor's write can be lost.

## Importing a Notion export

`pnpm import:notion` converts an unpacked Notion **HTML** export and drives the ordinary API. Conversion
runs on the operator's machine: document content has exactly one ingress, the Yjs WebSocket, and parsing a
large export is unbounded CPU work that does not fit a Worker.

```sh
unzip "Export-....zip" -d notion-export          # large exports also contain nested Part-N.zip files
pnpm import:notion inspect notion-export         # what is in the export, and what each construct becomes
pnpm import:notion plan    notion-export         # converts everything in memory; reports every degradation
NOTES_IMPORT_PASSWORD=... pnpm import:notion run notion-export \
  --base-url https://notes.example.com --email owner@example.com
pnpm import:notion verify notion-export --base-url https://notes.example.com --email owner@example.com
```

Run `inspect` and `plan` first. Neither touches the network, and `plan` is where a construct this
installation cannot represent shows up — while it is still free to do something about it.
Notion exports contain private workspace data and must remain local and untracked; the standard
`notion-export*` working directories are ignored by Git for this reason.

| Setting                                | Meaning                                                                                                                                          |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `NOTES_IMPORT_PASSWORD`                | Required for `run` and `verify`. Never accepted as a flag.                                                                                       |
| `--email`                              | An owner or editor. A viewer is rejected before anything is created.                                                                             |
| `--manifest <path>`                    | Progress record. Re-running with the same manifest resumes; default `./notion-import.manifest.json`.                                             |
| `--parent <pageId>`                    | Import beneath an existing page instead of at the top level.                                                                                     |
| `--limit <n>`                          | Import the first n pages plus their ancestors, for a tree-safe smoke test.                                                                       |
| `--rps <n>`                            | Request rate, default 20. The `/v1` API can return `429`; keep this client-side backpressure below the configured source and integration limits. |
| `--linger-ms <n>`                      | How long each document stays open after a write so the compaction alarm is armed; default 1200.                                                  |
| `--keep-ambiguous-table <source-path>` | Resolve one previously recorded `table_recovery_ambiguous` table by accepting the live one as the destination's. Repeat for each exact path.     |
| `--adopt-legacy-fingerprint`           | Resume a manifest written with the older raw-byte export fingerprint. See below.                                                                 |
| `--verbose`                            | Print one progress line per page instead of a throttled summary.                                                                                 |
| `NOTES_IMPORT_BASE_URL`                | Default for `--base-url`; otherwise `http://127.0.0.1:4173`.                                                                                     |
| `NOTES_IMPORT_EMAIL`                   | Default for `--email`.                                                                                                                           |
| `NOTES_IMPORT_RPS`                     | Default for `--rps`; otherwise 20.                                                                                                               |

**Re-running is safe with the manifest.** Pages and attachments already recorded in it are skipped, and
content is re-pushed only if it differs — block ids are derived from the source, so an unchanged page
produces no Yjs update at all. Without the manifest, pages and attachments are created again. A manifest
is refused if its export, workspace, target URL, or root parent differs, since the Notion-to-page mapping
would no longer hold.

**Two states need an operator decision.** Both are refused by default because guessing either way can
lose data, and both are reported with the flag that settles them. Neither clears on its own: a rerun
re-derives the same state, so an unattended rerun makes no progress.

`table_recovery_ambiguous` means a table's live content matches a batch this import committed but never
recorded, and no durable receipt survives to prove the importer wrote it rather than someone editing the
destination. (Migration `0005_import_reliability.sql` clears legacy replay receipts, so a manifest that
trails its table by one batch across that migration lands here.) The importer skips the table, and `verify`
fails it. Compare the live table against the source CSV; if the destination's copy is the one to keep,
re-run with `--keep-ambiguous-table "<source-path>"` to accept that exact table whole and stop
writing to it. Repeat the option to settle multiple tables. The path must identify a selected
database already recorded as ambiguous; newly discovered or unlisted ambiguities still fail the run.
The manifest records `settledByOperator: true` on that table so later audits can distinguish the
override from an ordinary destination edit. There is no flag to adopt the prefix instead — the receipt
that held the generated column ids is what went missing.

`belongs to a different copy of this export` on a manifest you believe is correct means it records the
older raw-byte fingerprint. Re-run with `--adopt-legacy-fingerprint` to check it against that aggregate
once and migrate it to the current one. **Do not move the manifest aside to start over**: a new manifest
mints a new import id, every page id is derived from it, and the run recreates the whole tree beside the
copy it already imported. This explicit flag updates the local manifest even when used with `verify`.
Because the legacy framing can collide, the manifest retains that prior fingerprint as a recovery key:
if the wrong colliding export was chosen, point back at the correct export and repeat the flag. Keep a
manifest backup before any operator recovery regardless.

**What an export cannot carry.** Notion never includes comments, version history, permissions, or custom
emoji in an export, and omits pages the exporting user cannot see. Those cannot be migrated by any importer.
Column layouts flatten, callouts become quotes, and equations are kept as LaTeX source; each is counted in
the final report with the first page it appeared in.

**Order matters and is enforced.** Every page is created before any content is written, because a mention
whose target does not yet exist produces no backlink and is not repaired until the source page is next
edited. Search, backlinks, and previews follow the 30-second compaction alarm rather than the import's
writes, so `verify` immediately after a run will legitimately report pages with no searchable text yet.

## Load testing safely

Two hazards, both easy to trigger by accident.

`scripts/realtime-load.mjs` checks `/api/install` and **bootstraps the installation if it reports
uninitialized**. Pointing `NOTES_LOAD_BASE_URL` at an uninitialized production URL creates an owner
account with the credentials you supplied. Only run it against an installation that is already
bootstrapped, or against a disposable target.

The Playwright suite hardcodes `owner@example.test`, `password123`, and `e2e-bootstrap-token`. Although
`NOTES_E2E_BASE_URL` makes it technically possible to aim the suite at any origin, **never point it at
production.** It signs in, creates, and deletes content.

To run the realtime load check against a deployed environment:

```sh
NOTES_LOAD_BASE_URL=https://notes.example.com \
NOTES_LOAD_EMAIL=loadtest@example.com \
NOTES_LOAD_PASSWORD=... \
pnpm load:realtime
```

`NOTES_LOAD_CONNECTIONS` (default 30, valid 1–100) and `NOTES_LOAD_HOLD_MS` (default 5000) tune the run.

## Known gaps

- **No staging environment.** `wrangler.jsonc` defines `production` and the local-only
  `notes-checks-e2e` harness. `nightly.yml` refers to a `STAGING_BASE_URL` repository variable, but
  nothing in this repository deploys such an environment.
- **`nightly.yml` holds live account credentials.** `STAGING_LOAD_EMAIL` and `STAGING_LOAD_PASSWORD`
  are real sign-in credentials for whatever `STAGING_BASE_URL` points at. Scope that account to the
  minimum role and never point it at production.
- **Edge rate limiting is still required.** The Worker limits `/v1` callers and authentication attempts,
  including strict source-IP and normalized-account password budgets, but bootstrap and the unauthenticated
  work before invite authentication still need Cloudflare WAF rules; see [Deployment](DEPLOYMENT.md#4-configure-rate-limiting).
- **There is no in-app telemetry dashboard.** Use Local Explorer locally, Cloudflare dashboards for diagnosis,
  and `pnpm observability:report` / `pnpm observability:check` for the production summary and alert thresholds.
- **Durable Object placement is permanent.** A workspace's location hint is fixed at bootstrap and
  Durable Objects do not relocate after creation.

## AI writing setup

Apply the writing migration through [Upgrading](UPGRADING.md#migrations-0080-to-0082), then set `OPENAI_API_KEY` as a production Worker secret. In Settings → AI writing, enable writing and workspace API funding, configure Fast/Best model IDs available to the credential, conservative context character limits, and the daily quota. Empty model IDs disable a mode. Model discovery verifies access without charging writing quota. Test with synthetic content and an explicitly requested generation.

The default allowance is 20 started API requests per member per UTC day. Follow-ups and regeneration are new requests. Cancellation after dispatch, uncertain transport, stream failures, and provider 5xx responses retain the reservation. Confirmed pre-generation 400/401/403/404/422/429 rejection releases it. There is no automatic fallback between funding sources.

Hosted ChatGPT plan funding requires an approved hosted client contract, the [connection variables and secrets](CONFIGURATION.md#ai-writing-credentials), and an independent encryption key. Keep the gate off until actual hosted consent, refresh, disconnect, model access, streaming, and allowance acceptance pass. Connection approval and successful local mocks are different gates. See the [writing specification](specs/ai-writing.md#hosted-sign-in-with-chatgpt-rollout-gate).

Keep prompts, source content, results, and tokens out of diagnostic logs. Use [AI troubleshooting](TROUBLESHOOTING.md#ai-writing), [monitoring](OBSERVABILITY.md#ai-writing), and [backup guidance](BACKUP_AND_RECOVERY.md#ai-writing-history-and-connection-keys) for operations.

## ChatGPT plugin setup

The wiki connector uses NoteFlare OAuth and `/mcp`; it is independent of ChatGPT plan funding. Enable MCP as an owner and choose a dedicated synthetic pilot space. Confirm discovery metadata and the unauthenticated Bearer challenge, register the actual remote app in the ChatGPT administrator environment, then use its actual `plugin_asdk_app_…` ID with `pnpm plugin:link`. The command creates the environment-specific dependency metadata and install archive; do not fabricate an app ID.

Apply pending migrations through [Upgrading](UPGRADING.md) and build the Worker and embedded UI before installation. Complete installed-client consent, refresh/revocation, search/read/create/update/comment, private-space filtering, read-only access, stale revisions, duplicate retries, and save recovery before private publication. The source package and local browser tests do not certify installed ChatGPT acceptance. See [the plugin guide](CHATGPT_PLUGIN.md), [integrator setup](INTEGRATIONS.md), and [plugin contracts](specs/chatgpt-plugin.md).

Before enabling the sidebar pilot, use a sidebar-only grant on ChatGPT Desktop and Work. Check tool discovery, browse a synthetic document, prepare a create and a replacement, and approve both in the signed-in NoteFlare tab. Confirm that each operation takes effect once and that reconnect preserves the sidebar scope. With `AUTH_MODE=access_required`, the review URL under `/oauth/sidebar-saves/` requires a valid Cloudflare Access assertion like `/oauth/authorize`. Approve one save in a real browser: the page must accept the same-origin form POST. If the approval release is rolled back, disable workspace MCP before restoring a Worker that allowed direct sidebar mutations.

For the conversation pilot, apply migration `0129` and configure the installed connector to request `pages:read pages:propose`. Confirm that a read-only grant has no proposal tools and a fresh consent exposes both proposal tools and the status tool to the model even without MCP Apps. Use one known page and similar titles across spaces. Check title and concept search, space and date filters, and a contributor query for a page another member edited later. Remove access to a private fixture and verify that the next search or continuation hides it.

In the installed conversation, ask for a separate note beside the known page. Confirm the review identifies the right destination, the browser can approve it, and the agent can resume and return the saved URL. Repeat with an append on a document with rich blocks and a comment. Change the target during a second review and confirm stale rejection. Check decline, expiry, and revocation, and verify that repeating the same proposal or checking status after an interrupted response produces one saved result. Record completion, wrong-page selections, calls per task, and unintended or duplicate writes before broader rollout.

To enable citation deep links, set `CHATGPT_PLUGIN_ID` to the installed plugin ID from its ChatGPT plugin URL. For a plugin installed from a custom marketplace, set `CHATGPT_PLUGIN_MARKETPLACE` to the marketplace name for native links. Test the configured ID and marketplace on the installed client. Without this configuration, citation results carry the regular NoteFlare page URL.

For extensions acceptance, also verify composer title search on Desktop and Work web, sidebar deep links from citations on supported clients, and opening a `.noteflare-diagram` file in ChatGPT Desktop. Use synthetic pages and verify that a private source becomes unavailable to the pilot account after access is removed.

## System model

Three durable planes hold state. Knowing which one is authoritative for a given fact determines every
recovery decision.

| Plane                 | Authoritative for                                                                                                                                                                                                    | Recovery source                                        |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| D1                    | Accounts, sessions, membership, page metadata, FTS5 search, backlink/mention projections, attachment and version metadata, structured tables, private AI history, encrypted connections, quota receipts, work queues | `pnpm db:export` (search index rebuilt on import)      |
| R2                    | Current document snapshots, immutable version snapshots, attachment bodies                                                                                                                                           | Bucket copy or replication                             |
| Durable Object SQLite | The Yjs update log after the last snapshot, plus room metadata                                                                                                                                                       | Not exportable in bulk; the DO itself is the only copy |

A document's current state is the R2 snapshot plus an ordered replay of the Durable Object update log.
Neither half is sufficient alone. Projections in D1 (search, backlinks, mentions, previews) follow
compaction, not keystrokes, so they lag edits by up to the 30-second compaction interval.

`WorkspaceEvents` Durable Objects hold no authoritative state. They only fan out page-tree and
projection-invalidation events; losing one costs freshness, not data.

Each object tracks a durable position for workspace-visible events and one for
each recipient of private events. A connection starts with both positions that
apply to its user. A browser that reconnects, for example on the five-minute grant renewal, reloads only when the
applicable position moved while it was away, the disconnect lasted more than 15 seconds, or 15 minutes have passed since
its last full reload. A failed delivery inside the object also advances the position, so connected browsers
catch up as soon as they see the gap.

## The cron is load-bearing

`triggers.crons` in `wrangler.jsonc` is set to `*/15 * * * *`. The scheduled handler retries document-room
disconnects left behind by archive, and Durable Object and R2 targets left behind by permanent deletion.
Permanent deletion first accepts a durable job, then removes canonical table rows and their projections, then page metadata and physical storage. Accepted jobs survive failures; restores return `deletion_pending` until row deletion completes. Repeated permanent-delete requests resume the same job. Staging jobs that were never accepted expire after 24 hours.
Disabling it does not degrade gracefully: archived pages keep live editors connected, and permanently
deleted pages leak Durable Objects and R2 objects indefinitely.

Each tick drains at most 10 deletion jobs and 50 archive-disconnect targets, four times an hour. See
[Configuration](CONFIGURATION.md#cron-drain-rates-and-backoff) for what that means for backlogs.

The same scheduled handler expires inactive AI conversations and generation receipts, recovers abandoned generations, and starts retained document-checkpoint/R2 cleanup. Disabling it can retain private history past its cleanup deadline and leave failed work unrecovered. Cleanup does not make an expired conversation readable.
