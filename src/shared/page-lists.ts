// Strict configuration for live page lists. The query-only props and the rule that an unreadable
// configuration matches nothing are adapted from Docmost 9974682ab98b9bf1f7eb4f7f62fc475e07738c4a
// packages/editor-ext/src/lib/{items-by-label,recently-updated}.ts; AGPL-3.0.
import type { ProseMirrorJson } from "./types";

const PAGE_LIST_DEFAULT_LIMIT = 10;
export const PAGE_LIST_MAX_LIMIT = 50;
export const PAGE_LIST_MAX_TAGS = 20;
export const PAGE_LIST_MAX_HEADING = 120;

const MODES = ["recent", "tags"] as const;
const MATCHES = ["any", "all"] as const;
const SCOPES = ["space", "workspace"] as const;
const SORTS = ["updated", "title"] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * BlockNote props hold only primitives, so tag lists are JSON strings. Results are never stored in
 * the document; every reader queries them with their own access.
 */
export const pageListConfig = {
  type: "pageList",
  content: "none",
  propSchema: {
    mode: { default: "recent", values: MODES },
    tagIds: { default: "[]" },
    excludeTagIds: { default: "[]" },
    match: { default: "any", values: MATCHES },
    scope: { default: "space", values: SCOPES },
    sort: { default: "updated", values: SORTS },
    limit: { default: PAGE_LIST_DEFAULT_LIMIT },
    heading: { default: "" },
    showSpace: { default: false },
  },
} as const;

export type PageListConfig = {
  mode: (typeof MODES)[number];
  tagIds: string[];
  excludeTagIds: string[];
  match: (typeof MATCHES)[number];
  scope: (typeof SCOPES)[number];
  sort: (typeof SORTS)[number];
  limit: number;
  heading: string;
  showSpace: boolean;
};

export type PageListItem = {
  id: string;
  title: string;
  icon: string | null;
  kind: string;
  spaceId: string;
  spaceName: string;
  updatedAt: number;
  updatedByName: string | null;
};

function tagList(value: unknown): string[] | null {
  let parsed: unknown = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(parsed) || parsed.length > PAGE_LIST_MAX_TAGS) return null;
  if (!parsed.every((id): id is string => typeof id === "string" && UUID.test(id))) return null;
  return [...new Set(parsed.map((id) => id.toLowerCase()))];
}

function oneOf<T extends string>(values: readonly T[], value: unknown, fallback: T): T | null {
  if (value === undefined) return fallback;
  return values.includes(value as T) ? (value as T) : null;
}

/**
 * Reads stored or requested props. Null means a condition could not be read; callers must then
 * match nothing rather than guess, because dropping a filter would widen the list.
 */
export function parsePageListConfig(value: unknown): PageListConfig | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const props = value as Record<string, unknown>;
  const mode = oneOf(MODES, props.mode, "recent");
  const match = oneOf(MATCHES, props.match, "any");
  const scope = oneOf(SCOPES, props.scope, "space");
  const sort = oneOf(SORTS, props.sort, "updated");
  const tagIds = tagList(props.tagIds ?? "[]");
  const excludeTagIds = tagList(props.excludeTagIds ?? "[]");
  const limit = props.limit ?? PAGE_LIST_DEFAULT_LIMIT;
  const heading = props.heading ?? "";
  const showSpace = props.showSpace ?? false;
  if (!mode || !match || !scope || !sort || !tagIds || !excludeTagIds) return null;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > PAGE_LIST_MAX_LIMIT) return null;
  if (typeof heading !== "string" || heading.length > PAGE_LIST_MAX_HEADING || typeof showSpace !== "boolean")
    return null;
  return { mode, tagIds, excludeTagIds, match, scope, sort, limit, heading, showSpace };
}

export function pageListHeading(config: Pick<PageListConfig, "mode" | "heading"> | null) {
  if (config?.heading.trim()) return config.heading.trim();
  return config?.mode === "tags" ? "Pages by tag" : "Recently updated";
}

/** Exports, shares and search see only the heading; the listed pages depend on who reads. */
export function pageListNodeHeading(node: ProseMirrorJson) {
  return pageListHeading(parsePageListConfig(node.attrs ?? {}));
}
