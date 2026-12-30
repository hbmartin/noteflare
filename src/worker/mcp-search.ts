import type { z } from "zod";
import type { pluginToolContracts } from "../shared/plugin-contracts";
import type { PageKind } from "../shared/types";
import { seal, unseal } from "./ai-auth";
import { ACCEPTED_PAGE_DELETION_SQL, acceptedPageDeletionSql } from "./deletion-policy";
import type { Env } from "./env";
import { HttpError } from "./http";
import type { McpAccess } from "./oauth";
import { EXCLUDE_ROW_DETAIL_PAGES_SQL } from "./page-access";
import { memberPageVisibleSql, pageStateSql } from "./page-visibility";
import { parseSearchRequest, searchPages } from "./search";

export type McpSearchInput = z.infer<typeof pluginToolContracts.search_pages.inputSchema>;

const SEARCH_LIMIT = 20;
const MAX_OFFSET = 1_000;
const BREADCRUMB_LIMIT = 12;
const CURSOR_PREFIX = "v2.";
const CONTRIBUTOR_CANDIDATES = 10;

type SearchPage = {
  id: string;
  title: string;
  kind: PageKind;
  spaceId: string;
  spaceName: string;
  updatedAt: number;
  snippet: string;
  contributorLastEditedAt?: number;
};
type RecentPosition = { at: number; id: string };
type SearchPosition = { offset: number } | { after: RecentPosition };

async function searchPosition(
  env: Env,
  binding: string,
  cursor?: string,
  legacyQuery?: string,
): Promise<SearchPosition> {
  if (!cursor) return { offset: 0 };
  try {
    let offset: number;
    if (cursor.startsWith(CURSOR_PREFIX)) {
      const state = await unseal<SearchPosition & { expiresAt: number }>(
        env.BETTER_AUTH_SECRET,
        binding,
        cursor.slice(CURSOR_PREFIX.length),
      );
      if (state.expiresAt <= Date.now()) throw new Error("Expired cursor");
      if ("after" in state) return { after: state.after };
      offset = state.offset;
    } else {
      const state = JSON.parse(atob(cursor.replaceAll("-", "+").replaceAll("_", "/"))) as {
        query: string;
        offset: number;
      };
      if (legacyQuery === undefined || state.query !== legacyQuery) throw new Error("Invalid legacy cursor");
      offset = state.offset;
    }
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > MAX_OFFSET) throw new Error("Invalid cursor offset");
    return { offset };
  } catch {
    throw new HttpError(400, "invalid_cursor", "The search cursor is invalid or expired. Start the search again.");
  }
}

type WorkspaceMember = { id: string; name: string };

/** No other tool lists members, so an error that asks for a member ID has to supply the candidates. */
function contributorCandidates(members: WorkspaceMember[]) {
  const listed = members.slice(0, CONTRIBUTOR_CANDIDATES).map(({ id, name }) => `${JSON.stringify(name)} (${id})`);
  const more =
    members.length > CONTRIBUTOR_CANDIDATES ? " More members match, so use a fuller name to narrow them." : "";
  return ` Search again with one of these member IDs as contributor: ${listed.join(", ")}.${more}`;
}

/** Lowercase words without accents. SQLite folds ASCII letters only, so partial names are compared here. */
function nameWords(name: string) {
  const folded = name.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
  return (folded.match(/[\p{L}\p{N}]+/gu) ?? []).map((word) => ` ${word}`).join("");
}

async function partialContributors(env: Env, workspaceId: string, typed: string) {
  const words = nameWords(typed);
  if (!words) return [];
  const members = await env.DB.prepare(
    `SELECT u.id, u.name FROM workspace_members wm JOIN user u ON u.id=wm.user_id
      WHERE wm.workspace_id=? ORDER BY lower(u.name), u.id`,
  )
    .bind(workspaceId)
    .all<WorkspaceMember>();
  return members.results.filter(({ name }) => nameWords(name).includes(words));
}

