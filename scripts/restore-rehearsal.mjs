import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { metadataIntegrityCheck } from "./integrity.mjs";
import { planRestoreData, restoreColumnSql, restoreForeignKeySql } from "./d1-restore-data.mjs";
import { reviewedDatabase } from "./platform-config.mjs";

const sql = (name) => readFileSync(new URL(`./restore-${name}-v1.sql`, import.meta.url), "utf8");
const ingress = ["appIngress", "publicIngress"];
export const writers = [...ingress, "queues", "cron", "workflows", "releaseAutomation", "maintenance"];
export const phases = [
  "capture",
  "closeIngress",
  "drain",
  "pauseWriters",
  "restoreD1",
  "migrate",
  "reconcileAccess",
  "verifyObjects",
  "advanceRevisions",
  "rebuildProjections",
  "deployApp",
  "deployPublic",
  "verifyDeliveryHolds",
  "resumeOwned",
  "reviewIngress",
];
const present = (x) => typeof x === "string" && x.trim().length > 0;

/** Evidence references are operator attestations. Never infer completion from
 * the existence of a copy, a successful deployment or a zero row count. */
export function checkpoint(run) {
  const failures = [];
  if (
    run.version !== 1 ||
    ![run.id, run.source, run.target, run.release, run.inventory, run.liveEvidence].every(present)
  )
    failures.push("missing-identity");
  if (!["rewind", "copy"].includes(run.path) || (run.path === "rewind") !== (run.source === run.target))
    failures.push("database-path");
  const owned = [];
  const paused = Array.isArray(run.pausedByRun) ? run.pausedByRun : [];
  for (const writer of writers) {
    const state = run.before?.[writer];
    if (!["running", "paused"].includes(state)) failures.push("missing-state:" + writer);
    if (state === "running" && paused.includes(writer)) owned.push(writer);
  }
  if (!Array.isArray(run.pausedByRun) || paused.length !== owned.length) failures.push("pause-ownership");
  const results = run.results ?? {};
  const next = phases.find((phase) => !present(results[phase]));
  const index = next ? phases.indexOf(next) : phases.length;
  if (next && phases.slice(index + 1).some((phase) => present(results[phase]))) failures.push("out-of-order");
  const stopped = (writer) => run.before?.[writer] === "paused" || owned.includes(writer);
  const closed = present(results.closeIngress) && ingress.every(stopped);
  if (present(results.closeIngress) && !closed) failures.push("ingress-active");
  if (present(results.pauseWriters) && !writers.every(stopped)) failures.push("writers-active");
  for (const [role, phase] of [
    ["app", "deployApp"],
    ["public", "deployPublic"],
  ]) {
    const worker = run.workers?.[role];
    try {
      const deployed = present(results[phase]);
      // The copy runbook can point the old app release at the new DB temporarily
      // after migration. Changing the local migration config alone proves nothing.
      const temporary = present(worker.temporaryDeployment);
      if (temporary && (run.path !== "copy" || role !== "app" || !present(results.migrate)))
        failures.push(role + "-temporary-deployment");
      reviewedDatabase(worker, deployed || temporary ? run.target : run.source);
      if (!present(worker.name) || worker.release !== run.release || (deployed && worker.deployed !== run.release))
        failures.push(role + "-release");
    } catch {
      failures.push(role + "-binding");
    }
  }
  if (run.workers?.app?.name === run.workers?.public?.name) failures.push("worker-identity");
  const changed = run.d1Changed !== false || present(results.restoreD1);
  if (typeof run.d1Changed !== "boolean" || (run.d1Changed === false && present(results.restoreD1)))
    failures.push("unknown-d1-state");
  if (next) failures.push("missing:" + next);
  return {
    next: next ?? "operatorReview",
    direction: changed ? "recover-forward" : "cancellation-possible",
    resume: owned.filter((writer) => !ingress.includes(writer)),
    reviewIngress: owned.filter((writer) => ingress.includes(writer)),
    traffic: closed ? "closed" : "unverified",
    failures,
  };
}

