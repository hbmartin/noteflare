# Backup and recovery

The system has three durable data planes:

- D1: accounts, sessions, workspace/page metadata, search/reference/mention projections, mention read
  cursors, deletion jobs, attachments, versions, and tables.
- R2: current document and diagram snapshots, diagram projections and thumbnails, immutable history snapshots, and attachments.
- Durable Object SQLite: the current post-snapshot Yjs update log and room manifest; workspace event
  rooms contain no authoritative page state.

Normal collaborative-page recovery loads the current R2 snapshot and replays ordered Durable Object SQLite
chunks. Incoming updates are merged and flushed after a 1–5 second debounce. Compaction clears the
dirty flag it owns before external writes, deletes only log sequences captured by that compaction, and
re-dirties the room after any failed R2/D1 write.

## Recovery point objective per plane

| Plane                       | Worst-case loss                                           | Mitigation                                                                       |
| --------------------------- | --------------------------------------------------------- | -------------------------------------------------------------------------------- |
| D1                          | Everything since the last export                          | Export on a schedule matching your objective                                     |
| R2 current snapshots        | Up to the 30-second compaction interval                   | The Durable Object log holds the tail                                            |
| R2 attachments and versions | Written synchronously; no lag                             | —                                                                                |
| Durable Object SQLite       | Up to the 5-second save debounce, on a process crash only | Documents also retain local Yjs state in IndexedDB; diagrams deliberately do not |

Cloudflare does not expose a bulk user-managed export of each Durable Object's SQLite database. The
Durable Object remains the primary recovery source for its own flushed tail, and an R2 copy can lag
active editing by up to one compaction interval.

## Backup

Schedule D1 exports and R2 replication or copies according to the installation's recovery objective.
At minimum, before an upgrade:

```sh
pnpm db:export --remote --output backup.sql
```

Use `pnpm db:export` to capture D1 rows and schema in one SQL file. The script exports
ordinary tables and the migration ledger, and includes the SQL to rebuild FTS data
and restore indexes, views, and triggers after loading rows.

Use Cloudflare R2 tooling or an S3-compatible client to copy `assets/`, `documents/`, and `diagrams/`. Preserve
object metadata.

### Maintenance-window backup

For a consistent copy rather than a best-effort one:

1. Stop writes by removing access at the edge. Demoting members does not work: `prevent_final_owner_demotion`
   refuses to demote the last owner, and an established WebSocket keeps the role it was granted at
   connection time regardless of any later change.
2. Wait for connections to lose write access — up to the 5-minute connection grant — then one compaction
   interval of 30 seconds plus the 5-second save debounce. The alarm closes each connection when its
   grant expires; confirm no connections remain before continuing.
3. Confirm document and diagram versions and current snapshot objects were updated, by checking `updated_at` on the
   affected pages and the modification time of the corresponding `documents/{pageId}/epochs/{epoch}/current.bin`
   or `diagrams/{pageId}/epochs/{epoch}/current.bin` objects.
4. Export D1 with `pnpm db:export`.
5. Copy R2 `assets/`, `documents/`, and `diagrams/`.
6. Restore write access.

Skipping step 2 produces a copy that is inconsistent across planes: D1 metadata from one moment and
Durable Object state from another.

A process crash inside the five-second debounce can lose the server's in-memory copy. Connected document browsers
retain local Yjs state in IndexedDB and resynchronize it; diagrams intentionally have no browser persistence.

## Recovery cases

### Restore metadata and objects

