# A simpler NoteFlare

**Stack in review · 19 December 2026**

Baseline [main through #453](https://github.com/hbmartin/noteflare/tree/4c0e3765), with the [live editor pilot](https://github.com/hbmartin/noteflare/blob/8bba34df/src/client/LiveDocument.tsx) considered separately. Steps 0–9 have review branches. [Local acceptance and remaining release checks](#stack-and-compatibility-record) are tracked separately. The live editor pilot is absent from this baseline.

**Start with the sidebar pager and a page rename.** These two changes test different ways to simplify NoteFlare. Keeping the pager mounted removes a reason to guess where focus belongs. Returning a receipt for a rename removes a reason for the browser to guess what the server committed.

The underlying problem is that one response often has to answer three questions. **What happened to my action? What is current? What am I allowed to do now?** Those answers can differ. The architecture gives each question an owner and keeps a later answer from rewriting an earlier one.

Keep the [small-team wiki goals](12-small-team-wiki-improvements.md#product-decisions), including online authoring, cached reading, space permissions and self-hosting. Keep the two Workers, D1, R2, per-epoch Yjs rooms and existing table authorities. No platform migration, new service, global event log, replacement editor or generic framework is needed.

- [Which complexity goes away](#which-complexity-goes-away)
- [Who owns each decision](#who-owns-each-decision)
- [A rename from start to finish](#a-rename-from-start-to-finish)
- [How the other flows change](#how-the-other-flows-change)
- [Incremental delivery](#incremental-delivery)
- [Evidence and stopping rules](#evidence-and-stopping-rules)

## Which complexity goes away

The expensive behavior is often an attempt to make a transition invisible. A slightly more explicit interaction can remove the transition altogether. The first milestone changes folder pagination and page titles. Review the remaining interactions before changing their acceptance tests.

| Interaction                  | Proposed experience                                                                                                                             | Code or behavior to retire                                                                                              | Cost to the user                                          |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| Folder pagination            | Keep the same button mounted through the final batch. Announce the count and offer an explicit jump to the first new row.                       | Pager focus transfer after unmount, inferred keyboard vs. pointer scrolling, timing budgets used only for that transfer | Reaching the first new row may take one more action       |
| Page title                   | Keep the first blur or Enter save. While it runs, permit typing and show “Newer title unsaved”. Require an explicit save for that newer draft.  | Submitted-title queue, drain and automatic rebase logic, client calculation of the committed revision                   | A rapid second rename needs another Save                  |
| Conflicting lock information | Pause affected edits, keep local work, refresh once through the page session. Offer Retry if the check cannot settle.                           | Separate retry schedules for competing reasons to reload, once old notices are retired                                  | A brief read-only interval, occasionally a manual retry   |
| Dismissed sidebar approval   | Finish approval in NoteFlare. In the sidebar, show that the request may still complete. Check on return, before a dependent save, or on demand. | Background polling of abandoned requests, recovery deadlines and late timer arbitration                                 | No immediate background completion notice after dismissal |
| Late page responses          | A metadata reply may update an existing visible entry. Only the tree owner may add it back.                                                     | Request numbering in individual screens and callbacks that unconditionally reinsert pages                               | A new or restored item may wait for a tree refresh        |

**Guarantees to preserve.** Dismissal cannot cancel a submitted operation. A disconnected browser can have unconfirmed work even with online-only editing. A hidden tree entry can still be a permitted direct navigation target. A page lock does not remove the editor's role. A successful write does not establish current read access.

**Consolidate now, delete only with evidence.** Keep removal markers, legacy notice decoding, grant revocation, local edit recovery, room resync, operation receipts, table repair checkpoints and the restore revision floor while anything still relies on them. Moving them out of a component does not count as deleting them.

## Who owns each decision

Use ordinary TypeScript modules in the existing deployments. Route handlers translate the caller's identity, input, result and errors. Each operation owns its guard, commit and recovery rules. React renders the result and captures intent.

```mermaid
flowchart TB
  Web["Web and embedded editors"] --> Session["Page session and drafts"]
  Session -->|Metadata| API["Application Worker"]
  Session -->|Authorized Yjs connection| Room["Document or diagram room"]
  Plugin["Sidebar"] --> Approval["Approval and status"]
  Approval --> API
  Other["MCP, Slack and v1 adapters"] --> API
  API --> Policy["Access policy and grants"]
  API --> Catalog["Page commands in D1"]
  API --> Room
  API --> Tables["Registered table writer"]
  Policy -->|Scoped changes| Live["Workspace Events"]
  Live -->|Apply restrictions| Room
  Catalog -->|Refresh hints| Live
  Live -->|Changes or gaps| Tree["Workspace tree"]
  Tree -->|Visible metadata| Session
  Room -->|Compaction| Snapshots["R2 snapshots"]
  Room -->|Indexing| Copies["D1 read models"]
  Tables -->|After migration| Copies
```

Arrows show responsibilities. Each server entry point still checks the caller's authority. The public Worker retains its restricted routes and bindings. The embedded editor gets only its approved page and has no dependency on the workspace tree.

| Decision                                              | Owner and starting point                                                                                                                                           | Boundary                                                                                                                          |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| Can this principal perform this action now?           | [Page access](../../src/worker/page-access.ts), [visibility rules](../../src/worker/page-visibility.ts) and the caller's grant checks                              | Recheck at the relevant write or delivery. A client capability only controls presentation.                                        |
| What happened to the page record?                     | Extract ordinary page commands from [Worker routes](../../src/worker/index.ts) into a page catalog module                                                          | D1 owns title, icon, lock intent, placement, archive state and active content epoch. Task-derived titles stay with task commands. |
| Did this room store the edit?                         | [Document room](../../src/worker/document.ts) and [durability tracking](../../src/client/collaboration-durability.ts)                                              | Keep Yjs updates and durability barriers. Do not create a D1 operation per keystroke.                                             |
| Have live restrictions reached the affected sessions? | [Realtime access](../../src/worker/realtime-access.ts), [fences](../../src/worker/realtime-fences.ts) and [Workspace Events](../../src/worker/workspace-events.ts) | A D1 change can commit while propagation is pending. Retry propagation separately.                                                |
| Which table writer may commit?                        | Existing registry and [Table Authority](../implementation/table-authority-release.md#authority-and-mixed-rollout)                                                  | Preserve legacy D1 tables and migrated objects. A lagging projection never reopens an old writer.                                 |
| Is this page in navigation?                           | A workspace tree module extracted from [App](../../src/client/App.tsx) and [page state](../../src/client/page-state.ts)                                            | Own all membership changes, load ordering, archive and restore reconciliation. Keep direct navigation separate.                   |
| What can this editor show or change?                  | A page session built around [connection handling](../../src/client/document-connection.ts) and [lock state](../../src/client/page-lock-state.ts)                   | One instance per open editor. Screens supply capabilities and render decisions.                                                   |
| Was this exact request approved and applied?          | [Sidebar saves](../../src/worker/mcp-sidebar-saves.ts) and the receipt lookup in [MCP](../../src/worker/mcp.ts)                                                    | The approval handler invokes the existing writer. Status reads never execute a write.                                             |

### Module boundaries

- Put wire types, decoders and pure rules used by both runtimes in `src/shared/`. Put browser-only reducers and small effect handlers beside their consumers. Keep SQL, grants and room calls in `src/worker/`. Use [browser utilities](../../src/browser/) for genuinely shared browser work.
- Extract a use case when the first caller moves. Start with `renamePage`, then the lock command. Keep the existing routes. Let the [Notion adapter](../../src/worker/notion-api.ts) retain its combined unlock, property, archive and webhook semantics. Share guarded statements where equivalent. Splitting one atomic integration request into several HTTP calls would change its behavior.
- Keep identity and ordering separate. An operation ID identifies intent. A page revision orders metadata. An epoch identifies a content history. A room sequence orders content within that history. A grant generation orders access changes. A stream position detects missing delivery. Never compare numbers from different domains.
- Use a small transition function per concern. Given state and an event, return new state and requested effects. An adapter runs the network, timer or storage work and returns a typed result. No reducer starts I/O. Avoid a single application-wide machine that combines every state.

The initial file layout below is a proposal. Add each module with its first working caller. Keep the [existing title hook](../../src/client/page-title-draft.ts) as a thin React adapter during the transition.

```text
src/shared/page-commands.ts       Request, receipt and conflict shapes
src/worker/pages/rename.ts        Guarded rename and authorized receipt lookup
src/client/title-state.ts         Submitted title, newer local text and conflict transitions
src/client/workspace-tree.ts      Membership and ordered metadata observations
src/client/page-session.ts        Connection, lock and readiness decisions
src/worker/sidebar-status.ts      Combine approval state with existing write receipts
src/plugin-ui/save-state.ts       Active request, draft ownership and explicit recovery
scripts/restore-plan.mjs          Read-only reconciliation plan for captured inputs
```

Use specific return types for each command. Reuse the concepts of committed, refused and unresolved outcomes. Add an operation receipt only when losing the reply would leave the caller unable to determine what happened. Reads, view preferences and transient presence do not need the machinery.

## A rename from start to finish

The original [title hook](https://github.com/hbmartin/noteflare/blob/4c0e3765/src/client/page-title-draft.ts) inferred the committed revision because the page returned by the route can already include a later change. [PR #448](https://github.com/hbmartin/noteflare/pull/448) explains the race. This is a small enough operation to move end to end.

### Rename contract

Keep the ordinary page PATCH and existing `page` response. A new client supplies the existing operation ID header convention and the draft's original revision. Add a receipt to successful guarded renames and a read-only status lookup patterned on [page moves](../../src/shared/page-move.ts). The example below illustrates the result after a second editor changes the icon.

```json
{
  "receipt": { "operationId": "op-A", "pageId": "page-1", "committedRevision": 11 },
  "page": { "id": "page-1", "title": "Planning", "revision": 12 }
}
```

The example abbreviates the page. The receipt answers what the action committed. The page answers what the caller can currently read. An archived or inaccessible page must never be reconstructed from a receipt.

1. **Submit.** The editor freezes “Planning” at revision 10 as operation A. Keep the submitted value independent of later typing. Scope it to the account, workspace, page and editing session. Never let navigation transfer it to another page.
2. **Commit.** Authenticate, verify current access and check for an exact replay before evaluating a stale base. Bind the operation to the actor or grant, workspace, action, page and normalized input including its precondition. Reject changed input under the same identity. Check active status, ordinary title ownership, current write authority, lock and revision at the write.
3. **Record.** Use one guarded [D1 batch](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch) for the metadata update, required search and effect records, and receipt. Capture the actual revision inside that commit. A zero-row update must produce neither a success receipt nor side effects. Concurrent identical requests must yield one mutation. Return only currently authorized data.
4. **Observe.** A commits at 11. A colleague's icon change reaches 12. A settles at 11. If the author already typed B, retain it. When 12 includes an intervening edit, show the current title and require review before a new save. A conflict never triggers an automatic overwrite.
5. **Lose the reply.** Show “Checking save”. Look up A, then permit an exact same-ID retry only if replay protection is known to apply. A missing or expired receipt does not prove failure. Show “Couldn’t confirm save” and offer comparison. A verified refusal preserves the draft. An access denial ends the view and follows account cleanup policy.
6. **Leave the page.** Let a submitted request finish under its original identity. Guard navigation with unsaved newer text. Offer to stay or explicitly discard that local text. Protect outstanding work using [pending work](../../src/browser/pending-work.ts). Never promise a draft survives a destroyed host.

**Storage.** [Migration 0128](../../migrations/0128_page_rename_receipts.sql) creates a receipt keyed by workspace, actor and operation ID. The fingerprint binds page, normalized title and base revision. Only the winning attempt updates the search index and publishes a page update. After seven days the [Worker](../../src/worker/page-rename.ts) returns no receipt for that ID. A new rename can reuse it with the current revision, even before scheduled cleanup removes the expired row. A stale revision still fails. Scheduled cleanup removes at most 1,000 expired rows per tick. Receipts store neither the title nor a page snapshot.

**Compatibility.** Apply the migration before deploying the Worker. A title-only PATCH with `x-notes-operation-id` opts into replay protection. Existing callers without that header retain the page-only response and can still patch other metadata. A successful legacy response supplies the latest metadata. A lost reply starts a read-only `GET /api/pages/:id/renames/:operationId`. A matching receipt confirms the write. A null receipt leaves it uncertain. If the endpoint is unavailable, the client tries one ordinary metadata read for comparison. The UI never automatically repeats a write. **Check again** reads the original ID. **Keep editing** lets the author compare the current saved title before an explicit new save. On rollback keep the migration and receipt reader, and never send unresolved requests through the old writer.

## How the other flows change

### Editing and access

Compose the existing [authorization lifecycle](../../src/client/authorization-lifecycle.ts), [connection reconciler](../../src/client/document-connection.ts), [collaboration transport](../../src/client/collaboration.ts) and [access status](../../src/client/realtime-access-status.ts). The page session handles observations for one account, page, epoch and connection attempt. Reject obsolete callbacks at that boundary. Separate pending local edits from whether new edits are allowed.

| Observation                                                       | Decision                                                                                    | Effect                                                                                                           |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Cached, connecting or disconnected                                | Reading only where allowed                                                                  | Preserve accepted local work and wait for authorized sync                                                        |
| Current grant, synchronized and unlocked                          | Allow eligible actions                                                                      | Apply the surface's role, schema, size, storage, recovery and personal read-mode restrictions                    |
| Current lock or contradictory evidence                            | Stop affected edits immediately                                                             | Keep pending edits unconfirmed. Coalesce a fresh check. Older notices cannot undo newer evidence.                |
| Confirmed unlock in the same epoch                                | Resume eligible content edits after sync. Metadata changes also need a usable current base. | Let the room request missing edits and acknowledge only what it stored                                           |
| Access denied, account switched, session expired or page archived | End that session                                                                            | Detach subscriptions, clear inaccessible views and follow the existing account-specific purge or recovery policy |
| New content epoch                                                 | Retire the old session                                                                      | Isolate unconfirmed edits for authorized recovery. Never merge them silently into the replacement.               |

Expose separate decisions for content, title, lock management and sync status. Replace the synthetic viewer role used by [the lock hook](../../src/client/page-lock-state.ts) only after every consuming control has the appropriate decision. A viewer, an editor of a locked page and an editor in personal read mode have different rights.

For a genuine mismatch, allow one metadata read at a time per session, with a deadline. Record a newer target arriving during that read. After the read, issue a follow-up only for newer evidence it could not address. If the same mismatch persists, remain read-only with a visible Retry. New evidence, a reconnect or Retry can restart the check. Avoid reloading for every unrelated revision. Keep the old notice adapter until mixed-release tests pass and the previous protocol is retired.

Documents retain IndexedDB recovery. Diagrams remain network-only. The pilot uses network-only storage, its restricted session endpoint and expiry, and no ordinary workspace lookup. If its available evidence cannot settle a mismatch, offer to reopen the approved session. Do not introduce a full member session for convenience.

Reuse the current D1 revocation journal, scope rules, coordinator and room fences. Preserve user and session targeting, the conservative fallback, hibernation and existing archive disconnects. A lock or sign-out can be committed while live application is still pending. Expose the distinction to callers through the [existing status contract](../implementation/small-team-wiki-release.md#access-revocation-operation). An acknowledgement of a browser edit, a completed revocation and a refreshed search index are independent facts.

### Workspace tree

At the baseline, 16 calls to [pageRequestOrder](../../src/client/page-request-order.ts) span ten production files. Move ordering to one tree owner. Start by wrapping the existing reducer, event buffer and removal markers. Replace generic page callbacks with three operations.

- **Observe metadata.** Merge a sufficiently recent response for an already visible entry under the same account and lifecycle. An old title, icon or cover response can settle its own submission without changing membership.
- **Remove.** Apply archive or access loss immediately. Invalidate affected lookups, record the removal and ignore duplicate operations. A load begun before removal cannot reverse it.
- **Admit.** Accept new entries from an authorized tree read or confirmed lifecycle operation such as create or restore. Treat ambiguous events as refresh hints. Directly opened hidden row pages stay separate. Never infer an archive from a failed fetch.

Preserve public and per-user stream positions. Delivery can fail [before a sequence is assigned](../../src/client/collaboration.ts), so reconnect and gap recovery still need authoritative reads. Reuse existing invalidation and repair paths. Delete per-screen order tokens when every producer uses the owner. Only remove the owner's markers after demonstrating that stale loads, duplicate removes and reordered restores still converge. Measure tree reads per edit to catch a full-reload regression.

### Sidebar and integrations

**Pager.** Change only the folder list first. The same focusable button stays in the DOM while loading and at the end of the list. Guard activation when unavailable. Announce new items and offer “Jump to new pages” on explicit activation. Preserve the user's chosen focus, scroll and selection. [PluginApp](../../src/plugin-ui/PluginApp.tsx) also uses focus handling for notices. Retain those consumers until separately tested. Delete [keyboard scroll inference](../../src/plugin-ui/keyboard-scroll.ts) only if no behavior still needs it.

**Approval.** Keep the signed-in review, immutable prepared input, ten-minute approval window, current grant checks and receipt recovery specified by the [plugin contract](../specs/chatgpt-plugin.md#server-and-editor). Move the status resolver out of the large MCP handler. It must keep the distinction between pending, declined, expired before approval, committed with or without readable details, rejected, and unconfirmed after approval. Never turn a delayed check into a second write.

Keep a small record of the submitted operation separate from the current draft. Observe the active review while visible. After dismissal, keep a “Check previous save” action. Recheck on return and before another dependent write. A late result may settle A but cannot clear B, redirect navigation or offer a silent duplicate create. A committed result without readable details still requires a fresh authorized read before editing again. A genuinely uncertain outcome needs explicit reconciliation.

The [sidebar specification](../specs/chatgpt-plugin.md) covers explicit recovery and host loss. The [Worker](../../src/worker/mcp-sidebar-saves.ts) encrypts the submitted operation, stores it in `mcp_sidebar_saves.draft_sealed` and can decrypt it for review. Newer unsent edits stay in the sidebar. Closing the host can lose those edits.

The Worker returns up to ten open reviews for the current sidebar grant in app metadata, using the existing [approval rows](../../migrations/0125_mcp_sidebar_approval.sql) and [expiry and cleanup](../../src/worker/oauth.ts). Earlier Workers can recover a known approval ID. A fresh host connected to one of those Workers cannot discover open reviews.

General MCP writes, sidebar approvals and short-lived live editing remain different capabilities. Slack, public forms and the external API keep their own authorization, audience and delivery behavior. Migrate one caller at a time only when it implements the same business action. Leave specialized table repairs, uploads, comments and queues alone unless a shared rule has a second proven use.

### Recovery and releases

Treat this as a separate operations track. The first deliverable is a **read-only rehearsal**, with no production switch. [D1 recovery](https://developers.cloudflare.com/d1/reference/time-travel/) and [Durable Object storage](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/) have different recovery boundaries. Preserve the [current recovery policy](../BACKUP_AND_RECOVERY.md#what-a-restore-rolls-back). A D1 rewind can roll back an unmigrated table while leaving newer room and migrated table content in place. History restore is its own operation.

1. Extract the guide's reconciliation queries and R2 manifest checks into versioned, fixture-tested inputs shared by the guide and tooling. Reuse [D1 restore helpers](../../scripts/d1-restore-data.mjs), [integrity checks](../../scripts/integrity.mjs) and [deployment preflight](../../scripts/deploy-platform.mjs). Compare the generated plan with the current procedure on disposable data.
2. Record a run ID, database and release identities, live access and epoch evidence, object inventory, prior pause states and phase results **outside the target database**. Keep sensitive exports separate from the run record. Missing evidence or an unexpected binding blocks reopening.
3. Rehearse stopping ingress to both Workers, draining existing traffic and coordinating queues, cron, Workflows, release automation and the maintenance object. Account for room compaction that can still run. Never overwrite a room-owned current snapshot. Use explicit operator checkpoints for steps without reliable automation.
4. Check that restoring access cannot widen the audience for surviving content. Include moved subtrees, History, shares, published pages, integrations and sign-ins. If policy cannot be established, keep affected material inaccessible and block reopening until verified. Archive alone is insufficient. Rebuild projections from their owners, verify referenced objects and keep uncertain external deliveries on hold.
5. Resume only resources this run paused. Prove an interrupted step can resume, including a failed second Worker deployment. Before a destructive step, allow cancellation back to the captured state. After D1 changes, keep traffic closed and follow verified recovery forward. Shorten the runbook only after the replacement is rehearsed.

Keep the [revision floor](../../scripts/realtime-after-d1-restore.sql) in this plan. Replacing it with an installation-wide recovery identifier would require every relevant reader and writer to understand that identifier. Revisit only if the current procedure remains a material source of failures after rehearsal.

## Incremental delivery

Each row is an independently reviewable outcome. Split server, consumer and removal changes into separate PRs wherever a compatibility window is needed. Never issue two real mutations to compare implementations. Compare decisions offline or run a second, effect-free reducer on the same observations.

| Step                    | Depends on        | Ship and prove                                                                                                                                                                                   | Removal or rollback                                                                                                      |
| ----------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| 0 · Baseline            | None              | Capture current races as deterministic tests. Record CI timing, failed test names, request counts and current user-visible outcomes. Mark deliberate behavior changes.                           | No runtime change. Keep failing traces as regression cases.                                                              |
| 1 · Pager               | 0                 | Test stable focus, last batch, keyboard access to new results, touch, nested scrolling, notices and frame return.                                                                                | Remove pager handoff callers. Revert the isolated view if navigation regresses.                                          |
| 2 · Rename result       | 0                 | Add a guarded catalog operation, additive receipt, lookup, cleanup and old-client fixtures. Drop the reply after commit and replay concurrently.                                                 | Keep old response fields. Disable new submissions while retaining receipt reads if necessary.                            |
| 3 · Title interaction   | 2                 | Use one draft reducer in documents, then diagrams. Test two rapid edits, refusal, unavailable receipt, navigation and task titles.                                                               | Remove the queue and revision arithmetic. Fall back to the compatible client without replaying unresolved work.          |
| 4 · Tree ownership      | 0, 3              | Centralize membership. Move title and cover first, then editor, diagram, tasks, tables and navigation. Test archive during save, restore, private events and hidden rows.                        | Retire screen-owned request numbering after the last caller moves. Keep the known-safe owner during rollback.            |
| 5 · Page session        | 0, 4              | Compare existing decisions against pure transitions. Adopt in documents, diagrams, then the pilot if retained. Verify mixed releases, expiry, server restart and account switch.                 | Switch one consumer back at a time. Keep server enforcement and compatibility readers.                                   |
| 6 · Access and adapters | 2, 5              | Extract lock and propagation results using existing scopes. Check browser and external API parity, combined operations, webhooks and unaffected sessions.                                        | Delete duplicate checks only after equivalent cases pass. Preserve the old transport shape.                              |
| 7 · Sidebar status      | 0, 1              | Extract the resolver and draft observer. Prove active and dismissed approvals, unavailable documents, host loss, late creates and newer drafts. Update the plugin spec with the behavior change. | Stop discarded-request polling only after recovery works. Keep status and direct-write compatibility.                    |
| 8 · Recovery rehearsal  | 0                 | Build a read-only verifier alongside the other work. Exercise both database restore paths, table modes, partial deployment and interruption at each boundary.                                    | Retain the existing runbook until rehearsals establish parity. Approve any live cutover separately.                      |
| 9 · Retirement          | Per migrated path | Check supported application, Worker, room, embedded bundle and service-worker versions. Demonstrate rollback and record acceptance.                                                              | Remove old paths, temporary switches, stale tests and obsolete guidance. Retain forward migrations and required readers. |

### First milestone

The local implementation covers steps 0–3. The [fast CI job](../../.github/workflows/ci.yml) runs the component, [generated event sequence](../../tests/property/title-state.test.ts) and [D1 integration](../../src/worker/page-rename.integration.test.ts) tests. The existing Chromium job also runs the [sidebar](../../tests/e2e/plugin-ui.spec.ts) and [two-editor rename](../../tests/e2e/page-rename.spec.ts) scenarios. Making the new check mandatory requires a repository rules change.

**Characterization at `4c0e3765`.** The 165 title and sidebar component cases passed locally in 3.87 seconds. The baseline Chromium run passed all three selected cases in 40.7 seconds including startup. Those cases covered the frame settling before the final render, the held nested scroller and a jump to the first new row. In [#451](https://github.com/hbmartin/noteflare/actions/runs/50502310691/job/155828140417) the final CI job ended 27.1 minutes after merge. In [#448](https://github.com/hbmartin/noteflare/actions/runs/50426346085/job/155588751177) it ended 13.2 minutes before merge. Local suite durations are separate from CI feedback latency.

| User action                                 | Baseline                                                                 | First milestone                                                                                 |
| ------------------------------------------- | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| Finish paging                               | One continuation. A removed control redirected focus to a row or search. | One continuation. The same control stays mounted. Jump uses no network request.                 |
| Blur A, type B and blur again during A      | Two PATCHes after A succeeds. The client calculated the next revision.   | One PATCH until the author reviews and selects **Save title**. B never drains from a queue.     |
| Lose the response to A                      | The next blur could submit again.                                        | One PATCH and one status GET if supported. No extra write on blur, check or recovery.           |
| Refuse A because the page changed or locked | One PATCH and one metadata read.                                         | Same request count. Retain refused and newer text separately. Review precedes an explicit save. |

The [title reducer](../../src/client/title-state.ts) and [shared field](../../src/client/PageTitleField.tsx) serve both editors. Paging no longer uses pointer or scroll attribution. Creation notices still have their own focus recovery. The [original nested-scroll scenario](https://github.com/hbmartin/noteflare/blob/4c0e3765/tests/e2e/plugin-ui.spec.ts#L2635-L2683) now explicitly blurs the surviving pager to exercise the unfocused case. Native keys scroll the nested content without moving focus to a row. The changed assertions intentionally retire automatic focus transfer and automatic submission of newer text.

**Local checks.** The focused component run passed 216 tests in 29.27 seconds. The property test ran 500 generated sequences. The eight rename integration cases passed in 52.96 seconds with one Worker. The setup hook has a separate 30-second allowance for migrations and account enrollment after a timeout at 10 seconds under concurrent load. The browser tests drop replies after real writes in a document and a diagram, including a second writer before receipt lookup. They also check that navigation can be canceled when the receipt is unavailable.

**Regression evidence.** The repeated Chromium case was “a key with nothing focused scrolls a held nested scroller without taking paging focus”. It passed before and after the change locally. The separate [#453 Worker run](https://github.com/hbmartin/noteflare/actions/runs/50509683628/job/155850975479) reported a lock test with HTTP 409 instead of 200. A local run of [the lock suite](../../src/worker/page-lock.integration.test.ts) reproduced a 409 in the install bootstrap for “keeps the room’s lock table writable by the previous release”. The case passed alone. The rollback test starts a dedicated room through its fetch handler and evicts it between writes to verify startup against persisted SQLite storage. It no longer depends on workspace bootstrap. The complete ten-case lock file passed locally.

Before release, check the announcement and focus order with assistive technology, measure p95 save confirmation and CI timing on comparable runs, and rehearse mixed versions. No production latency measurements or release sign-off are recorded here.

| Review unit      | What the reviewer should see                                                                                                                                                                                                                                   |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Characterization | Reproduce the rename race in [title tests](../../src/client/page-title-draft.test.tsx) and final-page focus behavior in [the browser](../../tests/e2e/plugin-ui.spec.ts). Record which assertions protect a user outcome and which encode the old interaction. |
| Pager            | One focusable control survives the load. Confirm keyboard, screen-reader and pointer behavior. Remove the obsolete focus transfer in the same change.                                                                                                          |
| Rename server    | Add the optional result and replay lookup. Simulate commit followed by a lost response, simultaneous retries, intervening edits, no matching row and access changes. Old bundles still work.                                                                   |
| Rename client    | Demonstrate a second draft while the first save is uncertain. Show that old responses settle only their own submission in both editors. Delete the queue and inferred revision.                                                                                |

**Decision after the demonstration.** If a second explicit Save is too disruptive, retain one queued, immutable submission in the title reducer. The server contract still stands. If the pager still needs gesture inference for notice focus, leave that code scoped to notices. If recovery requires a second independent writer, stop and redesign that operation.

### Stack and compatibility record

Review the stack from the bottom up. Merge or retarget each child only after its parent lands. With squash merges, rebase the child onto the accepted parent result and recheck the diff before merging. No stage changes production configuration.

| Order                                                                                                   | Ownership and requests per action                                                                                                                                                                           | What was retired                                                                                               |
| ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| [1](https://github.com/hbmartin/noteflare/pull/454)–[3](https://github.com/hbmartin/noteflare/pull/456) | The pager, [receipt writer](https://github.com/hbmartin/noteflare/pull/455) and shared title editor follow the first milestone above.                                                                       | Focus handoff and automatic submission of later title text.                                                    |
| [4](https://github.com/hbmartin/noteflare/pull/457)                                                     | [PageTree](../../src/client/page-state.ts) fences lookups and applies lifecycle changes. Metadata alone adds zero tree requests. Ambiguous post-removal events use existing refresh coordination.           | Screen-owned request counters and generic admission of edit responses.                                         |
| [5](https://github.com/hbmartin/noteflare/pull/458)                                                     | [Session decisions](../../src/client/page-session.ts) drive both editors. Matching locks cost zero reads. A mismatch gets one bounded read, with another for newer unresolved evidence, reconnect or Retry. | Repeating metadata backoff and separate legacy retry budgets.                                                  |
| [6](https://github.com/hbmartin/noteflare/pull/459)                                                     | [Lock commands](../../src/worker/page-lock.ts) preserve one revision per combined edit. [Propagation](../../src/worker/realtime-access.ts) still uses the scoped journal.                                   | Duplicate lock construction and the assumption that the first batch result always contains disconnect targets. |
| [7](https://github.com/hbmartin/noteflare/pull/460)                                                     | [Approval observer](../../src/plugin-ui/approval-observer.ts) shares one status read per approval in flight. An idle dismissed request costs zero calls.                                                    | Background approval polls and recovery timeout callbacks.                                                      |
| [8](https://github.com/hbmartin/noteflare/pull/461)                                                     | The [rehearsal](../BACKUP_AND_RECOVERY.md#offline-rehearsal) checks two local exports and operator evidence. It issues zero remote calls.                                                                   | Duplicated reconciliation and object manifest SQL in the guide.                                                |
| 9                                                                                                       | [Mixed-version checks](../../.github/workflows/ci.yml) and [generated event sequences](../../tests/property/page-lifecycle.test.ts) protect the stack.                                                      | Direct request sequencing in navigation and reliance on account enrollment for the rollback schema fixture.    |

#### Rollback evidence

The reference release is [4c0e3765](https://github.com/hbmartin/noteflare/tree/4c0e3765). These are fixture results. A deployed pair still needs operator acceptance.

| Boundary and owner                                                              | Local evidence                                                                                                                                                                                                | Rollback and removal condition                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Browser and Worker · [rename](../../src/worker/page-rename.integration.test.ts) | Old title PATCH, receipt-aware edit, old PATCH and lookup of the original receipt. An [open editor](../../src/client/page-title-draft.test.tsx) keeps later text while a missing route returns after upgrade. | Apply migration 0128 first and retain it on rollback. Revert the client first. Preserve old replies and the read endpoint while cached bundles or outstanding seven-day receipts can require them. A missing receipt never authorizes a resend. |
| Room and client · [lock](../../src/worker/page-lock.integration.test.ts)        | The prior positional insert works after startup migrates the four-column schema and again after eviction and restart. Legacy notices remain covered.                                                          | Keep the three-column table, notice decoder and child-control role adapter until older clients and hibernated rooms have drained and all child controls consume explicit permissions. Exercise an actual hibernated room on staging.            |
| Embedded app · [bridge](../../src/plugin-ui/api.test.ts)                        | The same bridge reads older, updated and reverted spaces responses. The sidebar restores open reviews from the Worker's metadata. Chromium exercised host approval and pager focus.                           | Roll back the embedded bundle first. Keep the signed-in review, status tool and grant checks. Verify a previous cached bundle and a restarted host before retiring any reader.                                                                  |
| Application shell · [offline](../../tests/e2e/phase4-offline-shell.spec.ts)     | Chromium retired the shell cache on script removal and preserved legacy drafts through refresh.                                                                                                               | Serve prior assets through rollback. Keep account and epoch isolation until existing installations have recovered or exported unsynced work.                                                                                                    |
| Public and application Workers · [preflight](../../scripts/deploy-platform.mjs) | Both D1 paths, all four table states, wrong bindings, interruption points and a partial release use disposable fixtures.                                                                                      | Keep the revision floor and recovery runbook. Verify actual release IDs, bindings, queues, audience and delivery holds before any live reopening.                                                                                               |

**Release gate.** Keep the stack in draft until required jobs and review finish. Record comparable p95 save and editor latency, CI timing, assistive technology checks and the staging rollback here before release. No live switch, release timing or production acceptance is recorded.

### Cutover and retirement

For every temporary path, record its owning module, old and new readers, last safe rollback version, evidence needed for removal and follow-up change. A temporary switch selects one decision path before the action starts. An in-flight operation finishes under its original identity. A rollout change must never replay it through another writer.

Run old client with new server, new client with old server, and an already-open tab across upgrade and rollback. Include hibernated rooms, cached application bundles and older public Worker bindings when affected. Retire a compatibility reader only when all supported senders have moved or obsolete clients reliably become read-only and can recover pending work. Record merged, deployed and accepted states separately in the [roadmap](README.md#status-definitions).

**Release discipline.** Keep each PR focused on one behavior. Start a fast required job for the changed contract and its real storage adapter. Ensure those checks and relevant reviews finish before merge. Keep the existing full suites, assign recurring failures to an owner and require a known-good full run before release. Separate a reproducible product failure from an infrastructure failure using captured evidence. Avoid solving an unrelated failure inside the feature PR.

## Evidence and stopping rules

The baseline covers [34 merged PRs](https://github.com/hbmartin/noteflare/compare/106af858...4c0e3765). Matching the final PR head to its six CI jobs showed 26 merges before the last job finished. Ten failed Chromium runs included the same nested-scroll scenario, including [#451](https://github.com/hbmartin/noteflare/actions/runs/50502310691/job/155828140417). That does not establish whether the interaction or test was at fault. Preserve user-level checks when retiring assumptions about the old implementation.

Use [the existing property-test approach](../../tests/property/collaboration-durability.test.ts) to generate small, reproducible event sequences. [PR CI](../../.github/workflows/ci.yml) names the timeline and title property files. Include new suites explicitly. Use a fake clock for deadlines and real Worker tests for transaction boundaries. Exercise [reconnect and drafts](../../tests/e2e/reconnect-drafts.spec.ts), [plugin behavior](../../tests/e2e/plugin-ui.spec.ts) and both table modes in the appropriate browser suites.

| Scenario to permute                                             | Invariant                                                                                                 |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Commit A, lose reply, submit the same ID twice, type B          | At most one write for A within the supported replay window. B remains intact. Changed input is refused.   |
| Archive, late metadata, duplicate removal, fresh tree, restore  | No stale resurrection. An authorized later restore can appear.                                            |
| Lock, delayed unlock, missing notice, reconnect, failed storage | No false saved indicator. A stale observation cannot resume editing. A valid unlock can recover.          |
| Sign out one device during a handshake or room restart          | Affected grants stop working. Unrelated sessions retain access. Pending propagation stays visible.        |
| Approve A, dismiss, navigate, lose access, type B               | No new write from status checks, cross-page navigation, leaked result or loss of B.                       |
| Rewind D1, leave newer room content, interrupt restart          | No expanded audience, old-epoch merge, duplicate delivery or accidental resume of previously paused work. |

For each increment record the deleted decision paths, surviving compatibility branches, number of callers owning the rule, requests per action, p95 time to confirmed save or usable editor, and time to reliable CI feedback. Compare like-for-like fixtures and flag settings. Track seven-day follow-up PRs by cause. Count unresolved outcomes and recovery duration without logging draft content.

**Stop expanding when the shared rule has one owner and the old path is gone.** If the next caller needs a different authority, lifetime or permission model, keep a separate adapter. If the refactor adds a wrapper while the caller still infers the outcome, rework that boundary before adding another consumer. Revisit storage only if measured latency, strict lock ordering or a newly required whole-wiki recovery point invalidates the assumptions above.