export function compareObjects(db, inventory) {
  const entries = new Map();
  for (const item of inventory) {
    if (!present(item.key) || entries.has(item.key) || !Number.isSafeInteger(item.size) || item.size < 0)
      throw new Error("Invalid or duplicate inventory entry");
    entries.set(item.key, item);
  }
  // Count an object once even if both its manifest and room checks fail.
  const mismatches = new Set();
  let references = 0,
    roomChecks = 0;
  for (const { r2_key: key, size, content_sha256: hash } of db.prepare(sql("r2-manifest")).iterate()) {
    references++;
    const item = entries.get(key);
    if (!item || (size !== null && size !== item.size) || (hash !== null && hash !== item.sha256)) mismatches.add(key);
  }
  // A projection's object key points to JSON. Match the room-owned binary
  // against its page instead, including empty pages with an unexpected snapshot.
  const rooms = db.prepare(`WITH projections AS (
    SELECT 'document' kind, page_id, content_epoch, sequence FROM document_projections
    UNION ALL SELECT 'diagram', page_id, content_epoch, sequence FROM diagram_projections
  )
  SELECT format('%s/%s/epochs/%d/current.bin', iif(p.kind = 'diagram', 'diagrams', 'documents'), p.id, p.content_epoch) key,
         p.indexed_seq, x.sequence, x.kind = p.kind AND x.content_epoch = p.content_epoch AS current
    FROM pages p LEFT JOIN projections x ON p.id = x.page_id
   WHERE p.kind IN ('document','diagram')`);
  for (const { key, indexed_seq, sequence, current } of rooms.iterate()) {
    const item = entries.get(key);
    if (!item && sequence === null && indexed_seq === 0) continue;
    roomChecks++;
    if (
      !current ||
      !Number.isSafeInteger(sequence) ||
      sequence < 0 ||
      sequence !== indexed_seq ||
      sequence !== item?.sequence
    )
      mismatches.add(key);
  }
  return { references, mismatches: mismatches.size, roomChecks };
}

