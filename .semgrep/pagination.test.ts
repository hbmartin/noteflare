declare const env: any;
declare const order: string[];

// `semgrep test` ignores nosemgrep comments, so the opt-out form is exercised by `pnpm check:pagination`
// against the Worker source instead of here.
export async function examples() {
  // ruleid: offset-page-without-unique-order
  await env.DB.prepare("SELECT * FROM notifications ORDER BY created_at DESC LIMIT ? OFFSET ?").all();

  // ruleid: offset-page-without-unique-order
  const titleOnly = `SELECT id FROM pages WHERE workspace_id = ? ORDER BY title
    LIMIT ? OFFSET ?`;

  // ruleid: offset-page-without-unique-order
  const lowercase = "select id from pages order by updated_at desc limit ? offset ?";

  // ok: offset-page-without-unique-order
  await env.DB.prepare("SELECT * FROM notifications ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?").all();

  // ok: offset-page-without-unique-order
  const qualified = `SELECT r.id FROM table_rows r ORDER BY r.position, r.id LIMIT ? OFFSET ?`;

  // A unique key under another name needs an explained opt-out, since the rule cannot know it is unique.
  // ruleid: offset-page-without-unique-order
  const pair = "SELECT c.user_id FROM contributors c ORDER BY c.last_edit_at DESC, c.user_id LIMIT ? OFFSET ?";

  // ruleid: offset-page-without-unique-order
  const literal = "SELECT id FROM pages ORDER BY title LIMIT 50 OFFSET 100";

  // ruleid: offset-page-without-unique-order
  const numberedOffset = "SELECT id FROM pages ORDER BY title LIMIT ?2 OFFSET ?3";

  // ok: offset-page-without-unique-order
  const literalWithId = "SELECT id FROM pages ORDER BY title, id LIMIT 50 OFFSET 100";

  // ruleid: offset-page-without-order
  const unordered = "SELECT id FROM pages WHERE workspace_id = ? LIMIT ? OFFSET ?";

  // ruleid: offset-page-without-order
  const unorderedLiteral = `SELECT id FROM pages
    WHERE workspace_id = ? LIMIT 20 OFFSET 40`;

  // ok: offset-page-without-order
  const orderedAfterSubquery =
    "SELECT id FROM pages WHERE id IN (SELECT page_id FROM tags) ORDER BY updated_at, id LIMIT ? OFFSET ?";

  // ok: offset-page-without-unique-order
  const dynamic = `SELECT r.* FROM rows r ORDER BY ${order.join(",")} LIMIT ? OFFSET ?`;

  // ok: offset-page-without-unique-order
  const firstOnly = "SELECT id FROM pages ORDER BY position DESC LIMIT 1";

  // ruleid: cursor-page-without-unique-key
  const timeOnly = "SELECT id FROM events WHERE (created_at,topic)>(?,?) ORDER BY created_at,topic LIMIT 200";

  // ruleid: cursor-page-without-unique-key
  const spaced = `SELECT id FROM grants WHERE (revoked_at IS NULL, created_at) < (?, ?) LIMIT 50`;

  // ok: cursor-page-without-unique-key
  const withId = "SELECT id FROM events WHERE (e.created_at,e.id)>(?,?) ORDER BY e.created_at,e.id LIMIT 200";

  // ok: cursor-page-without-unique-key
  const numbered = "SELECT id FROM topics WHERE (created_at,topic,id)>(?2,?3,?4) LIMIT 100";

  // ok: cursor-page-without-unique-key
  const descending = "SELECT id FROM tasks WHERE (bucket,due,-r.updated_at,r.id)>(?,?,?,?) LIMIT 51";

  return [
    titleOnly,
    lowercase,
    qualified,
    pair,
    literal,
    numberedOffset,
    literalWithId,
    unordered,
    unorderedLiteral,
    orderedAfterSubquery,
    dynamic,
    firstOnly,
    timeOnly,
    spaced,
    withId,
    numbered,
    descending,
  ];
}