async function searchContributor(env: Env, workspaceId: string, nameOrId: string) {
  const [members, tracking] = await Promise.all([
    env.DB.prepare(
      `SELECT u.id, u.name FROM workspace_members wm JOIN user u ON u.id=wm.user_id
        WHERE wm.workspace_id=?1 AND (u.id=?2 OR u.name=?2 COLLATE NOCASE)
        ORDER BY (u.id=?2) DESC, u.id LIMIT ?3`,
    )
      .bind(workspaceId, nameOrId, CONTRIBUTOR_CANDIDATES + 1)
      .all<WorkspaceMember>(),
    env.DB.prepare("SELECT started_at FROM contributor_tracking WHERE id=1").first<{ started_at: number }>(),
  ]);
  const member = members.results[0];
  if (!member) {
    const partial = await partialContributors(env, workspaceId, nameOrId);
    throw new HttpError(
      404,
      "contributor_not_found",
      `No current workspace member has that exact name or ID.${partial.length ? contributorCandidates(partial) : ""}`,
    );
  }
  if (member.id !== nameOrId && members.results.length > 1)
    throw new HttpError(
      422,
      "ambiguous_contributor",
      `More than one workspace member has that name.${contributorCandidates(members.results)}`,
    );
  return { ...member, historySince: tracking?.started_at ?? null };
}

async function recentPages(
  env: Env,
  access: McpAccess,
  input: Pick<McpSearchInput, "space_id" | "kind"> & { since?: number | undefined; contributorId?: string | undefined },
  after?: RecentPosition,
) {
  const activity = input.contributorId ? "c.last_edit_at" : "p.updated_at";
  const rows = await env.DB.prepare(
    `SELECT p.id, p.title, p.kind, s.id spaceId, s.name spaceName, p.updated_at updatedAt, ${activity} activityAt
       FROM pages p JOIN spaces s ON s.id=p.space_id AND s.workspace_id=p.workspace_id
       JOIN workspace_members wm ON wm.workspace_id=p.workspace_id AND wm.user_id=?1
       LEFT JOIN space_members sm ON sm.space_id=s.id AND sm.user_id=wm.user_id
       ${input.contributorId ? "JOIN page_contributors c ON c.page_id=p.id AND c.user_id=?2" : ""}
      WHERE p.workspace_id=?3 AND ${memberPageVisibleSql({ role: "wm.role", templates: "exclude" })}
        AND NOT ${ACCEPTED_PAGE_DELETION_SQL}
        AND ${EXCLUDE_ROW_DETAIL_PAGES_SQL}
        AND (?4 IS NULL OR p.space_id=?4) AND (?5 IS NULL OR p.kind=?5)
        AND (?6 IS NULL OR ${activity}>=?6)
        AND (?7 IS NULL OR ${activity}<?7 OR (${activity}=?7 AND p.id>?8))
      ORDER BY ${activity} DESC, p.id LIMIT ?9`,
  )
    .bind(
      access.member.user.id,
      input.contributorId ?? null,
      access.member.workspace.id,
      input.space_id ?? null,
      input.kind ?? null,
      input.since ?? null,
      after?.at ?? null,
      after?.id ?? null,
      SEARCH_LIMIT + 1,
    )
    .all<Omit<SearchPage, "snippet"> & { activityAt: number }>();
  const pageRows = rows.results.slice(0, SEARCH_LIMIT);
  const last = pageRows.at(-1);
  return {
    pages: pageRows.map(({ activityAt, ...page }): SearchPage => ({
      ...page,
      snippet: "",
      ...(input.contributorId ? { contributorLastEditedAt: activityAt } : {}),
    })),
    next: last && rows.results.length > SEARCH_LIMIT ? { after: { at: last.activityAt, id: last.id } } : null,
  };
}

async function keywordPages(
  env: Env,
  access: McpAccess,
  input: McpSearchInput & { since?: number | undefined },
  query: string,
  offset: number,
  sort: "recent" | "relevance",
) {
  const url = new URL("/api/search", env.BETTER_AUTH_URL);
  url.search = new URLSearchParams({ q: query, offset: String(offset), limit: String(SEARCH_LIMIT) }).toString();
  const params = url.searchParams;
  if (input.space_id) params.set("space", input.space_id);
  if (input.kind) params.set("kind", input.kind);
  if (input.since !== undefined) params.set("updatedFrom", String(input.since));
  const result = await searchPages(env.DB, access.member, { ...parseSearchRequest(url.href), sort });
  const nextOffset = offset + result.results.length;
  return {
    next: result.hasMore && nextOffset <= MAX_OFFSET ? { offset: nextOffset } : null,
    pages: result.results.map(({ page, space, snippet }): SearchPage => ({
      id: page.id,
      title: page.title,
      kind: page.kind,
      spaceId: space.id,
      spaceName: space.name,
      updatedAt: page.updatedAt,
      snippet: snippet.text,
    })),
  };
}

