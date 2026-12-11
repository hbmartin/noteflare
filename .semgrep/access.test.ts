declare const env: any;
declare const id: string;
declare function pageStateSql(options?: unknown): string;
declare function spaceVisibleSql(role?: string): string;

// `semgrep test` ignores nosemgrep comments, so the opt-out forms are exercised by `pnpm check:access`
// against the Worker source instead of here.
export async function examples() {
  // ruleid: page-visibility-inline
  await env.DB.prepare("SELECT id FROM pages WHERE id = ? AND import_job_id IS NULL").bind(id).first();

  // ruleid: page-visibility-inline
  const staged = `SELECT p.id FROM pages p WHERE p.archived_at IS NULL AND p.import_job_id IS NULL`;

  // ruleid: page-visibility-inline
  const condition = "(wm.role='owner' OR space.visibility='workspace' OR grant.user_id IS NOT NULL)";

  // ruleid: page-visibility-inline
  const spaced = `(? = 'owner' OR s.visibility = 'workspace' OR sm.user_id IS NOT NULL)`;

  // ruleid: page-visibility-inline
  const lowercase = "select id from pages where import_job_id is null";

  // ruleid: page-visibility-inline
  const unqualified = "select id from spaces where (visibility = 'workspace')";

  // ok: page-visibility-inline
  await env.DB.prepare(`SELECT p.* FROM pages p WHERE p.id = ? AND ${pageStateSql()} AND ${spaceVisibleSql()}`).run();

  // ok: page-visibility-inline
  await env.DB.prepare("SELECT id FROM pages WHERE import_job_id = ?").bind(id).all();

  // ok: page-visibility-inline
  await env.DB.prepare("SELECT id FROM pages WHERE import_job_id IS NOT NULL").all();

  // ok: page-visibility-inline
  await env.DB.prepare("UPDATE spaces SET visibility = 'workspace' WHERE id = ?").bind(id).run();

  return [staged, condition, spaced, lowercase, unqualified];
}
