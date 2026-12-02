import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { createServer } from "vite";
import { unstable_readConfig } from "wrangler";
import { createProcessManager, abortable, bounded } from "./capacity-process.mjs";
import { bootstrapTestOwner, requestCookies } from "./local-test-owner.mjs";

const root = resolve(import.meta.dirname, "..");
const localState = resolve(root, ".wrangler");
const wrangler = createRequire(import.meta.url).resolve("wrangler");
const host = "127.0.0.1";
const port = 4175;
const origin = `http://${host}:${port}`;
const bootstrapToken = "bombadil-local-bootstrap";

async function makeConfig(directory) {
  const existing = unstable_readConfig(
    { config: resolve(root, "wrangler.jsonc"), env: "notes-checks-e2e" },
    { hideWarnings: true },
  );
  const path = resolve(directory, "wrangler.jsonc");
  await writeFile(
    path,
    JSON.stringify({
      name: "noteflare-bombadil",
      main: existing.main,
      compatibility_date: existing.compatibility_date,
      compatibility_flags: existing.compatibility_flags,
      assets: existing.assets,
      version_metadata: existing.version_metadata,
      analytics_engine_datasets: existing.analytics_engine_datasets,
      d1_databases: existing.d1_databases.map((database) => ({
        ...database,
        migrations_dir: resolve(root, database.migrations_dir),
      })),
      r2_buckets: existing.r2_buckets,
      queues: existing.queues,
      ratelimits: existing.ratelimits,
      workflows: existing.workflows,
      durable_objects: existing.durable_objects,
      migrations: existing.migrations,
      vars: { ...existing.vars, BETTER_AUTH_URL: origin },
    }),
    { mode: 0o600 },
  );
  await writeFile(
    resolve(directory, ".dev.vars"),
    `BETTER_AUTH_SECRET=bombadil-test-secret-for-local-workspace-only\nBOOTSTRAP_TOKEN=${bootstrapToken}\nBETTER_AUTH_URL=${origin}\n`,
    { mode: 0o600 },
  );
  return path;
}

export async function closeBombadilFixture(directory, processes, server) {
  try {
    // If startup timed out while creating Vite, close it as soon as it resolves.
    const workerClosed = server?.then(
      (vite) => vite.close(),
      () => {},
    );
    const [browser, worker] = await Promise.allSettled([
      processes.stopAll(),
      bounded(workerClosed, 15_000, "bombadil_worker_shutdown_timeout"),
    ]);
    const failures = [];
    if (browser.status === "rejected") {
      failures.push(
        new Error(`Could not verify Bombadil process cleanup: ${browser.reason?.message ?? String(browser.reason)}`, {
          cause: browser.reason,
        }),
      );
    } else if (!browser.value) {
      failures.push(new Error("Could not verify Bombadil process cleanup."));
    }
    if (worker.status === "rejected") {
      failures.push(
        new Error(`Worker shutdown failed: ${worker.reason?.message ?? String(worker.reason)}`, {
          cause: worker.reason,
        }),
      );
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, failures.map(({ message }) => message).join("\n"));
    await bounded(rm(directory, { recursive: true, force: true }), 15_000, "bombadil_fixture_removal_timeout");
  } catch (error) {
    throw new Error(
      `Bombadil fixture cleanup failed:\n${error.message}\nFixture directory may remain at ${directory}.`,
      {
        cause: error,
      },
    );
  }
}

