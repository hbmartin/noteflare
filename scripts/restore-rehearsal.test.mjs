import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeAll, describe, it, expect, onTestFinished } from "vitest";
import { checkpoint, compareObjects, phases, rehearse, writers } from "./restore-rehearsal.mjs";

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

function edit(file, write) {
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA journal_mode=MEMORY; PRAGMA synchronous=OFF");
    write(db);
  } finally {
    db.close();
  }
}

// Migrate once. Each case gets two independent files to exercise real read-only exports.
let template;
beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), "noteflare-template-"));
  template = join(dir, "template.db");
  edit(":memory:", (db) => {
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
    db.prepare("VACUUM INTO ?").run(template);
  });
  return () => rmSync(dir, { recursive: true, force: true });
}, 60_000);

function copies(mode = "d1") {
  const dir = mkdtempSync(join(tmpdir(), "noteflare-rehearsal-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const live = join(dir, "live.db"),
    restored = join(dir, "restored.db");
  copyFileSync(template, live);
  edit(live, (db) => {
    db.prepare("INSERT OR REPLACE INTO table_authority(page_id,state,generation) VALUES ('t',?,2)").run(mode);
  });
  copyFileSync(live, restored);
  edit(restored, (db) => {
    db.exec("CREATE TABLE restore_revision_floor(revision INTEGER); INSERT INTO restore_revision_floor VALUES(50)");
    db.exec(readFileSync("scripts/realtime-after-d1-restore.sql", "utf8"));
  });
  const inventory = { id: "inventory-1", runId: "drill", objects: [{ key: "file", size: 3, sha256: "digest" }] };
  return { live, restored, inventory };
}

describe("offline recovery", () => {
  it.each(["rewind", "copy"])("resumes each interrupted %s boundary and never reopens ingress", (path) => {
    const run = evidence(path);
    for (const [i, phase] of phases.entries()) {
      const partial = {
        ...run,
        workers: structuredClone(run.workers),
        d1Changed: i >= phases.indexOf("restoreD1"),
        results: Object.fromEntries(Object.entries(run.results).slice(0, i)),
      };
      for (const [role, deployment] of [
        ["app", "deployApp"],
        ["public", "deployPublic"],
      ]) {
        if (!partial.results[deployment]) {
          partial.workers[role].d1_databases[0].database_id = run.source;
          partial.workers[role].deployed = null;
        }
      }
      const result = checkpoint(partial);
      expect(result.next).toBe(phase);
      expect(result.failures).toEqual(["missing:" + phase]);
      expect(result.direction).toBe(partial.d1Changed ? "recover-forward" : "cancellation-possible");
      expect(result.resume).toEqual(["queues", "workflows", "releaseAutomation", "maintenance"]);
      expect(result.reviewIngress).toEqual(["appIngress", "publicIngress"]);
      expect(result.traffic).toBe(partial.results.closeIngress ? "closed" : "unverified");
    }
    run.workers.public.deployed = "old";
    expect(checkpoint(run).failures).toContain("public-release");
    run.workers.public = evidence(path).workers.public;
    expect(checkpoint(run).failures).toEqual([]);
    run.workers.app.d1_databases[0].database_id = "unknown";
    run.pausedByRun.push("cron");
    expect(checkpoint(run).failures).toEqual(expect.arrayContaining(["pause-ownership", "app-binding"]));
  });
  it("keeps previously paused ingress out of review and requires evidence for running origins", () => {
    const run = evidence("copy");
    run.before.publicIngress = "paused";
    run.pausedByRun = run.pausedByRun.filter((writer) => writer !== "publicIngress");
    expect(checkpoint(run)).toMatchObject({ failures: [], reviewIngress: ["appIngress"] });
    run.before.publicIngress = "running";
    expect(checkpoint(run)).toMatchObject({
      traffic: "unverified",
      failures: expect.arrayContaining(["ingress-active"]),
    });
  });
  it("checks temporary and final copy bindings independently of migration configuration", () => {
    const run = evidence("copy");
    const { app, public: publicWorker } = run.workers;
    run.results = Object.fromEntries(Object.entries(run.results).slice(0, phases.indexOf("deployApp")));
    app.deployed = null;
    publicWorker.deployed = null;
    publicWorker.d1_databases[0].database_id = run.source;
    expect(checkpoint(run).failures).toContain("app-binding");
    app.temporaryDeployment = "verified-previous-app-on-copy";
    expect(checkpoint(run).failures).toEqual(["missing:deployApp"]);
    run.results.deployApp = "app-on-copy";
    app.deployed = run.release;
    expect(checkpoint(run).failures).toEqual(["missing:deployPublic"]);
    publicWorker.d1_databases[0].database_id = "unreviewed";
    expect(checkpoint(run).failures).toContain("public-binding");
    run.results.deployPublic = "public-on-copy";
    publicWorker.deployed = run.release;
    publicWorker.d1_databases[0].database_id = run.source;
    expect(checkpoint(run).failures).toContain("public-binding");
    publicWorker.d1_databases[0].database_id = run.target;
    expect(checkpoint(run).failures).toEqual(["missing:verifyDeliveryHolds"]);
    publicWorker.temporaryDeployment = "unexpected";
    expect(checkpoint(run).failures).toContain("public-temporary-deployment");
  });
  it.each(["space", "parent"])(
    "only closes a missing %s review with an archive and page-specific evidence",
    async (missing) => {
      const { live, restored, inventory } = copies();
      const run = evidence("rewind");
      const verify = () => rehearse(run, live, restored, inventory);
      edit(live, (db) =>
        db.exec(
          missing === "space"
            ? `INSERT INTO spaces(id,workspace_id,name,slug,position,created_at,updated_at) VALUES('s2','w','New','new','a1',1,1);
         UPDATE pages SET space_id='s2' WHERE id='p'`
            : `INSERT INTO pages(id,workspace_id,space_id,position,kind,created_by,created_at,updated_at) VALUES('parent','w','s','a2','document','u',1,1);
         UPDATE pages SET parent_id='parent' WHERE id='p'`,
        ),
      );
      run.archivedPlacements = { p: "owners-notified" };
      expect((await verify()).failures).toContain("access-or-epoch");
      edit(restored, (db) => db.exec("UPDATE pages SET archived_at=2 WHERE id='p'"));
      run.archivedPlacements = { t: "different-page" };
      expect((await verify()).failures).toContain("access-or-epoch");
      run.archivedPlacements = { p: "owners-notified" };
      expect(await verify()).toMatchObject({ ok: true, reviews: 0, confirmedArchives: 1 });
      edit(restored, (db) => db.exec("UPDATE pages SET content_epoch=2 WHERE id='p'"));
      expect(await verify()).toMatchObject({ failures: ["access-or-epoch"], reviews: 1, confirmedArchives: 1 });
      edit(live, (db) => db.exec("UPDATE pages SET content_epoch=2,space_id='s',parent_id=NULL WHERE id='p'"));
      expect(await verify()).toMatchObject({ failures: ["access-or-epoch"], reviews: 1, confirmedArchives: 0 });
    },
  );
  it.each(["document", "diagram"])("requires consistent %s snapshot, projection and index sequences", async (kind) => {
    const { live, restored, inventory } = copies();
    const run = evidence(kind === "diagram" ? "copy" : "rewind");
    edit(live, (db) => db.prepare("UPDATE pages SET kind=? WHERE id='p'").run(kind));
    const prefix = kind + "s/p/epochs/1/";
    const snapshot = { key: prefix + "current.bin", size: 5, sequence: 9 };
    const projection = { key: prefix + "projections/9.json", size: 4, sha256: "projection" };
    edit(restored, (db) => {
      const check = () => compareObjects(db, inventory.objects);
      db.prepare("UPDATE pages SET kind=? WHERE id='p'").run(kind);
      expect(check()).toMatchObject({ roomChecks: 0, mismatches: 0 });
      inventory.objects.push(snapshot);
      expect(check().mismatches).toBe(1);
      db.exec("UPDATE pages SET indexed_seq=9 WHERE id='p'");
      expect(check().mismatches).toBe(1);
      inventory.objects.push(projection);
      if (kind === "document") {
        db.prepare("INSERT INTO document_projections VALUES('p',1,9,1,?,'projection',4,1)").run(projection.key);
      } else {
        const thumbnail = { key: prefix + "thumbnails/9.png", size: 7, sha256: "thumbnail" };
        inventory.objects.push(thumbnail);
        db.prepare("INSERT INTO diagram_projections VALUES('p',1,9,1,?,'projection',4,?,'thumbnail',7,1)").run(
          projection.key,
          thumbnail.key,
        );
      }
      expect(check()).toMatchObject({ roomChecks: 1, mismatches: 0 });
      for (const value of [10, undefined, "9"]) {
        snapshot.sequence = value;
        expect(check().mismatches).toBe(1);
      }
      snapshot.sequence = 9;
      for (const missing of [snapshot, projection]) {
        const objects = inventory.objects.filter((item) => item !== missing);
        expect(compareObjects(db, objects).mismatches).toBe(1);
      }
      db.exec("UPDATE pages SET indexed_seq=8 WHERE id='p'");
      expect(check().mismatches).toBe(1);
      db.exec(`UPDATE pages SET indexed_seq=9 WHERE id='p'; UPDATE ${kind}_projections SET content_epoch=2`);
      expect(check().mismatches).toBe(1);
      const other = kind === "diagram" ? "document" : "diagram";
      db.exec(`UPDATE ${kind}_projections SET content_epoch=1`);
      db.prepare("UPDATE pages SET kind=? WHERE id='p'").run(other);
      snapshot.key = other + "s/p/epochs/1/current.bin";
      expect(check().mismatches).toBe(1);
      snapshot.key = prefix + "current.bin";
      db.prepare("UPDATE pages SET kind=? WHERE id='p'").run(kind);
    });
    expect((await rehearse(run, live, restored, inventory)).ok).toBe(true);
    snapshot.sequence = 5;
    expect(await rehearse(run, live, restored, inventory)).toMatchObject({
      ok: false,
      failures: ["object-evidence"],
      objects: { mismatches: 1 },
    });
  });
  it.each(["copy", "rewind"].flatMap((path) => ["d1", "do", "seeding", "repairing"].map((mode) => ({ path, mode }))))(
    "checks $path / $mode against migrated SQLite copies",
    async ({ mode, path }) => {
      const { live, restored, inventory } = copies(mode);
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
    },
  );
});
