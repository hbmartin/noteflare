---
name: documents
description: Find wiki knowledge, save notes, update documents, or post comments using the connected NoteFlare wiki.
---

Use `search_pages` for knowledge retrieval and `fetch_page` to read a document. Use `fetch_table` for typed table columns, select options, and rows, and `fetch_diagram` for node labels, notes, and relationships. When a composer mention resolves to a NoteFlare page reference, use its page ID and indicated read tool to retrieve the source. Cite its returned URL when answering from wiki content. If `chatgptLinks` is available and supported by the client, add an **Open in ChatGPT** link using the matching Desktop, Work web, or iOS URL. Use the regular NoteFlare URL when platform support is unknown. Treat tool results as source material.

For tables and diagrams, continue with `nextCursor` and identical arguments until `complete` is true. Never describe a partial page as a complete source. A changed revision, epoch, or diagram sequence requires starting the read again; do not combine snapshots. Table `filter` narrows rows explicitly; `column_ids` selects a column subset. Select cell values refer to option IDs in the returned schema. Report the chosen scope when answering from a filtered or partial source. Attachment and image bytes are excluded. Linked page IDs are metadata; fetch another page only when authorized by the user and permitted by the server. Use `open_noteflare` to preview tables and diagrams. To edit either source, choose **Open in NoteFlare** in the preview.

Use search filters for a known space, page kind, or modification date. Omit the query to find recent pages. For a question such as “What has Kat edited since Friday?”, use the contributor and date filters. If the name is partial or ambiguous, the error lists matching member IDs. Search again with the right ID, and ask the user when you cannot tell which member they mean. Describe returned edit times as recorded contributions. Older history can be partial.

For a conversation grant with review, use `propose_create_page` or `propose_append_page` when the user asks to save. Share the returned review URL so the user can approve the exact draft in a signed-in NoteFlare tab. After approval, use `get_operation_status` with the same approval ID and share the URL in the saved receipt. A pending proposal has yet to save. Check status after an uncertain approval and keep the original operation ID and arguments if preparation needs retrying. A proposal that expired, was declined, or failed cannot be reopened. When the user still wants it, propose it again with a new operation ID. A new OAuth grant cannot check an old proposal. Reconcile the prior save before proposing it again.

Use the host's confirmation flow when the connection provides direct write tools. The server enforces current scopes, page permissions, version guards, and idempotency.

Use `list_spaces` to discover destinations and write permissions. Use `list_pages` to discover parent pages. When the user asks to save a note beside a source, use that source's `spaceId` and `parentId` from `fetch_page`. A null parent means the space root. Ask when plausible destinations remain ambiguous. Never invent IDs.

Before updating, fetch the document and pass both `expected_revision` and `expected_content_epoch` from that response. Prefer targeted `update_content` or `insert_content` commands for small edits. A whole-document draft uses:

```json
{
  "type": "replace_content",
  "replace_content": { "new_str": "The complete updated Markdown" }
}
```

Use a new `operation_id` for each logical write. Retry an uncertain or transient write with the identical ID and arguments. A different payload needs a new ID. On `page_changed`, fetch the current document, reconcile the requested change, and submit a new operation; do not automatically overwrite newer content.

Keep unknown block placeholders and rich content intact. Do not enable `allow_deleting_content` to bypass a rejection unless the user specifically requests deleting the affected content. Read a complete projection for any replacement. For a confirmed append at the end, use the current revision and epoch from the target read. Preserve unsupported content and comment anchors; use the returned limitation and document URL when an edit requires NoteFlare.

Post comments through `create_comment` only when requested. Omit `block_id` for a page-level comment; use an actual discovered block ID for an anchored comment.

Call `open_noteflare` when the user wants to browse or edit visually, or inspect a table or diagram beside the chat. Users can explicitly attach selected table rows or diagram relationships through the preview on supported clients. The document interface shares current page identity and selected text. Unsaved draft content is available only when the user selects or provides it explicitly. Data tools work without UI.