export async function withBombadilFixture(scenario, signal, runScenario) {
  await mkdir(localState, { recursive: true });
  const directory = await mkdtemp(resolve(localState, "bombadil-"));
  const processes = createProcessManager([]);
  const env = {
    NOTES_E2E: "1",
    NOTES_E2E_STATE: resolve(directory, "state"),
    NOTES_BOMBADIL_CONFIG: resolve(directory, "wrangler.jsonc"),
    NOTES_BOMBADIL_CACHE: resolve(directory, "vite"),
  };
  const previous = new Map(Object.keys(env).map((name) => [name, process.env[name]]));
  previous.set("CLOUDFLARE_ENV", process.env.CLOUDFLARE_ENV);
  previous.set("NOTES_DEPLOY_OVERRIDES", process.env.NOTES_DEPLOY_OVERRIDES);
  const setupDeadline = AbortSignal.timeout(180_000);
  const setup = AbortSignal.any([signal, setupDeadline]);
  let server;
  let outcome;
  let runError;
  try {
    const config = await abortable(makeConfig(directory), setup);
    await processes.run(
      "bombadil_migrations",
      process.execPath,
      [wrangler, "d1", "migrations", "apply", "DB", "--config", config, "--local", "--persist-to", env.NOTES_E2E_STATE],
      {
        cwd: root,
        env: { ...process.env, CI: "true" },
        stdio: ["ignore", "ignore", "inherit"],
        signal: setup,
      },
    );
    Object.assign(process.env, env);
    delete process.env.CLOUDFLARE_ENV;
    delete process.env.NOTES_DEPLOY_OVERRIDES;
    setup.throwIfAborted();
    server = createServer({
      root,
      configFile: resolve(root, "vite.config.ts"),
      server: { host, port, strictPort: true, watch: null },
    });
    const vite = await abortable(server, setup);
    await abortable(vite.listen(), setup);
    const request = (path, { method = "GET", body, cookie } = {}) =>
      fetch(`${origin}${path}`, {
        signal: AbortSignal.any([setup, AbortSignal.timeout(30_000)]),
        method,
        headers: {
          origin,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...(cookie ? { cookie } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const health = await request("/api/health");
    if (!health.ok) throw new Error(`Fixture readiness check failed (${health.status}).`);
    const cookies = await bootstrapTestOwner((path, body, cookie) => request(path, { method: "POST", body, cookie }), {
      bootstrapToken,
      workspaceName: "Bombadil workspace",
      name: "Bombadil owner",
      email: "bombadil@example.test",
      password: "bombadil-local-password",
    });
    const cookie = requestCookies(cookies);
    const api = async (path, body, method = "POST") => {
      const response = await request(path, { method, body, cookie });
      if (!response.ok) throw new Error(`Fixture ${method} ${path} failed (${response.status}).`);
      return response.json();
    };
    await seedScenario(api, scenario);
    setup.throwIfAborted();
    outcome = await runScenario({ url: `${origin}/?page=bombadil-${scenario}`, cookies, processes });
  } catch (error) {
    runError = error === setupDeadline.reason ? new Error("Bombadil fixture setup timed out after 180s.") : error;
  }
  try {
    await closeBombadilFixture(directory, processes, server);
  } catch (cleanupError) {
    return { outcome, runError, cleanupError };
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
  if (runError) throw runError;
  return { outcome };
}

async function seedScenario(api, scenario) {
  const id = `bombadil-${scenario}`;
  if (scenario === "documents") {
    await api("/api/pages", { id, kind: "document", title: "Bombadil document" });
    await api("/api/pages", { id: "bombadil-peer", kind: "document", title: "Bombadil peer" });
    return;
  }
  const taskList = scenario === "tasks";
  const { page } = await api("/api/pages", {
    id,
    kind: "table",
    title: taskList ? "Bombadil tasks" : "Bombadil table",
    taskList,
  });
  if (taskList) {
    const lease = await api(`/api/tables/${id}/lease`);
    await api(`/api/task-lists/${id}/tasks`, {
      title: "Bombadil task",
      status: "todo",
      operationId: "seed-task",
      expectedRevision: page.revision,
      leaseToken: lease.leaseToken,
    });
    await api(`/api/tables/${id}/lease`, { leaseToken: lease.leaseToken }, "DELETE");
    return;
  }
  await api(`/api/tables/${id}/authority`);
  let operation = 0;
  const command = (kind, payload) =>
    api(`/api/tables/${id}/commands`, { operationId: `seed-${++operation}`, kind, payload });
  await command("create_column", { id: "summary", name: "Summary", type: "text" });
  await command("create_column", { id: "state", name: "State", type: "select" });
  await command("add_option", { columnId: "state", id: "open", label: "Open" });
  await command("add_option", { columnId: "state", id: "closed", label: "Closed" });
  await command("create_row", { values: { summary: "Alpha row", state: "open" } });
  await command("create_row", { values: { summary: "Beta row", state: "closed" } });
  await command("save_view", { id: "bombadil-board", name: "Bombadil board", kind: "board", columnId: "state" });
}