export async function rehearse(run, live, restored, inventory) {
  const plan = checkpoint(run);
  if (inventory.runId !== run.id || inventory.id !== run.inventory || !Array.isArray(inventory.objects))
    throw new Error("Mismatched inventory");
  const source = statSync(live),
    target = statSync(restored);
  if (!source.isFile() || !target.isFile() || (source.dev === target.dev && source.ino === target.ino))
    throw new Error("Two distinct local exports are required");
  const db = new DatabaseSync(restored, { readOnly: true });
  try {
    db.prepare("ATTACH DATABASE ? AS live").run(pathToFileURL(live).href + "?mode=ro");
    const statements = sql("reconcile")
      .trim()
      .split(/;\s*\n/);
    if (statements.shift() !== "ATTACH 'live.db' AS live") throw new Error("Unknown reconciliation format");
    const archivedPlacement = "-- review: archived placement ";
    const evidence = run.archivedPlacements;
    let changes = 0,
      confirmedArchives = 0,
      reviews = 0;
    for (const statement of statements) {
      if (statement.startsWith("CREATE TEMP VIEW ")) {
        db.exec(statement);
        continue;
      }
      db.exec("PRAGMA query_only=ON");
      // Generated reconciliation statements may contain private values. Never run or print them.
      for (const row of db.prepare(statement).iterate()) {
        const line = Object.values(row)[0];
        if (line.startsWith(archivedPlacement)) {
          // Only the query can identify an already archived page whose live
          // destination is missing. Evidence must cover this specific page.
          const { page } = JSON.parse(line.slice(archivedPlacement.length));
          if (evidence && typeof evidence === "object" && !Array.isArray(evidence) && present(evidence[page])) {
            confirmedArchives++;
            continue;
          }
        }
        if (line.startsWith("-- review")) reviews++;
        else changes++;
      }
    }
    if (changes || reviews) plan.failures.push("access-or-epoch");
    const integrity = await metadataIntegrityCheck((query) => db.prepare(query).all());
    if (db.prepare("PRAGMA main.foreign_key_check").get() || db.prepare("PRAGMA live.foreign_key_check").get())
      plan.failures.push("foreign-keys");
    if (
      !db.prepare("SELECT 1 FROM workspaces LIMIT 1").get() ||
      !db.prepare("SELECT 1 FROM live.workspaces LIMIT 1").get()
    )
      plan.failures.push("empty-workspace-export");
    if (!integrity.ok || !integrity.complete) plan.failures.push("metadata");
    const query = (statement) => db.prepare(statement).all();
    const floor = db.prepare("SELECT coalesce(max(revision),0) revision FROM live.pages").get().revision;
    if (
      !Number.isSafeInteger(run.floor) ||
      run.floor < floor ||
      db.prepare("SELECT 1 FROM pages WHERE revision<=? LIMIT 1").get(run.floor ?? -1)
    )
      plan.failures.push("revision-floor");
    if (
      db
        .prepare(`SELECT 1 FROM workspaces w LEFT JOIN live.realtime_revocations l ON w.id=l.workspace_id
    LEFT JOIN realtime_revocations r ON w.id=r.workspace_id WHERE r.workspace_revision IS NULL OR r.workspace_revision<=coalesce(l.revision,0) LIMIT 1`)
        .get()
    )
      plan.failures.push("live-access-floor");
    const tables = query(
      `SELECT coalesce(a.state,'d1') mode, count(*) count FROM pages p LEFT JOIN table_authority a ON p.id=a.page_id WHERE p.kind='table' GROUP BY 1`,
    );
    if (
      tables.some((t) => !["d1", "do"].includes(t.mode)) ||
      db
        .prepare(`SELECT 1 FROM pages p LEFT JOIN table_authority a ON p.id=a.page_id
    LEFT JOIN live.table_authority l ON p.id=l.page_id WHERE p.kind='table' AND
    (coalesce(a.state,'d1')<>coalesce(l.state,'d1') OR (a.state='do' AND a.generation IS NOT l.generation)) LIMIT 1`)
        .get()
    )
      plan.failures.push("table-authority");
    const objects = compareObjects(db, inventory.objects);
    if (objects.mismatches) plan.failures.push("object-evidence");
    const replayTables =
      run.path === "copy"
        ? planRestoreData(
            query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").map(
              (row) => row.name,
            ),
            query(restoreColumnSql),
            query(restoreForeignKeySql),
          ).size
        : null;
    return {
      version: 1,
      id: run.id,
      path: run.path,
      source: run.source,
      target: run.target,
      release: run.release,
      liveEvidence: run.liveEvidence,
      inventory: run.inventory,
      workers: Object.fromEntries(
        ["app", "public"].map((role) => [
          role,
          { name: run.workers?.[role]?.name, deployed: run.workers?.[role]?.deployed },
        ]),
      ),
      results: Object.fromEntries(
        phases.filter((phase) => present(run.results?.[phase])).map((phase) => [phase, run.results[phase]]),
      ),
      before: run.before,
      ...plan,
      changes,
      confirmedArchives,
      reviews,
      floor,
      tables,
      objects,
      replayTables,
      checkedPages: integrity.checkedPages,
      ok: plan.failures.length === 0,
    };
  } finally {
    db.close();
  }
}

const read = (file) => JSON.parse(readFileSync(resolve(file), "utf8"));

if (import.meta.main) {
  const [runPath, live, restored, objectPath] = process.argv.slice(2);
  try {
    const report = await rehearse(read(runPath), live, restored, read(objectPath));
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) process.exitCode = 1;
  } catch {
    console.error(
      "Rehearsal blocked. Check the evidence, inventory and both migrated local exports. Traffic must stay closed.",
    );
    process.exitCode = 1;
  }
}
