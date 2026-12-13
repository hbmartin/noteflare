export const MCP_SCOPES = [
  "pages:read",
  "pages:write",
  "pages:write:sidebar",
  "comments:write",
  "notifications:read",
  "notifications:write",
] as const;

export type McpScope = (typeof MCP_SCOPES)[number];

export const MCP_SCOPE_DESCRIPTIONS: Record<McpScope, string> = {
  "pages:read": "Search and read documents you can access",
  "pages:write": "Create and edit documents, including replacing their content, from conversations and apps",
  "pages:write:sidebar":
    "Create and edit documents, including replacing their content, from the NoteFlare app in clients that support MCP Apps",
  "comments:write": "Add comments to documents",
  "notifications:read": "Read your notification inbox",
  "notifications:write": "Mark notifications read or archived",
};

export function describeMcpScope(scope: string) {
  return Object.hasOwn(MCP_SCOPE_DESCRIPTIONS, scope) ? MCP_SCOPE_DESCRIPTIONS[scope as McpScope] : scope;
}
