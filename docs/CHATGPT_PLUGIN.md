# ChatGPT plugin

The NoteFlare plugin lets an authorized ChatGPT user find wiki pages, read selected sources, and create or update documents and comments. It uses the installation's OAuth/MCP connector. The source package is available, but registration, private installation, and installed-client acceptance are operator rollout steps; ask your operator for access.

## Connect and find sources

1. Connect the installation's plugin through your administrator-provided ChatGPT entry.
2. Sign in to NoteFlare, complete account protection if required, and review OAuth consent.
3. Search for a page or browse available spaces. Results follow your current NoteFlare access.
4. Open a page or select explicit table/diagram sources. Large results offer continuation or direct opening in NoteFlare.

On ChatGPT Desktop and ChatGPT Work on the web, use the composer’s NoteFlare mention picker to search for wiki items by title. Matching titles include the space name and page kind.

Open a table beside the conversation to filter its rows or load more results. A diagram preview lists nodes, notes, and relationships. On supported hosts, select rows or relationships and choose **Attach selected** to add them to the composer. The **Open in NoteFlare** action opens the full editor.

When an installation supplies ChatGPT links, supported citations can open a page in the NoteFlare sidebar. The citation also includes a regular NoteFlare link. A deep link uses the same draft controls as other navigation.

## Preview a diagram export on Desktop

In NoteFlare, export a diagram using **ChatGPT Desktop preview**. Open the resulting `.noteflare-diagram` file from a conversation in ChatGPT Desktop with the plugin enabled. The preview displays the saved diagram layout with placeholders for attached images. It accepts version 1 exports up to 8 MiB.

## Edit a document

The embedded editor reads all document chunks from one consistent snapshot before allowing edits. Incomplete reads remain read-only. It has a Markdown draft and preview. Edit the draft, review it, then choose Save. Saves are explicit; navigation and Cancel guard unsaved changes. Stale revisions require reading the current document and reconciling your draft before retrying.

For a sidebar-only connection, choose **Review in NoteFlare** after Save. Sign in with the NoteFlare account that connected ChatGPT and approve or decline the change within ten minutes. Return to ChatGPT and choose **Check save status**. If you declined the request or it expired before approval, you can submit the preserved draft again. An approved save can still be finishing when the window closes. Keep the draft and check the same approval again if the sidebar can't confirm its outcome. If the save is confirmed and the connection has lost access to the document, the sidebar shows the confirmation without a link.

If the document changed after you loaded it, Save asks you to reconcile your draft first. Opening a pending review ends the request if its draft is stale or its document is unavailable. Discarding a draft leaves its approval link active until you decline it in NoteFlare or the window closes. If you approve that request later, refresh the document or reconcile any newer draft already open in the sidebar.

After an uncertain save, preserve the editor's recovery state and retry the same operation. Do not create a second operation merely because the response was lost. A confirmed expired staged creation can start a new create while retaining its draft and destination. Oversized or protected rich documents open in NoteFlare for editing.

Copying text does not grant access to another page. Markdown HTML is displayed as escaped source, image previews are placeholders, and external links open after a click. Only page identity and explicitly selected text enter model context; the remaining editor draft stays in the active UI and can be lost when the host closes it.

## Save from a conversation

If you granted conversation proposals, ask ChatGPT to create a note in a specific space or append a paragraph to a document. Open the review link, sign in with the NoteFlare account that connected ChatGPT, and review the exact change. Approve it within ten minutes. Return to chat and ask ChatGPT to check status and share the saved document link. If the target changed before approval, reread it and review a new proposal.

## Catch up on notifications

When the connection is granted the notification permissions, ask ChatGPT what needs your attention. It can list your NoteFlare inbox (mentions, replies, resolved threads, page edits, reminders and task assignments, with comment excerpts) and mark items read or archived. It sees only notifications on pages you can still read. Connections made before these permissions existed must reconnect and approve them.

## Permissions and connection recovery

Read-only members can browse permitted sources but cannot save edits. OAuth scopes, current membership, source permissions, version/epoch guards, and the installation's Markdown-write control all apply. Revoking the connection or disabling workspace MCP stops further access. Reconnect after an owner re-enables it.

This wiki connection is separate from ChatGPT-funded inference inside NoteFlare's [Writing panel](AI_WRITING.md). See [operator setup](OPERATIONS.md#chatgpt-plugin-setup), [integration contracts](INTEGRATIONS.md), and [the behavior specification](specs/chatgpt-plugin.md).
