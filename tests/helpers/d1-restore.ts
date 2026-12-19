import { env } from "cloudflare:test";
import restoreSql from "../../scripts/realtime-after-d1-restore.sql?raw";

/** The highest page revision D1 has, which the runbook records before a restore. */
export async function pageRevisionHighWater() {
  return (await env.DB.prepare("SELECT coalesce(max(revision),0) revision FROM pages").first<{ revision: number }>())!
    .revision;
}

/**
 * Runs the runbook's post-restore file as written, one statement at a time. Before it, records `floor` the way the
 * runbook does, by default D1's current high-water mark; null records nothing.
 */
export async function runRestoreStep(floor: number | null | "current" = "current") {
  if (floor !== null) {
    const value = floor === "current" ? await pageRevisionHighWater() : floor;
    await env.DB.batch([
      env.DB.prepare("CREATE TABLE restore_revision_floor(revision INTEGER NOT NULL)"),
      env.DB.prepare("INSERT INTO restore_revision_floor VALUES(?)").bind(value),
    ]);
  }
  const statements = restoreSql
    .split("\n")
    .filter((line) => !line.startsWith("--"))
    .join("\n")
    .split(/;[ \t]*$/m)
    .map((statement) => statement.trim())
    .filter(Boolean);
  for (const statement of statements) await env.DB.prepare(statement).run();
}
