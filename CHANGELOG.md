# Changelog

User-visible and operator-relevant changes. The dated summaries below are retrospective highlights from merged history, not versioned releases or proof that optional gates are enabled. See [release status](docs/roadmap/README.md) for deployment and live acceptance.

## Unreleased

- An access change reconnects only the people it affects (after docmost/docmost#2918). Before, any session sign-out, role change or page lock closed every live connection in the workspace, and every open editor reconnected. Now signing out a session closes only that session's connections, and a member's role or space change closes only that member's. Locking or unlocking a page switches its open editors to read-only, or back, without reconnecting. An edit that reached the room just after it locked is requested again on unlock, and is not reported as saved until it arrives and is stored. The room now applies each browser edit itself; if one cannot be applied or stored, the room closes that connection instead of acknowledging it, and the browser reconnects and resyncs. Each lock notice carries the page revision it was read at, and an open page follows whichever of the notice and its page metadata is newer, so an older notice can no longer keep a newly locked page editable. A diagram's title stays read-only until page metadata shows an unlock, so a title typed straight after an unlock is not lost. Adding or removing a space member refreshes only that member's browsers, not every member's event connection, and removing a grant that did not exist refreshes no one. Space visibility changes, moves between spaces and account protection resets still fence everyone. Each live grant carries its session, and D1 records whom each revision affects in `realtime_revocation_scopes`. A failed scope read falls back to fencing everyone. Apply D1 migration 0126 before deploying the Worker. It treats every earlier revision as workspace-wide.

- Members can see and end their sessions (after outline/outline#14990). **Signed-in devices** in Security settings lists each signed-in browser with its browser and system, an approximate network (/24 or /48), sign-in time and last activity, and marks this device. Members can sign out one session or all the others. Owners can sign a member out of every device, or sign out everyone but their current browser, after verifying an authenticator code or passkey within the last five minutes. Signed-out browsers lose HTTP access at once, and the existing session trigger closes their live connections. If the Worker could not confirm that every room was told, the panel says that some pages already open may stay connected while live access updates. The device list always shows this device and says how many more live sessions it leaves out, and sign-out counts include only sessions that had not expired. Owner sign-outs recheck the owner's role and recent verification in the same transaction as the delete, and refuse with 403 rather than reporting zero sessions. Each sign-out is recorded as `auth.sign_out` with a `reason`; owner sign-outs name the owner as actor. New routes: `GET /api/sessions`, `DELETE /api/sessions/:id`, `POST /api/sessions/sign-out-others`, `POST /api/members/:id/sign-out` and `POST /api/members/sign-out-everyone`. No migration is required.

- The block menu behind a block's handle adds **Move up**, **Move down**, **Duplicate** and **Insert below** (after docmost/docmost#2884). Moves swap a block with its neighbour in the same parent, so a block never leaves its list, tab panel or column; duplicates keep nested blocks and get fresh block, table row and footnote ids, and leave comments on the original. Each action, Insert below included, is one Undo step. On touch screens the handle now fits the page gutter: before, phones placed it off-screen. Tapping a block shows only the handle, and the menu carries Insert below and, with block links, Copy link to block. Touch dragging is unchanged. No migration is required.

- A block link keeps its target in view while the page settles. Before, images or other content above the block that finished loading during the scroll could push it far off-screen. For up to ten seconds the editor re-centers the block whenever content above it moves it, including in a column beside a taller one, and it stops as soon as you scroll, click, touch or type. No migration is required.

- Comments have quick reactions. Hovering a comment shows 👍 ❤️ 😄 🎉 👀 ✅ next to the full emoji picker, and one click adds or removes your reaction. Clicking an emoji you already reacted with now removes it; before, the click did nothing. The first click on a comment action in the sidebar is no longer lost when the thread wasn't selected, and comment actions that loaded before the editor connected appear without hovering again. No migration is required.

- Text and highlight colors are readable in dark mode. BlockNote applied its light palette in both themes, so highlighted text in dark mode was light text on a pastel background. NoteFlare now supplies a palette for each theme in which every text color, highlight and combination of the two meets WCAG AA contrast. In light mode, gray, red, orange, yellow and blue text are slightly darker. Stored documents are unchanged and keep the same color names. No migration is required.

- Paged lists keep a stable order when rows share a timestamp. Webhook subscriptions, webhook delivery history, and audit archives now break ties by id, and the new `pnpm check:pagination` (part of `pnpm check`) rejects `OFFSET` pages with no `ORDER BY`, and `OFFSET` pages and row-value cursors whose last key is not `id`, unless an explained opt-out says the order is unique. No migration is required.

- Untyped PNG, JPEG, GIF, WebP, AVIF, and MP4 files with a video-specific signature become image or video blocks after upload. Ambiguous containers stay generic. The editor keeps pasted and dropped files in order at their original destination. Deleting or undoing one placeholder while a batch uploads cancels only that file's upload, even when the placeholder had taken over an empty paragraph; the rest still arrive in the same place, even when the neighbouring blocks are deleted too or the placeholder was the only block nested under its parent. If the whole destination is deleted, they go to the caret. Each placeholder and each finished upload is its own undo step, so undoing a file never also undoes text typed just before the paste. Private attachment downloads use the stored type, and the server logs positive disagreements with a specific declared type. Apply D1 migration 0124 before deploying the Worker. It preserves the original multipart request identity when the stored type changes.

- Page visibility is now defined once in the Worker. Member lists, search, mentions, notifications, Slack, MCP, `/v1`, shares, exports and background jobs build their page and space rules from shared helpers in `src/worker/page-visibility.ts`, and the new `pnpm check:access` (part of `pnpm check`) rejects hand-written copies. Behavior is unchanged: staged imports, archived pages, templates and private spaces stay hidden where they were before. No migration is required.

- After an upgrade, a table owner can resume a parked repair while preserving recorded deletion progress. A repair that starts while D1 is behind the Durable Object rebuilds the table from the Durable Object. My Tasks keeps affected tasks read-only until a fresh read after repair, and re-enables them when the repair finishes even if the refresh broadcast has to be retried or an older read arrives late. Publish checks the D1 revisions again before releasing the write fence. Writes stay blocked if D1 falls behind recorded repair progress or if the fence lifts below the publish checkpoint. A repair interrupted by an eviction is retried, and discovery respects scheduled repair retries. A checkpoint this release doesn't recognize stays parked with its own status reason until a release that supports it finishes the repair. No migration is required.
- Timeline views use a shared timezone. Date edits, automatic dependency shifts, and Undo check both date revisions and keep formulas current. Editors can add dependencies by touch or keyboard. Row deletion clears inbound dependency links, and Duplicate and templates preserve the end date property.
- Timeline views can follow a relation from the table to itself as dependencies. Arrows link each blocking row's end to the waiting row's start, and links are added by dragging between bars. A new `reschedule_rows` table command moves a row and, depending on the view, shifts every row waiting on it by the same amount or only as far as needed to avoid overlaps, all in one change; a dependency loop rejects it with `dependency_loop`. Its `undo` form restores the earlier dates and skips rows changed since. Deleting the relation turns dependency shifting off for the view. No migration is required.

- Tables can save **Timeline** views (behind `TABLE_TIMELINE_ENABLED`). Rows draw as bars from a start date property to an optional end date property, at day, week, month, quarter or year zoom. Editors move bars and their edges by dragging or with the arrow keys; both dates save together with `update_cells` and each cell's expected revision, and a failed save snaps the bar back. Table queries accept `anchor` (a day) for Timeline views and return the rows whose bars touch the loaded days, plus undated rows with `includeUnscheduled=true`. Shares and publications show Timeline views as grids. No migration is required.

- Documents can insert live **Recently updated** and **Pages by tag** lists (behind `EDITOR_BLOCKS_V2_ENABLED`). Lists query `POST /api/page-lists/query` with each reader's access, refresh as pages change, and store only their settings. Exports, shares and search see only the heading. Older editors open documents with page lists read-only (`page-lists-v1`). No migration is required.

- Page mentions can be shown as preview cards from a **…** menu on hover. Documents with mention cards open read-only in older editors (`mention-cards-v1`). The `:` emoji picker lists each member's frequently used matches first. Shift-dragging a diagram node moves it in 15° steps, and orthogonal edges now draw as right-angle steps on the canvas, matching exports. No migration is required.

- HTML and PDF exports draw Mermaid diagrams when the browser service is configured, and math renders as MathML in exports, shares and publications. PDFs embed a bundled STIX Two Math font. Diagrams that can't be drawn keep their source and add a job warning. Builds now copy Mermaid and the font into `public/export-assets/` (`pnpm build:export-assets`). No migration is required.

- Pages can be duplicated from the page or sidebar menu. The copy lands right after the original and can include its comment threads, copied without notifications. Templates made from a page no longer carry comment highlights or API receipts that belong to the original. No migration is required.

- Editors can lock a page from its menu so its content, title, icon and cover stay read-only for everyone until an editor unlocks it. Connected editors drop to read-only, and the lock is enforced for MCP, the `/v1` API (`is_locked`) and table commands. Documents also gain a personal Read mode toggle. Requires migration 0123.

- MCP clients can read the member's notification inbox with `list_notifications` and mark notifications read or archived with `update_notifications`. The tools require the new `notifications:read` and `notifications:write` scopes, so existing connections must reconnect to use them. No migration is required.

- With auditing enabled, the audit log records password, authenticator, passkey and recovery attempts (successful and failed), authenticator changes, sign-outs, and connections revoked for refresh-token reuse. Owners can filter the log to security events or failed attempts. No migration is required.

- MCP and plugin clients that lose a refresh-token response, or refresh twice at once, can replay the used token within 60 seconds and receive the same rotated pair instead of being disconnected. Reuse after the new token is used, or after the window, still revokes the connection. Requires migration 0122.

- Preserve comment anchors during concurrent edits, isolate cell drafts across remounts, reject invalid table sockets safely, and complete diagram/auth recovery. Order owner access status by revision, bound relation refreshes, and avoid expansion-only grant fences with migration 0102. Chromium fixtures now wait for editable documents and isolate space permissions. Keep browser schema validation compatible with strict CSP and enforce read-only offline behavior in production tests.

- Fence first viewer space grants, settle removed upload promises safely in native editor callers, exclude previews from pending-write guards, and repair heading queues and comment-operation cascade indexes with forward migration 0101.

- Corrected live-access completion and retry reporting, table/diagram reconnect handling, focused-cell conflicts, upload synchronization pauses, comment draft ownership/discard/recovery, and per-property relation errors.

- Small-team wiki implementation increments: connected authoring with cached reading, safe module recovery, durable live-access fencing, block-local upload retry/cancel, heading-weighted search, and shared bookmark preview requests.
- Private comment drafts and submission receipts, emoji reactions, grouped settings, trash filters, navigation commands, and presentation laser/snapshot controls.
- Viewer-authorized Slack message previews and a gated canonical relation/rollup pilot. New migrations and remaining acceptance gates are recorded in the [implementation ledger](docs/implementation/small-team-wiki-release.md). No production activation is implied.

- Documentation organized by reader, current setup and upgrade references, and automated link/discovery/configuration coverage checks.

## October 2026 through 12 October

- Word import/export, rich Slack digest and share-recovery controls, and continued identity/delivery hardening.
- Private AI writing with explicit sources, workspace API funding, bounded quotas, saved history, and guarded application.
- ChatGPT plugin source package and embedded editor; installed-client acceptance remains a separate rollout gate.
- Block links, live diagram embeds, and retained document comparisons for diff digests; release controls remain separate.

## September 2026

- Mandatory authenticator or passkey enrollment, recovery codes, trusted browsers, and operator reset tools.
- Production observability and hardened credential redaction.
- Verified Slack identities, bidirectional comment mirrors, interactive workspace views, and atomic thread capture.
- Task lists with Table/Board views, command palette, richer embeds, date mentions/reminders, and installable offline document capabilities.
- Collaborative diagram pages, Notion-shaped `/v1` operations, signed webhooks, public sharing, Markdown/asynchronous tasks, and member-scoped OAuth/MCP.

## August 2026

- Initial Cloudflare-native collaborative wiki with documents, workspace navigation, search, versions, typed tables, attachments, import/export, and background jobs.
- Forward migrations added durable request receipts, resumable import verification, and background job recovery.

For migration requirements, use [Upgrading](docs/UPGRADING.md), not this historical summary.
