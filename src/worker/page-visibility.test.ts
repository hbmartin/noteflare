import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { memberPageVisibleSql, pageStateSql, spaceEditableSql, spaceVisibleSql } from "./page-visibility";

function database() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE spaces (id TEXT PRIMARY KEY, visibility TEXT NOT NULL);
    CREATE TABLE space_members (space_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL);
    CREATE TABLE pages (id TEXT PRIMARY KEY, space_id TEXT NOT NULL, import_job_id TEXT, archived_at INTEGER,
      is_template INTEGER NOT NULL DEFAULT 0);
    INSERT INTO spaces VALUES ('open', 'workspace'), ('closed', 'private'), ('granted', 'private'), ('read', 'private');
    INSERT INTO space_members VALUES ('granted', 'u', 'editor'), ('read', 'u', 'viewer');
    INSERT INTO pages (id, space_id, import_job_id, archived_at, is_template) VALUES
      ('live', 'open', NULL, NULL, 0),
      ('staged', 'open', 'job', NULL, 0),
      ('archived', 'open', NULL, 1, 0),
      ('template', 'open', NULL, NULL, 1),
      ('private', 'closed', NULL, NULL, 0),
      ('shared', 'granted', NULL, NULL, 0),
      ('read-only', 'read', NULL, NULL, 0);
  `);
  return db;
}

function visiblePages(db: DatabaseSync, condition: string, ...binds: string[]) {
  const rows = db
    .prepare(
      `SELECT p.id FROM pages p JOIN spaces s ON s.id = p.space_id
        LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = 'u'
       WHERE ${condition} ORDER BY p.id`,
    )
    .all(...binds) as Array<{ id: string }>;
  return rows.map((row) => row.id);
}

describe("page visibility helpers", () => {
  it("never shows a staged import, and hides archived pages unless asked", () => {
    const db = database();
    expect(visiblePages(db, pageStateSql())).toEqual(["live", "private", "read-only", "shared", "template"]);
    expect(visiblePages(db, pageStateSql({ archived: "include" }))).toContain("archived");
    expect(visiblePages(db, pageStateSql({ archived: "include" }))).not.toContain("staged");
  });

  it("selects templates on request", () => {
    const db = database();
    expect(visiblePages(db, pageStateSql({ templates: "exclude" }))).not.toContain("template");
    expect(visiblePages(db, pageStateSql({ templates: "only" }))).toEqual(["template"]);
  });

  it("shows members workspace spaces and their grants, and owners everything", () => {
    const db = database();
    expect(visiblePages(db, memberPageVisibleSql({ templates: "exclude" }), "editor")).toEqual([
      "live",
      "read-only",
      "shared",
    ]);
    expect(visiblePages(db, memberPageVisibleSql({ templates: "exclude" }), "owner")).toEqual([
      "live",
      "private",
      "read-only",
      "shared",
    ]);
  });

  it("lets members edit only where neither their role nor their grant is viewer", () => {
    const db = database();
    expect(
      visiblePages(db, `${pageStateSql({ templates: "exclude" })} AND ${spaceEditableSql("?")}`, "editor", "editor"),
    ).toEqual(["live", "shared"]);
    expect(
      visiblePages(db, `${pageStateSql({ templates: "exclude" })} AND ${spaceEditableSql("?")}`, "viewer", "viewer"),
    ).toEqual([]);
  });

  it("writes unaliased columns and custom aliases", () => {
    expect(pageStateSql({ page: "" })).toBe("import_job_id IS NULL AND archived_at IS NULL");
    expect(pageStateSql({ page: "source", archived: "include", templates: "exclude" })).toBe(
      "source.import_job_id IS NULL AND source.is_template = 0",
    );
    expect(spaceVisibleSql("wm.role", { space: "sp", grant: "g" })).toBe(
      "(wm.role = 'owner' OR sp.visibility = 'workspace' OR g.user_id IS NOT NULL)",
    );
    expect(spaceVisibleSql("?", { grantCondition: "EXISTS(SELECT 1)" })).toBe(
      "(? = 'owner' OR s.visibility = 'workspace' OR EXISTS(SELECT 1))",
    );
  });
});

describe("page visibility opt-outs", () => {
  it("give a reason for every query that keeps its own visibility SQL", () => {
    const directory = join(process.cwd(), "src/worker");
    const missing = readdirSync(directory)
      .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
      .flatMap((name) =>
        readFileSync(join(directory, name), "utf8")
          .split("\n")
          .flatMap((line, index) =>
            /nosemgrep:\s*page-visibility-inline\b/.test(line) &&
            !/nosemgrep:\s*page-visibility-inline\s+--\s+\S/.test(line)
              ? [`${name}:${index + 1}`]
              : [],
          ),
      );
    expect(missing).toEqual([]);
  });
});
