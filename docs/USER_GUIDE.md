# Using NoteFlare

NoteFlare is one private workspace with documents, diagrams, and typed tables. Your role and space membership determine what you can read or edit. Optional features may require [operator release controls](FLAGS.md).

## Write and organize

Create nested pages in a workspace or private space, use favorites/pins/tags to return to them, and use the command palette to find pages and actions. Documents collaborate through Yjs with presence and local Undo. Diagrams collaborate through the same room model but require a live connection for edits. Hold Shift while dragging a diagram node to move it in 15° steps from where it started; other selected nodes move with it. Orthogonal edges draw as right-angle steps on the canvas, as they do in exports. Typing `:` and two letters opens the emoji picker with your frequently used matches first; the ranking is personal and stays in this browser.

Comments are anchored to document blocks or diagram elements. Hover a comment to react with one click (👍 ❤️ 😄 🎉 👀 ✅) or open the full emoji picker; click a reaction you already chose to remove it. Watches and notification preferences control in-app, email, and configured Slack delivery. Search, backlinks, and mentions can lag edits until the next compaction.

Use the sidebar branch menu to sort immediate children by title or update time. Sorting is personal; switching back to Manual restores the stored order. **Move to space root** moves a page and its descendants to the root of its space. **Reveal in sidebar** opens and focuses its location, including the containing table for hidden row-detail pages. Template copies retain the template's captured tags. **Duplicate…** in the page or sidebar menu copies a document, diagram or table (without its child pages) right after the original, keeping its files, tags and cover. For documents and diagrams you can include comment threads; they are copied without notifying anyone. Templates use the template library instead, and task lists and table row details cannot be duplicated. Neither duplicates nor new templates keep comment highlights that point at the original page's threads.

**Lock page** in the page menu stops accidental edits without changing anyone's role. A locked document, diagram or table opens read-only for every member, and its title, icon and cover cannot change; comments, moving, archiving, sharing and new child pages still work. Any editor can choose **Unlock** in the notice above the page. Editors who already have the page open switch to read-only within moments, and back after an unlock, without reconnecting or losing their place. **Read mode** in a writable document's toolbar is personal: it pauses editing for you only and resets when you leave the page.

The handle beside a block (⋮⋮) opens its menu: **Move up** and **Move down** swap the block with its neighbour in the same list, tab or parent; **Duplicate** copies it with its nested blocks; **Insert below** adds a block and opens the / menu; Delete and Colors work as before. Each action is a separate Undo step. On phones and tablets, tap a block to show its handle, then tap the handle; blocks are reordered from this menu rather than by dragging. Tab panels are rearranged from the tab strip instead.

Document Find searches across formatting and hidden tabs; editors can replace one match or all displayed matches and undo the action. Page information shows creator, last editor and contributors, with labels when historical coverage is partial. If a document cannot render, its recovery controls provide retry, version history and a recovery download.

After an operator enables new block creation, documents can insert status badges, tabs, footnotes, linked table views and live page lists. **Recently updated** and **Pages by tag** list pages from this space or every space you can open. Each reader sees only pages they can open, and lists refresh as pages change. Choose **Settings** on the block to include or leave out tags, require any or every included tag, sort by update time or title, and show up to 50 pages. Exports, shares and publications show only a list's heading, and search ignores it. Tab selection is personal. Footnotes number themselves by reference order and retain unused definitions. Presentation opens a frozen read-only snapshot; changes to the source do not update its slides. Existing blocks remain readable and exportable when new creation is disabled.

## Tasks and reminders

Task lists offer assignees, due dates, status and row-detail pages. My Tasks gathers your assigned work. Legacy tables retain the single-editor lease and fixed Table/Board toggle until an owner completes the verified collaborative-table migration.

Migrated tables use saved Grid views, with Board, Calendar and Timeline creation controlled separately. A Timeline draws each row as a bar from a start date property to an optional end date property. An all-day end includes that whole day. A bar without an end lasts one day for a date or one hour for a timestamp. Choose a shared **Timeline timezone** and zoom in **Views**. The timezone sets the days shown to everyone who opens the view. Use **Earlier**, **Today** and **Later** to navigate. Editors can drag bars and edges, or use the arrow keys on a focused bar. Shift changes the end, and Escape cancels a drag. Rows without a start date offer **Schedule**.

