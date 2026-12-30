export const MCP_SCOPES = [
  "pages:read",
  "pages:write",
  "pages:write:sidebar",
  "pages:propose",
  "comments:write",
  "notifications:read",
  "notifications:write",
] as const;

export type McpScope = (typeof MCP_SCOPES)[number];

const MCP_SCOPE_DESCRIPTIONS: Record<McpScope, string> = {
  "pages:read": "Search and read documents, tables, and diagrams you can access",
  "pages:write": "Create and edit documents, including replacing their content, from conversations and apps",
  "pages:write:sidebar":
    "Request document creates and edits from the sidebar. You approve each change in a signed-in NoteFlare tab",
  "pages:propose":
    "Propose new documents and append Markdown from conversations. You approve each change in a signed-in NoteFlare tab",
  "comments:write": "Add comments to pages you can access, including diagrams",
  "notifications:read": "Read your notification inbox",
  "notifications:write": "Mark notifications read or archived",
};

export function describeMcpScope(scope: string) {
  return Object.hasOwn(MCP_SCOPE_DESCRIPTIONS, scope) ? MCP_SCOPE_DESCRIPTIONS[scope as McpScope] : scope;
}
