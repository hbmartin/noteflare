/*
 * Page visibility lives here and nowhere else. Queries combine these fragments instead of spelling out the
 * rules, and `pnpm check:access` rejects hand-written copies elsewhere in the Worker. This module has no imports
 * so the Node import CLI can load the search index that uses it. Every SQL expression,
 * alias, and condition passed to these helpers is fixed by the caller, never request input.
 */

export type PageStateOptions = {
  /** Alias of the `pages` table, or "" for an unaliased query. */
  page?: string;
  /** Archived pages are excluded unless included. */
  archived?: "exclude" | "include";
  /** Templates are included unless excluded; "only" selects the template library. */
  templates?: "include" | "exclude" | "only";
};

export type SpaceVisibilityOptions = {
  /** Alias of the `spaces` table. */
  space?: string;
  /** Alias of the member's LEFT JOINed `space_members` row. */
  grant?: string;
  /** Replaces the grant alias when the query checks the grant with its own condition, such as EXISTS(...). */
  grantCondition?: string;
};

/** The page-state rule shared by every principal: a staged import is never visible. */
export function pageStateSql({ page = "p", archived = "exclude", templates = "include" }: PageStateOptions = {}) {
  const column = (name: string) => (page ? `${page}.${name}` : name);
  const conditions = [`${column("import_job_id")} IS NULL`];
  if (archived === "exclude") conditions.push(`${column("archived_at")} IS NULL`);
  if (templates !== "include") conditions.push(`${column("is_template")} = ${templates === "only" ? 1 : 0}`);
  return conditions.join(" AND ");
}

/** Whether a member with `role` can see a space: owners see every space, others workspace spaces and their grants. */
export function spaceVisibleSql(
  role = "?",
  { space = "s", grant = "sm", grantCondition }: SpaceVisibilityOptions = {},
) {
  return `(${role} = 'owner' OR ${space}.visibility = 'workspace' OR ${grantCondition ?? `${grant}.user_id IS NOT NULL`})`;
}

/**
 * Whether a member with `role` can write to a space, matching `effectiveSpaceRole()`: owners always, otherwise
 * a visible space where neither the workspace role nor the space grant is viewer. `role` appears twice, so a
 * placeholder role is bound twice. The grant must be a LEFT JOINed alias because its role is read.
 */
export function spaceEditableSql(
  role = "?",
  { space = "s", grant = "sm" }: Omit<SpaceVisibilityOptions, "grantCondition"> = {},
) {
  return `(${role} = 'owner' OR ((${space}.visibility = 'workspace' OR ${grant}.user_id IS NOT NULL) AND ${role} <> 'viewer' AND coalesce(${grant}.role, 'editor') = 'editor'))`;
}

/** The member rule: the page-state rule plus space visibility. Placeholders in `role` come after the page state. */
export function memberPageVisibleSql(options: PageStateOptions & SpaceVisibilityOptions & { role?: string } = {}) {
  return `${pageStateSql(options)} AND ${spaceVisibleSql(options.role, options)}`;
}