When table relations are enabled, a Timeline can follow a relation from the table to itself. Activate **Add dependency** next to a bar and choose the waiting row. With a mouse, you can also drag from that button onto the waiting row. Select an arrow’s handle and choose **Remove dependency** or press Delete to remove it. Under **When a row moves**, choose whether waiting rows stay put, keep their gaps, or move only to avoid overlap. The whole change saves together. If a waiting row needs to move by whole days, later rows follow its actual movement so gaps do not shrink. **Undo** skips rows that were deleted, whose dates changed, or whose original dates no longer form a valid interval. If formulas on a pilot table still show dates from an earlier move, open **Properties** and select **Update formula** on any formula without editing its expression to recalculate the table. In task lists, change the due date one edge at a time. Timelines using **Due** can show dependencies with automatic shifting disabled.

Views share the same rows and properties. Grouped row creation sets the selected group in one action. Property conversions preview converted, empty and invalid values while retaining originals until commit. Clearing invalid values requires confirmation. Formula properties are read-only results, and view calculations cover all filtered rows. Linked table views and diagram page cards require access to their source page.

Insert a date mention and choose its reminder settings. Delivery follows the installation's scheduled handler and channel preferences, so it need not arrive exactly at the selected minute. Ask an operator about cron or delivery queues when due reminders remain absent.

## Offline work and app installation

A production build offers an installable app shell and a catalog of opened documents. Cached documents remain read-only offline. Editing, uploads, comments, reactions, and applying AI writing require a current connection and completed authoritative synchronization. Drafts already in progress are preserved; they never submit automatically after reconnect. Diagrams retain a disconnected view but resume editing only after live sync.

## Links embeds and sharing

Page/member mentions and backlinks help connect knowledge. Hover a page mention and choose **…** to display it as a card with the page's icon, title and opening lines, or switch it back to an inline mention. Editors on older versions open documents with mention cards read-only until they reload. Expanded provider embeds, block-link copy/highlighting, and live diagram viewports each have separate flags. A link conveys no additional permissions. Live diagram viewports are read-only and require authorization and a network connection.

Public document/table share links expose the content explicitly shared through that link. Share only intended material and revoke a link when access should end. Diagram public rendering is outside v1.

## Import export and capture

Import Markdown, sanitized HTML, Word, or a Notion ZIP. Export documents as Markdown, HTML, Word, portable ZIP, or PDF. Diagrams export as JSON, SVG, PNG, PDF, or a ChatGPT Desktop preview file. PDF needs the optional browser service. Math renders as MathML in HTML, PDF, shares and publications, and PDFs embed a bundled math font. With the browser service, HTML and PDF exports draw Mermaid diagrams. A diagram that can't be drawn keeps its source, and the job shows a warning. Long jobs continue through resumable Workflows and appear in activity/job status.

Configured Slack offers Save to Notes and New page from thread with a verified linked identity. Rich channel digests, share refresh, and document comparison summaries require additional controls. Diff digests show comparison unavailable when there is no valid historical baseline.

**Signed-in devices** under Settings → Security lists each browser signed in to your account, with an approximate network and when it was last active, and marks the one you are using. Sign out a single browser, or every browser except this one; they lose access immediately, and pages already open on them close as soon as live access updates, while your other browsers stay connected. If that update is still pending, the panel says so. Owners can also sign a member out of every device, or sign out everyone except their current browser, from Workspace members after verifying an authenticator code or passkey within the last five minutes.

Use [AI writing](AI_WRITING.md) for drafts with explicit sources and [the ChatGPT plugin](CHATGPT_PLUGIN.md) for an authorized wiki connector. Use [account security](ACCOUNT_SECURITY.md) for recovery and [Troubleshooting](TROUBLESHOOTING.md) for errors.
