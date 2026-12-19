import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it, expect } from "vitest";
import { checkpoint, phases, rehearse, writers } from "./restore-rehearsal.mjs";

function evidence(path) {
  const target = path === "copy" ? "copy" : "original";
  const worker = (name) => ({
    name,
    release: "release",
    deployed: "release",
    d1_databases: [{ binding: "DB", database_id: target }],
  });
  return {
    version: 1,
    id: "drill",
    path,
    source: "original",
    target,
    release: "release",
    liveEvidence: "export-1",
    inventory: "inventory-1",
    floor: 50,
    d1Changed: true,
    workers: { app: worker("app"), public: worker("public") },
    before: Object.fromEntries(writers.map((key) => [key, key === "cron" ? "paused" : "running"])),
    pausedByRun: writers.filter((key) => key !== "cron"),
    results: Object.fromEntries(phases.map((phase) => [phase, "evidence-" + phase])),
  };
}

function seed(file, mode, restored) {
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA journal_mode=MEMORY");
    for (const name of readdirSync("migrations")
      .filter((fileName) => fileName.endsWith(".sql"))
      .sort())
      db.exec(readFileSync(join("migrations", name), "utf8"));
    db.exec(`INSERT INTO user(id,name,email,createdAt,updatedAt) VALUES('u','User','test@example.com',1,1);
 INSERT INTO workspaces(id,name,created_at) VALUES('w','Test',1);
 INSERT INTO spaces(id,workspace_id,name,slug,position,created_at,updated_at) VALUES('s','w','Test','test','a0',1,1);
 INSERT INTO pages(id,workspace_id,space_id,position,kind,created_by,created_at,updated_at,revision) VALUES
 ('p','w','s','a0','document','u',1,1,50),('t','w','s','a1','table','u',1,1,2);
 INSERT INTO attachments(id,page_id,workspace_id,r2_key,name,mime,size,created_by,created_at,content_sha256)
 VALUES('a','p','w','file','file','text/plain',3,'u',1,'digest');`);
    db.prepare("INSERT OR REPLACE INTO table_authority(page_id,state,generation) VALUES ('t',?,2)").run(mode);
    if (restored) {
      db.exec("CREATE TABLE restore_revision_floor(revision INTEGER); INSERT INTO restore_revision_floor VALUES(50)");
      db.exec(readFileSync("scripts/realtime-after-d1-restore.sql", "utf8"));
    }
  } finally {
    db.close();
  }
}

describe("offline recovery", () => {
  it.each(["rewind", "copy"])("resumes each interrupted %s boundary and never reopens ingress", (path) => {
    const run = evidence(path);
    for (const [i, phase] of phases.entries()) {
      const partial = {
        ...run,
        d1Changed: i >= phases.indexOf("restoreD1"),
        results: Object.fromEntries(Object.entries(run.results).slice(0, i)),
      };
      const result = checkpoint(partial);
      expect(result.next).toBe(phase);
      expect(result.failures).toContain("missing:" + phase);
      expect(result.direction).toBe(partial.d1Changed ? "recover-forward" : "cancellation-possible");
      expect(result.resume).not.toContain("cron");
    }
    run.workers.public.deployed = "old";
    expect(checkpoint(run).failures).toContain("public-release");
    run.workers.public = evidence(path).workers.public;
    expect(checkpoint(run).failures).toEqual([]);
    run.workers.app.d1_databases[0].database_id = "unknown";
    run.pausedByRun.push("cron");
    expect(checkpoint(run).failures).toEqual(expect.arrayContaining(["pause-ownership", "app-binding"]));
  });
  it.each(["copy", "rewind"].flatMap((path) => ["d1", "do", "seeding", "repairing"].map((mode) => ({ path, mode }))))(
    "checks $path / $mode against migrated SQLite copies",
    async ({ mode, path }) => {
      const dir = mkdtempSync(join(tmpdir(), "noteflare-rehearsal-"));
      const live = join(dir, "live.db"),
        restored = join(dir, "restored.db");
      try {
        seed(live, mode, false);
        seed(restored, mode, true);
        const inventory = { id: "inventory-1", runId: "drill", objects: [{ key: "file", size: 3, sha256: "digest" }] };
        const original = [live, restored].map((file) => readFileSync(file));
        const result = await rehearse(evidence(path), live, restored, inventory);
        expect(result.failures).toEqual(["d1", "do"].includes(mode) ? [] : ["table-authority"]);
        expect(result.traffic).toBe("closed");
        expect([live, restored].every((file, index) => original[index].equals(readFileSync(file)))).toBe(true);
        if (mode !== "d1") return;
        await expect(rehearse(evidence(path), live, restored, { ...inventory, runId: "different" })).rejects.toThrow(
          "Mismatched inventory",
        );
        expect(
          (
            await rehearse(evidence(path), live, restored, {
              ...inventory,
              objects: [{ key: "file", size: 3, sha256: "changed" }],
            })
          ).failures,
        ).toContain("object-evidence");
        const db = new DatabaseSync(live);
        db.exec(
          "UPDATE pages SET content_epoch=2,archived_at=2 WHERE id='p'; UPDATE user SET email='private@example.org'",
        );
        db.close();
        const blocked = await rehearse({ ...evidence(path), floor: 0 }, live, restored, { ...inventory, objects: [] });
        expect(blocked.failures).toEqual(
          expect.arrayContaining(["access-or-epoch", "revision-floor", "object-evidence"]),
        );
        expect(blocked.changes).toBeGreaterThan(0);
        expect(blocked.reviews).toBeGreaterThan(0);
        expect(JSON.stringify(blocked)).not.toContain("private@example.org");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
