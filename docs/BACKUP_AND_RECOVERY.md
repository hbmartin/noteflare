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

Restore with D1 Time Travel when the point you need is inside its retention window: it restores the database in
place. Otherwise restore from a backup file, which replaces the database. Both follow the sequence below. Each step
belongs to this sequence alone: the sections it links to don't repeat each other's steps, so follow them only from
here. The commands target the coordinated production deployment; see
[Stop background writers](#stop-background-writers) for other environments.

#### What a restore rolls back

A restore takes D1 back to the recovery point, and puts back the R2 objects the restored database references that
the live bucket has lost. It doesn't take collaborative content back:

- A document or diagram room keeps its content in its own Durable Object: a SQLite log, and its state in memory.
  Browsers that edited the page also merge their saved copy back into the room while its epoch is unchanged.
- With Table Authority enabled, each table's Durable Object owns its rows and rebuilds their D1 projection.

These keep their latest state after the restore, so two things in D1 must follow them rather than the recovery
point. [Reconcile with the live database](#reconcile-with-the-live-database) sees to both:

- Who can read. Wherever the restored database would let in someone the live database had shut out, through a
  membership, space visibility, link, integration or sign-in, it takes the live database's state. Otherwise they
  could read what was written after they lost access.
- Which epoch each page uses. A page restored from History after the recovery point would point at its earlier,
  retired epoch again. Its room refuses connections, and History refuses to restore it. Reconcile moves the page
  forward to the epoch that holds its content.

A room writes its content to D1 projections and to the page's `current.bin` only when it compacts. It compacts after
a change, and retries every 30 seconds while compaction fails. Nothing in this procedure can pause it, so the
procedure never overwrites an R2 key a room owns. A room with nothing left to compact never rewrites its projection
on its own, so search and API reads would show the page as it was at the recovery point.
[Restart background writers](#restart-background-writers) makes those rooms compact before traffic reopens.

To take a page's content back as well, restore it from History once the restore is done, with
[Restore one document to a prior version](#restore-one-document-to-a-prior-version). That starts a new epoch, and
browsers' saved copies are never merged into it. History restores a saved version, which can be older or newer than
the recovery point. Without Table Authority, a table's content is in D1 and the restore takes it back. With Table
Authority enabled it isn't, and there's no History for tables.

Before you stop anything:

- For a backup file, rehearse the import in an empty scratch database, using the application revision that matches
  the backup's migration history for schema preparation. Applying migrations before importing would collide with the
  schema included in the backup. Compare its workspace, page and member counts with the source export.

  ```sh
  pnpm wrangler d1 create notes-restore-rehearsal
  pnpm wrangler d1 execute notes-restore-rehearsal --remote --file backup.sql
  ```

- Get an R2 copy ready, on both paths, but don't write it to the live bucket yet. Until background writers stop, a
  pending permanent deletion in the live database can delete a key as soon as you restore it. Time Travel needs one
  too: it brings back attachment and page records whose objects were deleted after the recovery point. Use the
  newest copy taken before the deletions you're undoing, and older copies for objects it lacks.
- Confirm that the live Worker has the platform coordinator's restore pause: in
  [Data Studio](https://developers.cloudflare.com/durable-objects/observability/data-studio/), the `maintenance`
  object of the `PlatformCoordinator` namespace has a `queue_dispatch_cooldown_reset` table. If it doesn't, release a
  revision that has it first.
- Install `sqlite3` with FTS5, which macOS includes, and `rclone`, with a remote for the live bucket and one for each
  R2 copy. Steps 5 and 6 compare the two databases and the bucket on your machine.
- Use GitHub CLI 2.87 or later, which prints the run that a dispatch creates.

Then restore:

1. [Stop background writers](#stop-background-writers).
2. Confirm which database is live. Use a private curl config with `header = "Authorization: Bearer <token>"` for an
   API token that can read Workers scripts.

   ```sh
   pnpm wrangler d1 info cloudflare-realtime-notes
   curl --config /absolute/path/cloudflare-api-curl.conf --silent \
     "https://api.cloudflare.com/client/v4/accounts/<account id>/workers/scripts/cloudflare-realtime-notes/settings" \
     | jq '.result.bindings[] | select(.name == "DB")'
   ```

   Continue only if three IDs match: the ID `d1 info` reports, the database ID of the live `DB` binding, and the
   production `DB` binding in `wrangler.jsonc`. They identify the database the next steps read, restore and, for a
   backup file, delete.

3. Record the live state. [Record the page revision high-water mark](#advance-revisions-after-a-d1-restore), then
   export the live database. Step 5 applies its access, sign-ins and page epochs to the restored database, and for a
   backup file the export is also the way back. Use `pnpm db:export`: `wrangler d1 export` on its own fails on this
   schema.

   ```sh
   pnpm db:export --remote --output pre-restore.sql
   ```

   Keep the export private: it holds credentials and members' writing.

4. Restore D1.
   - With Time Travel, restore to a bookmark or timestamp. Then list the restored database's migrations and apply
     any that are pending, using the normal upgrade procedure. Don't skip this: a point before migration 0126 lacks
     the `realtime_revocations.workspace_revision` column that the revision step writes.

     ```sh
     pnpm wrangler d1 time-travel restore DB --env production --bookmark <bookmark>
     pnpm wrangler d1 migrations list DB --env production --remote
     ```

   - From a backup file, [switch production to the restored database](#switch-production-to-a-restored-database).
     It imports the backup and applies pending migrations.

5. [Reconcile with the live database](#reconcile-with-the-live-database).
6. [Put back and verify R2 objects](#put-back-and-verify-r2-objects).
7. [Advance revisions](#advance-revisions-after-a-d1-restore). Run it once: each run reconnects every live connection,
   which then authorizes against the reconciled access.
8. Reset the platform coordinator with step 2 of
   [Pause and reset the platform coordinator](#pause-and-reset-the-platform-coordinator). Leave it paused:
   [Restart background writers](#restart-background-writers) releases it once the release is confirmed.
9. [Restart background writers](#restart-background-writers). It checks the restored data before traffic reopens.

To stop before step 4 changes D1, follow [Cancel before D1 changes](#cancel-before-d1-changes) instead.

Earlier table-only backups require the schema from the matching application
revision. Create a scratch database at that revision using its migrations. After
loading the backup into a separate empty database, restore the missing FTS tables,
explicit indexes, views, and triggers from the scratch schema. Rebuild the FTS
tables using the projections in `scripts/d1-export.mjs` before enabling edits.
The dump already records its applied migrations, so normal migration application
cannot supply the missing objects.

### Switch production to a restored database

Step 4 of [Restore metadata and objects](#restore-metadata-and-objects) runs this for a backup file. By then
background writers have stopped, the live database is confirmed, and its high-water mark and export are recorded.

The coordinated production release (the deploy workflow) binds `DB` only to the D1 database named
`cloudflare-realtime-notes`, and only when its ID matches the production `DB` binding in the reviewed
`wrangler.jsonc`. Every release deploys that binding, and the checked-in cron triggers, replacing what was deployed
any other way. A restored copy therefore takes that name, and its ID reaches production as a reviewed change to
`wrangler.jsonc`. Keep traffic blocked throughout.

1. Prove that the live database's export from step 3 of [Restore metadata and objects](#restore-metadata-and-objects)
   restores, before deleting anything. Once you delete the database, that file is the only way back, and the
   database's Time Travel history goes with it.

   ```sh
   pnpm wrangler d1 create notes-pre-restore-check
   pnpm wrangler d1 execute notes-pre-restore-check --remote --file pre-restore.sql
   ```

   Compare the scratch database's workspace, page and member counts with the live database's.

2. Delete the database and create its replacement under the same name:

   ```sh
   pnpm wrangler d1 delete cloudflare-realtime-notes
   pnpm wrangler d1 create cloudflare-realtime-notes
   ```

3. Put the new database ID in the production `DB` binding of `wrangler.jsonc`. Wrangler uses the ID in that file
   for `DB`, so make this change before any other command. Then import the backup and apply pending migrations
   using the normal upgrade procedure.

   ```sh
   pnpm wrangler d1 execute DB --env production --remote --file backup.sql
   ```

4. Point the Worker at the replacement with a temporary deployment of the Worker revision already live, keeping
   `triggers.crons` set to `[]`. Confirm the live binding with the commands in step 2 of
   [Restore metadata and objects](#restore-metadata-and-objects). Open a pull request with the `wrangler.jsonc`
   change, but don't merge it: [Restart background writers](#restart-background-writers) merges and releases it.

### Reconcile with the live database

Step 5 of [Restore metadata and objects](#restore-metadata-and-objects) runs this, once D1 is restored and its
migrations are applied. Rooms keep their latest content ([What a restore rolls back](#what-a-restore-rolls-back)),
so the restored database takes the live database's access, sign-ins and page epochs wherever it would otherwise let
in more, or point a page at a retired epoch.

It changes only rows that the restored database has. It never adds one that only the live database has: a member,
link or credential created after the recovery point stays lost, and its owner adds it again. It leaves the rows of
workspaces and users that the live database no longer has as the restore brought them back. Their rooms were deleted
with them, so their content is the recovery point's too.

1. Export the restored database, and load both exports into new SQLite files on your machine. Keep the files as
   private as the exports. Start from new files on every attempt, and stop if any command reports an error.

   ```sh
   rm -f restored.db live.db
   pnpm db:export --remote --output restored.sql
   sqlite3 -bail restored.db < restored.sql
   sqlite3 -bail live.db < pre-restore.sql
   ```

2. Copy [the versioned reconciliation query](../scripts/restore-reconcile-v1.sql) beside them as `reconcile.sql` and generate the changes.

   ```sh
   sqlite3 -bail restored.db < reconcile.sql > reconcile-changes.sql
   ```

   If it reports that the two sides of an `EXCEPT` have different numbers of columns, the two databases have
   different migrations. Apply the missing files from `migrations/` to `live.db` with `sqlite3`, and generate again.

3. Read the changes. In the workspaces and for the users the live database still has:
   - A page moves forward to its live epoch, with `indexed_seq` 0 as a History restore leaves it.
   - A space takes its live visibility.
   - A workspace or space member the live database lacks is removed. The others take their live role.
   - A share link the live database lacks is deleted. The others take its revocation, password, expiry and scope.
   - A publication or public form that the live database lacks, or has inactive, is deactivated.
   - An integration takes its live revocation and permissions. A webhook that differs from its live row is paused,
     or deleted if the live database deleted it. None is turned back on.
   - Sessions, accounts, passkeys, two-factor settings, recovery codes, sign-in identities, Slack user links and
     Slack channel subscriptions that the live database lacks are deleted. An account takes its live password, a
     passkey its live counter, and a two-factor setting its live secret.
   - A user takes their live email and two-factor setting, and their live security generation.
   - Invitations, integration tokens and page grants, publication pages, OAuth grants, tokens and codes, trusted
     browsers and verification tokens are deleted, unless the live database has the identical row.

   Lines that start with `-- review` are what it can't change safely. Handle them in step 1 of
   [Restart background writers](#restart-background-writers), before cron and the coordinator start again:
   - A page moved or archived after the recovery point: a share of its old parent, or the old parent's space, would
     reach it again. Through the application, move it, and archive or unarchive it, to match the live database. If
     the restored database lacks the live space or parent page, archive the page and tell its owners. Export again
     after the repair. A remaining `-- review: archived placement` requires [page-specific evidence](#offline-rehearsal)
     in the rehearsal. A regular placement review still blocks completion.
   - A page whose restored epoch is above the live one: escalate. An epoch only grows, so one of the exports is
     wrong.

4. Apply the changes to the restored database and to the local copy, then generate again:

   ```sh
   pnpm wrangler d1 execute DB --env production --remote --file reconcile-changes.sql
   sqlite3 -cmd 'PRAGMA foreign_keys = ON' restored.db < reconcile-changes.sql
   sqlite3 restored.db < reconcile.sql
   ```

   The last command must print only the `-- review` lines. The database's triggers run as they do for the
   application: removing a member or changing a role reaches the rooms as a live-access change, and the database still
   refuses to remove a workspace's last owner, with `final_owner`. If the owners the live database has all joined
   after the recovery point, delete the statement that removes or demotes the restored owner, and transfer ownership
   through the application in step 1 of [Restart background writers](#restart-background-writers). If wrangler
   reports any other error, resolve the row it names, and repeat from step 1. A fresh export generates only what's
   still needed.

### Put back and verify R2 objects

Step 6 of [Restore metadata and objects](#restore-metadata-and-objects) runs this on both paths. It follows the
reconcile step, so it checks the epochs pages now use. With background writers stopped, cleanup that the discarded
database scheduled can no longer delete what you put back. Below, `<live>` stands for the rclone remote and bucket of
the live R2 bucket, for example `r2:notes`, and `<copy>` for those of an R2 copy.

Never overwrite an object because a copy has the same key:

- A room owns its `current.bin` and rewrites it (see [What a restore rolls back](#what-a-restore-rolls-back)).
- Every other key is written once and never changes, so an existing object is replaced only when it's proven wrong.

Pass `-M` to every copy, so objects keep their metadata: the integrity scan compares a `current.bin`'s `sequence`
metadata with its projection.

1. List every key the restored database references, from the local copy that step 5 reconciled. Save [the versioned manifest query](../scripts/restore-r2-manifest-v1.sql) as
   `r2-manifest.sql`. It lists each key with the size and SHA-256 that D1 records, where it records them.

   Then compare it with the live bucket:

   ```sh
   sqlite3 -bail -tabs restored.db < r2-manifest.sql > manifest.tsv
   rclone lsf -R --files-only --format ps --separator $'\t' "<live>" > bucket.tsv &&
     awk -F '\t' 'FILENAME == "bucket.tsv" { size[$1] = $2; next }
       !($1 in size) { print "absent\t" $1; next }
       $2 != "" && size[$1] != $2 { print "size\t" $1 }' bucket.tsv manifest.tsv > r2-problems.tsv
   ```

2. Copy each `absent` key from the newest R2 copy taken before the deletions you're undoing. Then compare again, and
   copy the keys still absent from older copies, until none is left or no copy has them.

   ```sh
   awk -F '\t' '$1 == "absent" { print $2 }' r2-problems.tsv > absent.txt
   rclone copy -M --ignore-existing --files-from absent.txt "<copy>" "<live>"
   ```

3. Replace each `size` key separately. The object under that key isn't the one D1 recorded. Find a copy whose object
   has the recorded size and, where `manifest.tsv` has a SHA-256, the same digest. Replace only that key:
   `rclone copyto -M "<copy>/<key>" "<live>/<key>"`.
4. Check the digest of every object D1 records one for: attachments that have one, projections and thumbnails.

   ```sh
   awk -F '\t' '$3 != ""' manifest.tsv | while IFS=$'\t' read -r key size sha256; do
     actual=$(rclone cat "<live>/${key}" | shasum -a 256 | cut -d ' ' -f 1)
     [ "${actual}" = "${sha256}" ] || printf 'digest\t%s\n' "${key}"
   done
   ```

   Replace a key that prints `digest` as in step 3. Versions, attachments without a digest, such as multipart
   uploads, and `current.bin` can only be checked by size or by being there.

5. List as unrecoverable each key that no copy has with the recorded size and digest.
   - Delete an unrecoverable attachment's record through the application in step 1 of
     [Restart background writers](#restart-background-writers), as
     [Attachment object missing](#attachment-object-missing) says, and tell the page's owners.
   - For a missing `current.bin`, follow [R2 current snapshot missing](#r2-current-snapshot-missing).
   - For a missing projection or thumbnail, make its room compact in step 7 of Restart: compaction writes new ones.
     Escalate a missing version.
6. Copy everything else the live bucket lacks, for the objects the manifest leaves out, such as image derivatives,
   job artifacts and change checkpoints. Leave out `current.bin`: only rooms and step 2 write those.

   ```sh
   rclone copy -M --ignore-existing --exclude '**/current.bin' "<copy>" "<live>"
   ```

### Stop background writers

Application traffic isn't the only thing that writes to D1 and R2:

- Releases apply migrations and deploy the checked-in cron triggers and `DB` binding.
- Cron runs deletion jobs, upload cleanup, outbox sweeps, digests and reminders.
- The delivery queue's consumer delivers delayed messages and retries failed ones.
- The platform coordinator runs maintenance and platform jobs on its own alarm, whether or not cron is running.
- Workflow instances that have already started keep running their jobs.
- Document and diagram rooms, and Table Authority when it's enabled, write their own content on their own alarms.
  Nothing here stops them; [What a restore rolls back](#what-a-restore-rolls-back) explains why that's safe.

Stop all the others once, as step 1 of [Restore metadata and objects](#restore-metadata-and-objects). Keep them
stopped until [Restart background writers](#restart-background-writers) or
[Cancel before D1 changes](#cancel-before-d1-changes). Both undo only what this restore stopped: anything already
paused before it began stays paused.

These commands target the coordinated production deployment: the Worker `cloudflare-realtime-notes`, the delivery
queue `cloudflare-realtime-notes-delivery`, the Workflow `cloudflare-realtime-notes-jobs` and the `deploy.yml`
release. The platform staging deployment, `cloudflare-realtime-notes-platform-staging`, names its resources after
that Worker and no GitHub workflow releases it. Before using this procedure there, change every name, and replace the
release steps with that deployment's own release.

1. Block all traffic at the edge to both Workers: the application on its canonical origin, and the public Worker,
   `cloudflare-realtime-notes-public`, which serves shares, publications and forms on its own hostnames. Reads
   matter as well as writes: from the moment D1 is restored until access is reconciled, D1 grants the recovery
   point's access to rooms that hold newer content. Keep only `GET /api/health` reachable on the canonical origin.
   It only reads D1, and the release's health check requests it: blocking the whole hostname makes the restart's
   release fail.
2. Stop releases, and let the releases already started settle. First record whether the Deploy workflow is enabled.

   ```sh
   gh api "repos/{owner}/{repo}/actions/workflows/deploy.yml" --jq .state
   gh workflow disable deploy.yml
   gh run list --workflow deploy.yml --all --limit 20 --json databaseId,status,event,headSha,createdAt \
     --jq '.[] | select(.status != "completed")'
   ```

   Disabling the workflow only stops new runs. A run already queued, waiting for `production` approval or in
   progress can still apply migrations and deploy the checked-in cron and binding. Check each listed run's jobs with
   `gh run view <run id> --json jobs`:
   - If its `Deploy to production` job hasn't started, cancel it with `gh run cancel <run id>`. This includes a run
     waiting for approval.
   - If that job has started, let it finish with `gh run watch <run id>`. Cancelling it could stop it partway through
     migrations, or between its two Worker uploads.

   Repeat the list until it returns nothing.

3. Record the original state once. Keep the record until the restore is done. The reads use a private curl config
   with `header = "Authorization: Bearer <token>"` for an API token that can read Workers scripts and Queues.
   - Whether the Deploy workflow was enabled, from step 2.
   - The live cron expressions:

     ```sh
     curl --config /absolute/path/cloudflare-api-curl.conf --silent \
       "https://api.cloudflare.com/client/v4/accounts/<account id>/workers/scripts/cloudflare-realtime-notes/schedules" \
       | jq '.result.schedules'
     ```

   - The cron triggers in `wrangler.jsonc`: `*/15 * * * *` unless you changed them.
   - Whether delivery is already paused on each queue the restore will pause: the delivery queue, and the
     `PLATFORM_QUEUE` queue if the live Worker binds one. The settings read in step 2 of
     [Restore metadata and objects](#restore-metadata-and-objects) lists the live bindings without its `jq` filter.
     `wrangler queues info` prints a queue's ID but not this setting, so read it from the Queues API:

     ```sh
     pnpm wrangler queues info cloudflare-realtime-notes-delivery
     curl --config /absolute/path/cloudflare-api-curl.conf --silent \
       "https://api.cloudflare.com/client/v4/accounts/<account id>/queues/<queue id>" \
       | jq '.result.settings.delivery_paused'
     ```

   The restart's release deploys the checked-in triggers, whatever the live list was. If the two differ, decide now
   which schedule production should have after the restore. If that isn't the checked-in one, merge the change to
   `main` before the restart; with releases disabled, the merge doesn't deploy it. Don't record the schedules again:
   after step 6 they're empty.

4. Pause delivery on each queue from step 3 that isn't paused already, so delayed messages and retries wait instead
   of writing, and record that this restore paused it. Leave a queue that was already paused as it is. Don't purge
   a queue.

   ```sh
   pnpm wrangler queues pause-delivery cloudflare-realtime-notes-delivery --env production
   ```

5. Request the platform coordinator's pause with step 1 of
   [Pause and reset the platform coordinator](#pause-and-reset-the-platform-coordinator), and wait for
   `pause_ack=1`. Without a `PLATFORM_QUEUE`, its alarm runs platform jobs inline. Leave cron on until the pause is
   acknowledged: an idle coordinator notices the pause at the next cron tick, or when you
   [re-arm the pause](#re-arm-the-restore-pause).
6. Stop cron. Deploy the Worker revision already live with a temporary configuration that sets `triggers.crons` to
   `[]` ([removing a cron trigger](https://developers.cloudflare.com/workers/configuration/cron-triggers/#remove-a-cron-trigger)).
   Repeat the schedules read from step 3 until it returns an empty list, and note the time.
7. Wait for cron and queue invocations to finish. Removing a trigger can take up to 15 minutes to propagate, and an
   invocation can run for up to 15 minutes, so one that starts near the end of propagation outlives a 15-minute wait.
   Wait 30 minutes after the empty read. Then confirm the drain in Workers Logs for `cloudflare-realtime-notes`:
   - The last cron invocation started no later than 15 minutes after the empty read, and has finished. A cron run that
     finishes logs `scheduled.run.completed`, and every invocation log shows an outcome once the invocation ends.
   - The last queue invocation started before the pause in step 4, and has finished.

   If an invocation started later, wait until 15 minutes after its start and check again. Use Workers Logs rather
   than the dashboard's Past Cron Events, which can lag by up to 30 minutes.

8. Pause the Workflow instances that are still running. Traffic, cron, queues and the coordinator can no longer start
   new ones, but a running Slack capture instance can start its own replacement.

   ```sh
   pnpm wrangler workflows instances list cloudflare-realtime-notes-jobs --json --per-page 100
   pnpm wrangler workflows instances pause cloudflare-realtime-notes-jobs <instance id>
   ```

   Read every page of each listing.
   - In the first listing, record the instances that are already `paused` or `waitingForPause` as not this
     restore's. Leave them as they are, now and when the restore ends.
   - Pause each instance whose status is `queued`, `running` or `waiting`, and record it as paused before D1 changed.
   - List again and pause anything new. Stop once two listings in a row have nothing new to pause, and no instance
     reads `waitingForPause`, whoever paused it. An instance in that state is still finishing its current step.

Until the restart, every deployment keeps `triggers.crons` set to `[]`, including one that binds a replacement
database. Traffic to both Workers stays blocked, the queues and Workflow instances this restore paused stay paused,
and the coordinator stays paused until the restart releases it.

### Restart background writers

Restart once the restore is complete: revisions are advanced, and the coordinator has applied its reset but is still
paused. Until step 8, keep traffic to both Workers blocked, apart from operators from step 1, and keep the queues and
Workflow instances this restore paused as they are.

1. Open access to operators only, for example by allowing their addresses through the edge block. While cron, the
   queues, Workflows and the coordinator are still paused, resolve what the restore couldn't change in SQL, so
   nothing they send goes out under access the live database didn't have:
   - the `-- review` lines from step 3 of [Reconcile with the live database](#reconcile-with-the-live-database), and
     any ownership transfer from its step 4;
   - the unrecoverable attachments from step 5 of [Put back and verify R2 objects](#put-back-and-verify-r2-objects).
2. After a switch to a restored database, merge the pull request with the `wrangler.jsonc` change. Then note the
   commit the release must deploy:

   ```sh
   git fetch origin main
   git rev-parse origin/main
   ```

3. Start releases again and release `main`. Take the run from the dispatch itself: when its output isn't a terminal,
   `gh workflow run` prints only the URL of the run it created. Don't use `gh run list` here: it can return an
   earlier run, or someone else's.

   ```sh
   gh workflow enable deploy.yml
   run_url=$(gh workflow run deploy.yml --ref main)
   echo "${run_url}"
   gh run watch "${run_url##*/}" --exit-status
   ```

   If the dispatch prints no URL, find the run in the repository's Actions tab by its `workflow_dispatch` event, its
   start time and the commit from step 2, and use its ID in place of `${run_url##*/}`. If the `production`
   environment asks for approval, approve the run.

4. Confirm that this run deployed that commit.

   ```sh
   gh run view "${run_url##*/}" --json headSha,conclusion,jobs \
     --jq '{headSha, conclusion, deploy: [.jobs[] | select(.name == "Deploy to production") | .conclusion]}'
   ```

   `headSha` must be the commit from step 2, and the `Deploy to production` job must have concluded `success`. A
   run whose gate skipped the deployment also concludes `success`, but without that job.

5. Confirm that the release took effect. Repeat the schedules read from step 3 of
   [Stop background writers](#stop-background-writers): it must return the cron triggers in `wrangler.jsonc`, the
   schedule you settled on there. The live `DB` binding must match `d1 info` and `wrangler.jsonc`, checked with the
   commands in step 2 of [Restore metadata and objects](#restore-metadata-and-objects).
6. Release the coordinator's pause with step 3 of
   [Pause and reset the platform coordinator](#pause-and-reset-the-platform-coordinator), and wait for
   `pause_ack=0`. It stays paused until here, so it can't run jobs while the release might still fail.
7. Before enabling edits, check the restored data:
   - Run the metadata check, then the content scan once for each workspace, signed in as one of its owners. The
     content scan only reads D1 and R2, and takes the canonical origin and the owner's session cookie, as
     `INTEGRITY_BASE_URL` and `INTEGRITY_SESSION_COOKIE`, from a private env file outside the checkout.

     ```sh
     node scripts/integrity.mjs --metadata --remote --env production
     node --env-file=/absolute/path/integrity.env scripts/integrity.mjs --content
     ```

     The scan repeats only part of the R2 verification: it skips a projection whose snapshot doesn't match, and checks
     a limited number of versions and attachments for each page. It must report no missing or wrong-size object
     beyond the keys listed as unrecoverable. If it does, go back to
     [Put back and verify R2 objects](#put-back-and-verify-r2-objects).

   - Make a room compact for each page the scan reports as `canonical_revision_changed`, or as
     `canonical_content_incomplete` when its `current.bin` isn't among the unrecoverable keys. The page's projection
     in D1 is missing or doesn't match its room's `current.bin`, and a room with nothing left to compact never
     rewrites its projection on its own. Open the page as someone who can edit it, type a character and delete it,
     wait a minute, and scan again. Escalate a page that the scan still reports after its room compacts. If no
     operator can edit a page, list it: once traffic reopens, ask one of its editors to make any change, and scan
     until no page remains. Until then, its search results and API reads show it as it was at the recovery point.
   - Verify full-text search and fuzzy title search for an existing page, and again after creating or renaming a
     page.
   - Check attachment authorization, and current and historical snapshot reads.
   - If you need Worker rollback, verify the restored `page_search` compatibility view accepts the previous Worker's
     writes.

   Then work through [Recovery validation](#recovery-validation).

8. End the pauses this restore made, then reopen traffic to both Workers.

   ```sh
   pnpm wrangler workflows instances terminate cloudflare-realtime-notes-jobs <instance id>
   pnpm wrangler workflows instances resume cloudflare-realtime-notes-jobs <instance id>
   pnpm wrangler queues resume-delivery cloudflare-realtime-notes-delivery --env production
   ```

   - Terminate each instance you recorded as paused before D1 changed, unless it already reads `complete`, `errored`
     or `terminated`. Don't resume it: Workflows keep each completed step's result outside D1, so a resumed instance
     would skip steps whose writes the restore took back.
     - Cron then fails the running job of each instance that ended, or requeues a Slack capture on a fresh instance.
     - A queued job starts on a fresh instance.
     - Members can retry a failed job, which starts a new attempt from the restored inputs.
   - Resume each instance recorded as paused after D1 changed, if it still reads `paused`. These only exist after a
     failed release, below; they started from the restored database.
   - Resume delivery on each queue this restore paused, if its `delivery_paused` still reads `true` in the Queues API
     read from step 3 of [Stop background writers](#stop-background-writers).
   - Leave alone the instances and queues that were paused before the restore began.

9. If the Deploy workflow was disabled before the restore, disable it again.

If the release fails, cron may already be running. The release applies migrations, then uploads the application
Worker, which brings back the checked-in cron. Only after that does it upload the public Worker, run the health check
and list deployments. A failure at any of those later points leaves cron writing to the restored database. The
coordinator is still paused. Before you retry:

- Repeat the schedules read. If it isn't empty, turn cron off and let it drain again, with steps 6 and 7 of
  [Stop background writers](#stop-background-writers).
- Repeat the Workflow inventory in step 8 of Stop background writers: a cron tick can start instances for queued
  jobs. Pause each instance that isn't recorded yet, and record it as paused after D1 changed.
- Keep traffic blocked, the queues and instances this restore paused as they are, and fix the release. If the health
  check failed, confirm that the edge block lets `GET /api/health` through on the canonical origin.

Then repeat steps 3 to 5 with a new dispatch. Don't restore cron by hand: the next release replaces it.

### Cancel before D1 changes

D1 is unchanged until you restore with Time Travel, or until step 2 of
[Switch production to a restored database](#switch-production-to-a-restored-database) deletes the live database. To
stop before then, undo only the controls this restore changed, in reverse order, and leave anything that was paused
before it began. Skip the revision step and the coordinator reset: the database they correct hasn't changed.

1. Wait until each Workflow instance you paused reads `paused` or has finished: one that reads `waitingForPause`
   pauses once its current step ends. Then resume each that reads `paused`. Its completed steps match the unchanged
   database.
2. Deploy the Worker revision already live with the cron expressions you recorded. Repeat the schedules read until it
   returns them.
3. Release the coordinator's pause with step 3 of
   [Pause and reset the platform coordinator](#pause-and-reset-the-platform-coordinator), without requesting a reset.
4. Resume delivery on each queue this restore paused, if it still reads as paused.
5. If the Deploy workflow was enabled before the restore, enable it again.
6. Reopen traffic to both Workers.

Delete the scratch databases `notes-restore-rehearsal` and `notes-pre-restore-check`, and `pre-restore.sql` unless
you keep it as a backup. R2 is unchanged: keys are restored only after D1.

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

### Offline rehearsal

Use the [run template](../scripts/restore-rehearsal.example.json) outside D1. Keep the signed evidence, private exports,
and object inventory separate. Use the same run ID on each attempt. Supply two distinct migrated SQLite exports
from the [reconciliation procedure](#reconcile-with-the-live-database). Run the verifier from the repository root.

```sh
node scripts/restore-rehearsal.mjs run.json live.db restored.db inventory.json > report.json
```

The verifier reads local files only. Exit 1 blocks the rehearsal. Exit 0 means the supplied evidence passed the
offline checks and is ready for operator review. Traffic stays closed. The verifier cannot attest to remote state,
perform a restore, change a binding, restart a queue or grant approval. Follow the live runbook separately.

- Set `path` to `rewind` for Time Travel with the same source and target ID, or `copy` with distinct IDs.
  Record the reviewed release and each live Worker's observed D1 binding. On a copy, both start on `source`.
  Changing the migration configuration leaves the live bindings unchanged. If you temporarily deploy the old
  app release on the copy after migration, record the verification reference in `workers.app.temporaryDeployment`
  and its observed `target` binding. Keep `deployed` empty until the reviewed release is verified.
  Update each Worker's binding, `deployed` and deployment result together. After `deployApp` the app must use
  `target` while the public Worker still uses `source` until `deployPublic`. If the second deployment fails,
  keep both origins closed, preserve the first checkpoint and retry the public deployment.
- Capture `before` as `running` or `paused` for each resource. Record only resources paused by this run in
  `pausedByRun`. The report lists only owned background writers in `resume`. It lists owned origins separately
  in `reviewIngress` for the final operator review. Neither list authorizes a restart. The report marks traffic
  `unverified` until the recorded pauses and `closeIngress` agree. Confirm the drain,
  Workflows, maintenance pause, release automation and any in-flight room compaction with separate evidence.
- Put evidence references in `results` in order. Leave incomplete steps null. Record the pre-restore maximum page
  revision as `floor` and reference the protected access and epoch export in `liveEvidence`. Once D1 might have
  changed set `d1Changed` to true and recover forward. Before that boundary use
  [cancellation](#cancel-before-d1-changes) to return to the recorded state.
- The inventory has the shape `{"runId":"drill-01","id":"inventory-01","objects":[{"key":"example","size":3,"sha256":"…"}]}`.
  Use measured byte counts and hashes from the protected inventory. Include integer `sequence` metadata for
  every room-owned `current.bin`. After rebuilding projections, capture fresh evidence. The current snapshot,
  same-kind projection at the page's epoch and `indexed_seq` must agree. An uninitialized page at sequence zero
  may lack both a projection and a snapshot. Missing or mismatched snapshots require a room check. Never overwrite one.
- Resolve every generated change and manual review, including moved subtrees, History, public links,
  publications, integrations and sign-ins. Keep access closed if the intended audience cannot be established.
  Rebuild projections from their owners. D1 tables follow D1 while migrated tables retain room state.
  Transitional states or a changed authority generation need review. Verify skipped and uncertain external
  deliveries remain held before resuming only the resources this run paused.
- For each `-- review: archived placement`, verify the live destination really is absent from the restored
  export, confirm the page stays archived and record owner notification in protected evidence. Add a reference
  for that page to `archivedPlacements`, for example `{"page-id":"archive-review-3"}`. The report counts
  such closures in `confirmedArchives`. An active page, an available destination, an unexplained epoch increase
  or another unresolved access difference still blocks the rehearsal.

The [disposable fixtures](../scripts/restore-rehearsal.test.mjs) exercise both paths, the revision repair SQL,
all table modes, document and diagram snapshots, archived placements and interruption at each checkpoint.
Run them with `pnpm test:unit scripts/restore-rehearsal.test.mjs`.

### Operator drill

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

Rehearse a whole [restore](#restore-metadata-and-objects) in staging as well, with its names changed as
[Stop background writers](#stop-background-writers) describes. Restore to a point in the middle of an import. Once
the restore ends, its job must fail, or be requeued, and run again from the restored inputs. It must not resume
where its Workflow instance left off. After the recovery point and before the restore, also make a space private,
remove a member, revoke a share link and restore a page from History. The reconcile step must keep each change, the
page must open at its live epoch, and the removed member must be refused.

## AI writing history and connection keys

Private conversation prompts and results are stored in D1, so a full database export contains member writing history. Operator database access still applies even though owners cannot browse another member's history in the UI. Restrict, encrypt, and retain exports as sensitive workspace data; application logs do not contain these bodies.

History expires after 30 days without an explicit conversation open or writing request. GET reads, search, listing, and access polls do not extend retention. Scheduled cleanup removes expired records; quota/request receipts also have 30-day retention. A backup can retain content after the live installation has removed it, so align backup retention with the organization's privacy policy.

Preserve `AI_TOKEN_ENCRYPTION_KEY` separately through the approved secret-management process when restoring D1 connections or OAuth state. A D1 export does not back up Worker secrets. An incorrect or lost key requires connection recovery/migration or member reconnection, not replacement of ciphertext with plaintext. `OPENAI_API_KEY` is an upstream credential configured separately.

After restoration, retain the normal expiry checks and verify scheduled cleanup. Old expired history must remain unavailable; abandoned running work must become failed without restarting inference. Check current source permissions before revealing restored history and verify quota/idempotency behavior against the [writing specification](specs/ai-writing.md).

## Platform recovery

Back up platform intents, chunk manifests, publication generations, audit archive manifests and key-rotation progress with D1. Preserve private R2 publications and audit archives. Retain every historical encryption key needed by a recoverable backup. Queue replay alone is insufficient: resume from durable intents. Verify archive bytes and a historical ciphertext restore before retiring a key. See [platform recovery and rollback](implementation/cloudflare-platform-release.md#acceptance-and-rollback).

### Advance revisions after a D1 restore

Run `scripts/realtime-after-d1-restore.sql` once for each restore, as step 7 of
[Restore metadata and objects](#restore-metadata-and-objects): after migrations and before application traffic
resumes. The restored database needs migration 0126 or later, which adds the `realtime_revocations` column the file
writes. Each run reconnects every live connection, so don't repeat it for the same restore.

Before restoring, with background writers stopped, record the highest page revision the live database has. Use 0 if
it reports null.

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
[Restore metadata and objects](#restore-metadata-and-objects). Do this after Time Travel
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

### Pause and reset the platform coordinator

Every restore uses this, with D1 Time Travel or a backup file, whether or not a `PLATFORM_QUEUE` is bound. The
maintenance coordinator exists wherever the `PLATFORM` Durable Object is bound. Its alarm runs maintenance and
platform jobs against D1 without waiting for cron, and inline when no `PLATFORM_QUEUE` is bound. D1 restores the job
incarnation counter with the database, but the coordinator has separate storage. It can still hold retry backoffs and
job deadlines from the discarded D1 history, and, with a `PLATFORM_QUEUE`, Queue dispatch cooldowns.
[Restore metadata and objects](#restore-metadata-and-objects) and the sections it links to say when to run each step.

1. Request the pause. In
   [Cloudflare Durable Objects Data Studio](https://developers.cloudflare.com/durable-objects/observability/data-studio/),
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
   While paused, the coordinator's alarm checks for reset and release requests about once a minute.

2. Request the reset, after you [advance revisions](#advance-revisions-after-a-d1-restore). In the `maintenance`
   coordinator from step 1, request the cooldown reset with this separate statement.
   The coordinator owns `pause_ack` during an active pause. A combined update
   that clears `pause_ack` while the pause remains active is ignored in full.

   ```sql
   UPDATE queue_dispatch_cooldown_reset SET reset_requested=reset_applied+1
   WHERE id=1 AND pause_requested=1 AND pause_ack=1 AND reset_requested=reset_applied
   RETURNING reset_requested;
   ```

   If the statement returns no row, keep background writers stopped. Use the read-only status query from
   step 1 to choose the next action.

   - If `pause_requested=0`, run the pause `UPDATE` from step 1 and re-read status.
   - If `pause_ack=0`, [re-arm the pause check](#re-arm-the-restore-pause) and poll
     until `pause_ack=1`.
   - Once the pause is acknowledged, use the existing `reset_requested` as the
     target if it is greater than `reset_applied`. If the values are equal, retry
     the reset statement.

   Save the `reset_requested` returned by the statement or read from the pending
   reset. Repeat the status query until `reset_applied` reaches that value. The
   acknowledgement confirms that the cooldowns, Queue recovery backoffs, and
   cached job deadlines were cleared.

3. Release the pause.

   ```sql
   UPDATE queue_dispatch_cooldown_reset SET pause_requested=0
   WHERE id=1 AND reset_applied=reset_requested;
   ```

   Repeat the read-only `SELECT` from step 1 until `pause_ack=0`.

   Without a reset, as when you [cancel before D1 changes](#cancel-before-d1-changes), the coordinator retains
   cooldowns, wake deadlines, and retries for the current database. After requesting a reset, wait for it to be
   applied before releasing: the release statement matches nothing until it is. Release leaves the cleared state
   empty until recovery records new state.

### Re-arm the restore pause

An idle coordinator only checks for a pause request when something wakes it, such as a cron tick. If the pause is
released during a restore, it can go idle again and stop checking. Leave traffic, queue delivery and cron as the
restore has them. Run the pause `UPDATE` from step 1 of
[Pause and reset the platform coordinator](#pause-and-reset-the-platform-coordinator) in Data Studio, then use this
temporary helper to schedule the acknowledgement check without cron.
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
   files, and continue the restore where you left it.