async function searchBreadcrumbs(env: Env, access: McpAccess, pageIds: string[]) {
  const trails = new Map<
    string,
    { spaceId: string; breadcrumbs: { id: string; title: string }[]; breadcrumbsTruncated: boolean }
  >();
  if (!pageIds.length) return trails;
  const rows = await env.DB.prepare(
    `WITH RECURSIVE trail(root_id,id,parent_id,space_id,title,depth) AS (
       SELECT p.id,p.id,p.parent_id,p.space_id,p.title,0
         FROM pages p JOIN spaces s ON s.id=p.space_id AND s.workspace_id=p.workspace_id
         JOIN workspace_members wm ON wm.workspace_id=p.workspace_id AND wm.user_id=?1
         LEFT JOIN space_members sm ON sm.space_id=s.id AND sm.user_id=wm.user_id
        WHERE p.workspace_id=?2 AND p.id IN (SELECT value FROM json_each(?3))
          AND ${memberPageVisibleSql({ role: "wm.role", templates: "exclude" })}
          AND NOT ${ACCEPTED_PAGE_DELETION_SQL}
       UNION ALL
       SELECT trail.root_id,parent.id,parent.parent_id,parent.space_id,parent.title,trail.depth+1
         FROM pages parent JOIN trail ON parent.id=trail.parent_id
        WHERE parent.workspace_id=?2 AND parent.space_id=trail.space_id AND trail.depth<?4
          AND ${pageStateSql({ page: "parent", templates: "exclude" })}
          AND NOT ${acceptedPageDeletionSql("parent.id", "parent.workspace_id")}
     ) SELECT root_id,id,space_id,title,depth FROM trail ORDER BY depth DESC`,
  )
    .bind(access.member.user.id, access.member.workspace.id, JSON.stringify(pageIds), BREADCRUMB_LIMIT + 1)
    .all<{ root_id: string; id: string; space_id: string; title: string; depth: number }>();
  for (const row of rows.results) {
    const trail = trails.get(row.root_id) ?? { spaceId: row.space_id, breadcrumbs: [], breadcrumbsTruncated: false };
    if (row.depth > BREADCRUMB_LIMIT) trail.breadcrumbsTruncated = true;
    else if (row.depth > 0) trail.breadcrumbs.push({ id: row.id, title: row.title });
    trails.set(row.root_id, trail);
  }
  return trails;
}

export async function searchMcpPages(env: Env, access: McpAccess, input: McpSearchInput) {
  const query = input.query ?? "";
  const sort = input.sort ?? (query ? "relevance" : "recent");
  const since = typeof input.updated_since === "string" ? Date.parse(input.updated_since) : input.updated_since;
  if (since !== undefined && !Number.isSafeInteger(since))
    throw new HttpError(422, "invalid_search_filter", "updated_since must be a valid timestamp.");
  if (input.contributor && query)
    throw new HttpError(422, "invalid_search_filter", "Omit query to look for recent contributions.");
  if (!query && sort === "relevance")
    throw new HttpError(422, "invalid_search_filter", "Use recent sort when searching without a query.");
  const contributor = input.contributor
    ? await searchContributor(env, access.member.workspace.id, input.contributor)
    : undefined;
  const binding = `mcp-search:${access.grantId}:${JSON.stringify([
    query,
    sort,
    input.space_id,
    input.kind,
    since,
    contributor?.id,
  ])}`;
  const legacyQuery =
    query && sort === "relevance" && !input.space_id && !input.kind && since === undefined ? query : undefined;
  const position = await searchPosition(env, binding, input.cursor, legacyQuery);
  const found = query
    ? await keywordPages(env, access, { ...input, since }, query, "offset" in position ? position.offset : 0, sort)
    : await recentPages(
        env,
        access,
        { ...input, since, contributorId: contributor?.id },
        "after" in position ? position.after : undefined,
      );
  const trails = await searchBreadcrumbs(
    env,
    access,
    found.pages.map((page) => page.id),
  );
  return {
    pages: found.pages.flatMap((page) => {
      const trail = trails.get(page.id);
      return trail?.spaceId === page.spaceId
        ? [{ ...page, breadcrumbs: trail.breadcrumbs, breadcrumbsTruncated: trail.breadcrumbsTruncated }]
        : [];
    }),
    ...(contributor ? { contributor } : {}),
    nextCursor: found.next
      ? CURSOR_PREFIX +
        (await seal(env.BETTER_AUTH_SECRET, binding, { ...found.next, expiresAt: Date.now() + 15 * 60_000 }))
      : null,
  };
}