When the point you need is inside D1 Time Travel's retention window, restore with Time Travel instead. It restores
the database in place and skips the database steps below. First block application traffic that can write to D1,
then [stop scheduled work](#stop-scheduled-work). For a Queue-enabled installation, restore through
[Pause and reset platform Queue recovery](#pause-and-reset-platform-queue-recovery), which does both. Either way,
before restoring, [record the page revision high-water mark](#advance-revisions-after-a-d1-restore). After
restoring, [advance revisions](#advance-revisions-after-a-d1-restore), then
[restart scheduled work](#restart-scheduled-work) before reopening traffic.

To restore from a backup file:

1. Rehearse the import in an empty scratch database, using the application revision that matches the backup's
   migration history for schema preparation. Applying migrations before importing would collide with the schema
   included in the backup. Compare its workspace, page and member counts with the source export.

   ```sh
   pnpm wrangler d1 create notes-restore-rehearsal
   pnpm wrangler d1 execute notes-restore-rehearsal --remote --file backup.sql
   ```

2. Restore R2 keys without changing them.
3. Block application traffic that can write to D1, then [stop scheduled work](#stop-scheduled-work). For a
   Queue-enabled installation, follow [Pause and reset platform Queue recovery](#pause-and-reset-platform-queue-recovery)
   instead, which does both and switches the database in its step 4. Keep the Worker revision that supports the
   Queue recovery reset deployed through release acknowledgement.
4. Without the Queue procedure, [switch production to the restored database](#switch-production-to-a-restored-database),
   [advance revisions](#advance-revisions-after-a-d1-restore), then
   [restart scheduled work](#restart-scheduled-work) before reopening traffic. The Queue procedure does all three in
   its own steps 4 and 5. A second run of the revision step reconnects every live connection again.
5. Before enabling edits, verify full-text search and fuzzy title search for an
   existing page and after creating or renaming a page. Check attachment
   authorization and current and historical snapshot reads. If you need Worker
   rollback, verify the restored `page_search` compatibility view accepts the
   previous Worker's writes.

Earlier table-only backups require the schema from the matching application
revision. Create a scratch database at that revision using its migrations. After
loading the backup into a separate empty database, restore the missing FTS tables,
explicit indexes, views, and triggers from the scratch schema. Rebuild the FTS
tables using the projections in `scripts/d1-export.mjs` before enabling edits.
The dump already records its applied migrations, so normal migration application
cannot supply the missing objects.

### Switch production to a restored database

The coordinated production release (the deploy workflow) binds `DB` only to the D1 database named
`cloudflare-realtime-notes`, and only when its ID matches the production `DB` binding in the reviewed
`wrangler.jsonc`. Every release deploys that binding, and the checked-in cron triggers, replacing what was deployed
any other way. A restored copy therefore takes that name, and its ID reaches production as a reviewed change to
`wrangler.jsonc`. Keep traffic blocked throughout.

1. [Stop scheduled work](#stop-scheduled-work), so nothing writes to either database and no merge to `main` deploys
   cron or a binding before the restore is done. Inside the Queue procedure, its steps 1 and 3 already have.

2. Confirm which database is live. Use a private curl config with `header = "Authorization: Bearer <token>"` for an
   API token that can read Workers scripts.

   ```sh
   pnpm wrangler d1 info cloudflare-realtime-notes
   curl --config /absolute/path/cloudflare-api-curl.conf --silent \
     "https://api.cloudflare.com/client/v4/accounts/<account id>/workers/scripts/cloudflare-realtime-notes/settings" \
     | jq '.result.bindings[] | select(.name == "DB")'
   ```

   Continue only if three IDs match: the ID `d1 info` reports, the database ID of the live `DB` binding, and the
   production `DB` binding in `wrangler.jsonc`. They identify the database the next steps export and delete.

3. [Record the page revision high-water mark](#advance-revisions-after-a-d1-restore).
4. Export the live database, and prove the export restores before deleting anything. Once you delete the database,
   this file is the only way back, and the database's Time Travel history goes with it. Use `pnpm db:export`:
   `wrangler d1 export` on its own fails on this schema.

   ```sh
   pnpm db:export --remote --output pre-restore.sql
   pnpm wrangler d1 create notes-pre-restore-check
   pnpm wrangler d1 execute notes-pre-restore-check --remote --file pre-restore.sql
   ```

   Compare the scratch database's workspace, page and member counts with the live database's.

5. Delete the database and create its replacement under the same name:

   ```sh
   pnpm wrangler d1 delete cloudflare-realtime-notes
   pnpm wrangler d1 create cloudflare-realtime-notes
   ```

6. Put the new database ID in the production `DB` binding of `wrangler.jsonc`. Wrangler uses the ID in that file
   for `DB`, so make this change before any other command. Then import the backup and apply pending migrations
   using the normal upgrade procedure.

   ```sh
   pnpm wrangler d1 execute DB --env production --remote --file backup.sql
   ```

7. Point the Worker at the replacement with a temporary deployment of the Worker revision already live, keeping
   `triggers.crons` set to `[]`, and confirm the live binding with the commands in step 2. Open a pull request with
   the `wrangler.jsonc` change, but don't merge it yet.
8. Once revisions are advanced, [restart scheduled work](#restart-scheduled-work), which merges that pull request
   and releases it.

### Stop scheduled work

The Worker's cron trigger runs deletion jobs, upload cleanup, outbox delivery, digests and reminders. They write to
D1 even while application traffic is blocked, so stop them on every restore path before restoring D1 or binding a
replacement, and keep them stopped until revisions are advanced.

1. Stop automatic releases. A release starts when CI passes on `main`, and it deploys the checked-in cron triggers.

   ```sh
   gh workflow disable deploy.yml
   ```

2. Save the live cron expressions. Use a private curl config with `header = "Authorization: Bearer <token>"` for an
   API token that can read Workers scripts.

   ```sh
   curl --config /absolute/path/cloudflare-api-curl.conf --silent \
     "https://api.cloudflare.com/client/v4/accounts/<account id>/workers/scripts/cloudflare-realtime-notes/schedules" \
     | jq '.result.schedules'
   ```

3. Deploy the Worker revision already live with a temporary configuration that sets `triggers.crons` to `[]`
   ([removing a cron trigger](https://developers.cloudflare.com/workers/configuration/cron-triggers/#remove-a-cron-trigger)).
   Repeat the read in step 2 until it returns an empty list.
4. Allow 15 minutes for propagation, then wait for scheduled invocations already running to finish.

Every deployment until the restart keeps `triggers.crons` set to `[]`, including one that binds a replacement
database.

### Restart scheduled work

Restart only once the restore is complete: after you [advance revisions](#advance-revisions-after-a-d1-restore),
and inside the Queue procedure, after its step 5 reads `pause_ack=0`. Keep application traffic blocked, and Queue
delivery paused, until step 3 passes.

1. After a switch to a restored database, merge the pull request with the `wrangler.jsonc` change.
2. Start releases again and release `main`. The release deploys the checked-in binding and cron triggers.
   `gh workflow run` only queues the release, so find its run and wait for it to finish. If the `production`
   environment asks for approval, approve the run.

   ```sh
   gh workflow enable deploy.yml
   gh workflow run deploy.yml --ref main
   gh run list --workflow deploy.yml --event workflow_dispatch --limit 1 --json databaseId,status,createdAt
   gh run watch <run id> --exit-status
   ```

3. Confirm that the release took effect. The schedules read in step 2 of [Stop scheduled work](#stop-scheduled-work)
   must return the cron triggers in `wrangler.jsonc` (`*/15 * * * *` unless you changed them), which should match
   the expressions you saved. The live `DB` binding must match `d1 info` and `wrangler.jsonc`, checked with the
   commands in step 2 of [Switch production to a restored database](#switch-production-to-a-restored-database).

If the release fails, keep traffic blocked and Queue delivery paused, fix the release, and run it again. Don't
restore cron by hand: the next release replaces it.

### Restore one document to a prior version

Use the owner-only History panel. Restore retires and closes the old epoch, saves a final pre-restore
version when a current snapshot exists, seeds a fresh epoch from the selected snapshot, and atomically
advances page metadata. Old browser IndexedDB data is never merged into the new epoch.

This is also the remedy for a document that has latched into server-enforced read-only at 24 MiB: the
new epoch starts with a clear flag. See [Operations](OPERATIONS.md#document-size-and-the-sticky-read-only-flag).

### R2 current snapshot missing

Do not delete or recreate the Durable Object. Its SQLite update log may still contain the authoritative
tail or complete state. Restore the missing R2 key from backup if available, then reconnect and allow
compaction. Escalate before manipulating Durable Object storage.

### Attachment object missing

Restore the exact `r2_key` from backup. D1 authorization metadata is intentionally separate. If it
cannot be recovered, delete the attachment record through the application so users no longer receive a
broken link.

### Permanent deletion cleanup is incomplete

Permanent deletion removes page metadata and commits a D1 cleanup job before returning `202`. Each
document epoch Durable Object has its alarm canceled and is purged with `storage.deleteAll()` before the
job deletes exact attachment keys and complete `documents/{pageId}/` or `diagrams/{pageId}/` prefixes,
including every `diagrams/{pageId}/epochs/{epoch}/` projection and thumbnail, according to each
collaborative page's kind.

Inspect `deletion_jobs` and unfinished `deletion_targets`; the cron retries them idempotently
with backoff capped at 16 hours. Because only 10 jobs drain per tick and the first retry is a full hour
out, a job that looks stuck may simply be waiting — check `next_attempt_at` before intervening.

Do not remove a job manually unless every target has been independently verified. Pages deleted before
this queue existed cannot be enumerated if no D1, R2, or operator identifier remains; use operator
records to seed targeted cleanup.

### Archived editors remain connected

Archiving commits page metadata and an `archive_disconnect_targets` row before contacting each document
room. The page disappears from clients immediately; the cron retries any room that could not be
closed. Inspect `archive_disconnect_targets.last_error` and allow the retry to finish, or restore the
page to cancel its pending target.

## Recovery validation

- Compare D1 workspace/page/member counts with the source export.
- Open representative documents from old and recent epochs.
- Verify current snapshot plus update replay converges in two clients.
- Download a full attachment and a byte range; compare ETag/size.
- Revalidate that attachment with `If-None-Match` and require a bodyless `304`.
- Verify backlinks, mention inbox counts/read cursors, and page previews for an authorized member.
- Open version history and restore a disposable page.
- Acquire, renew, release, expire, and force-release a table lease.
- Confirm `deletion_jobs` is empty, no `deletion_targets` rows have `completed_at IS NULL`, and deleted
  `documents/{pageId}/`, `diagrams/{pageId}/`, and each `diagrams/{pageId}/epochs/{epoch}/` prefix are empty in R2.
- Confirm `archive_disconnect_targets` is empty after archive-disconnect retries have run.

## Restore drill

Rehearse this on a disposable page before you need it. It exercises every plane.

1. Create a page, add several paragraphs and one image attachment.
2. Wait 30 seconds so compaction writes a current snapshot, then confirm the R2 object exists under
   `documents/{pageId}/epochs/1/`.
3. Edit again and immediately check that the page still opens correctly in a second browser — this
   proves snapshot-plus-log replay.
4. Open History, restore the earlier version, and confirm the old connection closes with `4410` and the
   client follows the new epoch.
5. Confirm the attachment still downloads, including a byte range and a conditional `If-None-Match`
   returning a bodyless `304`.
6. Archive the page, confirm it disappears from the tree, then confirm `archive_disconnect_targets`
   drains to empty.
7. Permanently delete it, then confirm `deletion_jobs` empties, no `deletion_targets` remain with
   `completed_at IS NULL`, and the `documents/{pageId}/` prefix is gone from R2.

Repeat the permanent-deletion portion with a disposable diagram and confirm its complete
`diagrams/{pageId}/` prefix, including epoch thumbnails and versions, is gone from R2.

Queries for steps 6 and 7 are in [Operations](OPERATIONS.md#inspecting-the-work-queues). Step 7 may
take up to an hour if the first cleanup attempt fails.

## AI writing history and connection keys

Private conversation prompts and results are stored in D1, so a full database export contains member writing history. Operator database access still applies even though owners cannot browse another member's history in the UI. Restrict, encrypt, and retain exports as sensitive workspace data; application logs do not contain these bodies.

History expires after 30 days without an explicit conversation open or writing request. GET reads, search, listing, and access polls do not extend retention. Scheduled cleanup removes expired records; quota/request receipts also have 30-day retention. A backup can retain content after the live installation has removed it, so align backup retention with the organization's privacy policy.

Preserve `AI_TOKEN_ENCRYPTION_KEY` separately through the approved secret-management process when restoring D1 connections or OAuth state. A D1 export does not back up Worker secrets. An incorrect or lost key requires connection recovery/migration or member reconnection, not replacement of ciphertext with plaintext. `OPENAI_API_KEY` is an upstream credential configured separately.

After restoration, retain the normal expiry checks and verify scheduled cleanup. Old expired history must remain unavailable; abandoned running work must become failed without restarting inference. Check current source permissions before revealing restored history and verify quota/idempotency behavior against the [writing specification](specs/ai-writing.md).

## Platform recovery

Back up platform intents, chunk manifests, publication generations, audit archive manifests and key-rotation progress with D1. Preserve private R2 publications and audit archives. Retain every historical encryption key needed by a recoverable backup. Queue replay alone is insufficient: resume from durable intents. Verify archive bytes and a historical ciphertext restore before retiring a key. See [platform recovery and rollback](implementation/cloudflare-platform-release.md#acceptance-and-rollback).

### Advance revisions after a D1 restore

Run `scripts/realtime-after-d1-restore.sql` once for each restore, after migrations and before application
traffic resumes. [Pause and reset platform Queue recovery](#pause-and-reset-platform-queue-recovery) runs it in
its step 4. Other restores run it before reopening traffic. Each run reconnects every live connection, so don't
repeat it for the same restore.

Before restoring, with traffic blocked, record the highest page revision the live database has. Use 0 if it reports
null.

```sh
pnpm wrangler d1 execute DB --env production --remote --command "SELECT max(revision) high_water FROM pages"
```

After restoring and applying migrations, give it to the restored database, then run the file. The file stops before
changing anything if the value is missing.

```sh
pnpm wrangler d1 execute DB --env production --remote --command \
  "DROP TABLE IF EXISTS restore_revision_floor; CREATE TABLE restore_revision_floor(revision INTEGER NOT NULL); INSERT INTO restore_revision_floor VALUES(<high_water>)"
pnpm wrangler d1 execute DB --env production --remote --file scripts/realtime-after-d1-restore.sql
```

Run both against the database the live Worker uses. First confirm that the production `DB` binding in
`wrangler.jsonc` has the same database ID as the live Worker's binding, with the commands in step 2 of
[Switch production to a restored database](#switch-production-to-a-restored-database). Do this after Time Travel
too: it restores in place, but only a configuration that matches the live binding is current.

Why it's needed: open tabs, document rooms and workspace coordinators keep their own page and live-access
revisions, which a D1 restore doesn't change. Each trusts the highest revision it has seen. Without this step they
keep state from history the restored D1 no longer has:

- Rooms refuse connections that D1 authorizes, until D1 records as many new access changes.
- Open tabs keep locks and titles that D1 no longer has.

What it does: the file lifts every workspace's live-access revision, and every page's revision, to at least the
current time in milliseconds, and every page's revision above the recorded high-water mark too. Revisions grow by
one per change, far more slowly than the clock. The high-water mark covers revisions from an earlier version of
this file, which added the clock to them, so a restore from an older backup can't bring them back. Delivering the
live-access change reconnects each open live connection once. Rooms and tabs then take the restored metadata. A
title save that started from discarded metadata reports a conflict. Semantic search state is left as the restore
found it, and a document or diagram index that was current moves with its page, so AI Writing still uses it.

How delivery happens:

- **Connections:** a connection to a workspace starts delivering its change, but the workspace coordinator fences
  at most 64 rooms per pass, so a workspace with more open rooms takes several passes. Until delivery finishes,
  new connections in that workspace are refused with a retryable `503 realtime_revocation_pending`, and clients
  retry.
- **Maintenance:** once cron is enabled again, maintenance delivers to at most ten workspaces per cron run (every
  15 minutes in the default configuration).

Delivery is complete when this returns 0:

```sh
pnpm wrangler d1 execute DB --env production --remote --command \
  "SELECT count(*) pending FROM realtime_revocations WHERE revision>completed_revision"
```

### Pause and reset platform Queue recovery

Use this procedure for D1 Time Travel and for a cutover to a restored backup. D1
restores the job incarnation counter with the database. The maintenance Durable
Object has separate storage and can still hold cooldowns from the discarded D1
history.

1. Block application traffic that can write to the target database and pause
   delivery on its platform job queue with `pnpm wrangler queues pause-delivery <queue-name>`.
   Stop automatic releases with step 1 of [Stop scheduled work](#stop-scheduled-work): a
   release deploys the checked-in cron triggers, which would restart scheduled work during
   the pause.
   Wait for in-flight requests and queue consumers to finish. Leave the application
   Worker's cron enabled until the coordinator acknowledges the pause.
2. In [Cloudflare Durable Objects Data Studio](https://developers.cloudflare.com/durable-objects/observability/data-studio/),
   open the target environment's `PlatformCoordinator` namespace. Use the name
   `maintenance` to select the singleton. With Worker Editor access, request a pause.

   ```sql
   UPDATE queue_dispatch_cooldown_reset SET pause_requested=1,pause_ack=0
   WHERE id=1 AND pause_requested=0;
   ```

   Use this read-only query to check status throughout the restore.

   ```sql
   SELECT pause_requested,pause_ack,reset_requested,reset_applied
   FROM queue_dispatch_cooldown_reset WHERE id=1;
   ```

   Wait for `pause_ack=1`. An idle coordinator can take until the next cron tick
   to acknowledge the pause. Keep using the same coordinator namespace through cutover.

3. Disable the target application Worker's cron with steps 2 to 4 of
   [Stop scheduled work](#stop-scheduled-work). The coordinator's own alarm checks
   for reset and release requests about once a minute. Keep cron disabled through
   any binding deployment until step 5.

4. [Record the page revision high-water mark](#advance-revisions-after-a-d1-restore), then
   restore D1 with Time Travel, or
   [switch production to the restored database](#switch-production-to-a-restored-database),
   which records it for you.
   Verify its migration history and apply pending migrations using the normal
   upgrade procedure, then [advance revisions](#advance-revisions-after-a-d1-restore). In the
   `maintenance` coordinator from step 2, request the cooldown reset with this
   separate statement.
   The coordinator owns `pause_ack` during an active pause. A combined update
   that clears `pause_ack` while the pause remains active is ignored in full.

   ```sql
   UPDATE queue_dispatch_cooldown_reset SET reset_requested=reset_applied+1
   WHERE id=1 AND pause_requested=1 AND pause_ack=1 AND reset_requested=reset_applied
   RETURNING reset_requested;
   ```

   If the statement returns no row, keep application traffic blocked, Queue
   delivery paused, and cron disabled. Use the read-only status query from
   step 2 to choose the next action.

   - If `pause_requested=0`, run the pause `UPDATE` from step 2 and re-read status.
   - If `pause_ack=0`, [re-arm the pause check](#re-arm-the-restore-pause) and poll
     until `pause_ack=1`.
   - Once the pause is acknowledged, use the existing `reset_requested` as the
     target if it is greater than `reset_applied`. If the values are equal, retry
     the reset statement.

   Save the `reset_requested` returned by the statement or read from the pending
   reset. Repeat the status query until `reset_applied` reaches that value. The
   acknowledgement confirms that the cooldowns, Queue recovery backoffs, and
   cached job deadlines were cleared.

5. Release the pause.

   ```sql
   UPDATE queue_dispatch_cooldown_reset SET pause_requested=0
   WHERE id=1 AND reset_applied=reset_requested;
   ```

   Repeat the read-only `SELECT` from step 2 until `pause_ack=0`. Then
   [restart scheduled work](#restart-scheduled-work). Only once its release has succeeded
   and its checks pass, reopen application traffic and run
   `pnpm wrangler queues resume-delivery <queue-name>`.

If you cancel before restoring D1 or switching bindings, release the pause in
step 5. If you have yet to request a reset, the coordinator retains cooldowns,
wake deadlines, and retries for the current database. After requesting a reset,
wait for it to be applied before releasing. Release leaves the cleared state
empty until recovery records new state. After changing D1, complete the reset
in step 4 before resuming. Either way, [restart scheduled work](#restart-scheduled-work)
before reopening traffic.

### Re-arm the restore pause

If the pause is released during a restore, the coordinator can go idle and stop
checking for pause requests. Keep application traffic blocked, Queue delivery
paused, and application cron disabled. Run the pause `UPDATE` from step 2 in
Data Studio, then use the temporary helper to schedule the acknowledgement check.
The target Worker must include the `wakeForCooldownReset` RPC.

1. Copy [the helper configuration](../scripts/platform-restore-wake.example.jsonc)
   outside the checkout. Remove its relative `$schema`, set `main` to the absolute
   path of [the helper Worker](../scripts/platform-restore-wake-worker.mjs), and set
   `PLATFORM`'s `script_name` and `environment` (if used) to the same deployment
   selected in Data Studio. Use a private env file outside the checkout with a
   fresh random `PLATFORM_RESTORE_WAKE_TOKEN` of at least 32 characters.
2. Start the helper on loopback using Wrangler remote development.

   ```sh
   pnpm exec wrangler dev --remote --config /absolute/path/restore-wake.jsonc \
     --env-file /absolute/path/restore-wake.env --ip 127.0.0.1 --port 8789
   ```

3. In a separate shell, send a `POST` to the helper. Use a private curl config
   with `header = "Authorization: Bearer <temporary token>"` and the same token
   from the env file.

   ```sh
   curl --config /absolute/path/restore-wake-curl.conf --request POST --include \
     http://127.0.0.1:8789/
   ```

   A `202` means an alarm is scheduled. If you get `409`, check the selected
   deployment and confirm `pause_requested=1` in Data Studio before retrying.
   If you get `502`, keep the restore paused. Verify that the `PLATFORM` binding
   points to the selected deployment and that its Worker includes
   `wakeForCooldownReset`. Correct the target and retry the request.
   Wait for `pause_ack=1`, then stop the helper, delete its temporary credential
   files, and continue step 4.
