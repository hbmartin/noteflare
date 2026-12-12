import { beforeEach, describe, expect, it, vi } from "vitest";
import { unstable_readConfig } from "wrangler";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanAbandonedSecrets, deployPlatform, runWrangler } from "./deploy-platform.mjs";
import { platformProfile, settingsFingerprint } from "./cloudflare-platform.mjs";

vi.mock("wrangler", () => ({ unstable_readConfig: vi.fn() }));
const profile = platformProfile();
const activeSitekey = (text) => ({ bindings: [{ type: "plain_text", name: "TURNSTILE_SITE_KEY", text }] });
const privateSubdomain = { enabled: false, previews_enabled: false };
function configuration(publicWorker) {
  return {
    account_id: profile.account,
    name: publicWorker ? profile.publicName : profile.name,
    workers_dev: true,
    preview_urls: false,
    routes: [
      { pattern: new URL(publicWorker ? profile.publicOrigin : profile.appOrigin).hostname, custom_domain: true },
    ],
    assets: { binding: "ASSETS", run_worker_first: true },
    services: publicWorker
      ? [{ binding: "PUBLIC_CONTENT", service: profile.name, entrypoint: "PublicContent" }]
      : [{ binding: "PUBLIC_OPERATOR_SETTINGS", service: profile.publicName }],
    vars: {
      BETTER_AUTH_URL: profile.appOrigin,
      PUBLIC_BASE_URL: profile.publicOrigin,
      CANONICAL_REDIRECTS_ENABLED: "true",
      TURNSTILE_SITE_KEY: "replacement-sitekey",
    },
    d1_databases: [{ binding: "DB", database_id: "database" }],
    r2_buckets: [
      { binding: "BUCKET", bucket_name: profile.original },
      { binding: "PUBLICATIONS_BUCKET", bucket_name: profile.publications },
    ],
  };
}
beforeEach(() => {
  vi.mocked(unstable_readConfig).mockImplementation(({ config }) =>
    configuration(config.endsWith("publicWorker.jsonc")),
  );
});
it.each(["true", "false"])(
  "builds both prepared Workers before uploads with canonical redirects set to %s",
  async (redirects) => {
    vi.mocked(unstable_readConfig).mockImplementation(({ config }) => {
      const worker = configuration(config.endsWith("publicWorker.jsonc"));
      worker.vars.CANONICAL_REDIRECTS_ENABLED = redirects;
      worker.workers_dev = redirects === "true";
      return worker;
    });
    const execute = vi.fn(() => ({ status: 0 }));
    await deployPlatform("production", execute, { dryRun: true });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute.mock.calls.every(([, args]) => args.includes("--dry-run"))).toBe(true);
    execute.mockClear();
    const paired = activeSitekey("replacement-sitekey");
    await deployPlatform("production", execute, {
      connect: async () => ({
        api: async (path) => (path.startsWith("/workers/workers/") ? { subdomain: privateSubdomain } : paired),
      }),
      readFingerprints: () =>
        Object.fromEntries([profile.name, profile.publicName].map((name) => [name, settingsFingerprint(paired)])),
    });
    expect(execute.mock.calls.map(([, args]) => args.includes("--dry-run"))).toEqual([true, true, false, false]);
  },
);
it("never uploads either Worker if the second dry build fails", async () => {
  const execute = vi.fn().mockReturnValueOnce({ status: 0 }).mockReturnValueOnce({ status: 1 });
  await expect(deployPlatform("production", execute)).rejects.toThrow("dry build failed");
  expect(execute).toHaveBeenCalledTimes(2);
});
it("rejects a prepared config that would restore preview ingress", async () => {
  vi.mocked(unstable_readConfig).mockReturnValue({ ...configuration(false), preview_urls: true });
  const execute = vi.fn();
  await expect(deployPlatform("production", execute)).rejects.toThrow("identity changed");
  expect(execute).not.toHaveBeenCalled();
});
it("rejects a mismatched public database before uploading either Worker", async () => {
  vi.mocked(unstable_readConfig).mockImplementation(({ config }) => {
    const publicWorker = config.endsWith("publicWorker.jsonc");
    return {
      ...configuration(publicWorker),
      d1_databases: [{ binding: "DB", database_id: publicWorker ? "different" : "database" }],
    };
  });
  const execute = vi.fn();
  await expect(deployPlatform("production", execute)).rejects.toThrow("reviewed database");
  expect(execute).not.toHaveBeenCalled();
});
it("rejects drift between prepared shared flags before building either Worker", async () => {
  vi.mocked(unstable_readConfig).mockImplementation(({ config }) => {
    const publicWorker = config.endsWith("publicWorker.jsonc");
    const worker = configuration(publicWorker);
    if (!publicWorker) worker.vars.TABLE_AUTHORITY_ENABLED = "true";
    return worker;
  });
  const execute = vi.fn();
  await expect(deployPlatform("production", execute)).rejects.toThrow(
    "TABLE_AUTHORITY_ENABLED (application true, public false)",
  );
  expect(execute).not.toHaveBeenCalled();
});

it("rejects mismatched canonical redirect settings before either build", async () => {
  vi.mocked(unstable_readConfig).mockImplementation(({ config }) => {
    const publicWorker = config.endsWith("publicWorker.jsonc");
    const worker = configuration(publicWorker);
    if (publicWorker) {
      worker.vars.CANONICAL_REDIRECTS_ENABLED = "false";
      worker.workers_dev = false;
    }
    return worker;
  });
  const execute = vi.fn();
  await expect(deployPlatform("production", execute)).rejects.toThrow("CANONICAL_REDIRECTS_ENABLED");
  expect(execute).not.toHaveBeenCalled();
});

it.each([
  ["true", false],
  ["false", true],
])("rejects workers.dev ingress that disagrees with canonical redirects %s", async (redirects, workersDev) => {
  vi.mocked(unstable_readConfig).mockImplementation(({ config }) => {
    const worker = configuration(config.endsWith("publicWorker.jsonc"));
    worker.vars.CANONICAL_REDIRECTS_ENABLED = redirects;
    worker.workers_dev = workersDev;
    return worker;
  });
  const execute = vi.fn();
  await expect(deployPlatform("production", execute, { dryRun: true })).rejects.toThrow(
    "Prepared deployment identity changed",
  );
  expect(execute).not.toHaveBeenCalled();
});

it("leaves a newer operator change in place", async () => {
  const execute = vi.fn(() => ({ status: 0 }));
  await expect(
    deployPlatform("production", execute, {
      connect: async () => ({
        api: async () => ({ bindings: [{ type: "plain_text", name: "FORMS_ENABLED", text: "false" }] }),
      }),
      readFingerprints: () => ({ [profile.name]: settingsFingerprint({ bindings: [] }) }),
    }),
  ).rejects.toThrow("changed after preparation");
  expect(execute.mock.calls.map(([, args]) => args.includes("--dry-run"))).toEqual([true, true]);
});

it.each([profile.name, profile.publicName])(
  "reports a deleted Worker shell for %s before either upload",
  async (name) => {
    const execute = vi.fn(() => ({ status: 0 }));
    const prepared = activeSitekey("replacement-sitekey");
    const api = vi.fn(async (path) => (path === `/workers/scripts/${name}/settings` ? null : prepared));
    await expect(
      deployPlatform("production", execute, {
        connect: async () => ({ api }),
        readFingerprints: () => ({
          [profile.name]: settingsFingerprint(prepared),
          [profile.publicName]: settingsFingerprint(prepared),
        }),
      }),
    ).rejects.toThrow(`Worker shell missing for ${name}. Run platform bootstrap first.`);
    expect(execute.mock.calls.map(([, args]) => args.includes("--dry-run"))).toEqual([true, true]);
  },
);

it("rejects the live-check flag by itself before reading configs or contacting Cloudflare", async () => {
  const execute = vi.fn(),
    connect = vi.fn(),
    readFingerprints = vi.fn();
  vi.mocked(unstable_readConfig).mockClear();
  await expect(deployPlatform("production", execute, { checkLive: true, connect, readFingerprints })).rejects.toThrow(
    "--check-live requires --dry-run",
  );
  expect(unstable_readConfig).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
  expect(connect).not.toHaveBeenCalled();
  expect(readFingerprints).not.toHaveBeenCalled();
});

it.each([true, false])(
  "detects public settings drift before either upload or migrations (dry run %s)",
  async (dryRun) => {
    const execute = vi.fn(() => ({ status: 0 }));
    const baseline = { bindings: [] };
    await expect(
      deployPlatform("production", execute, {
        dryRun,
        checkLive: dryRun,
        connect: async () => ({
          api: async (path) =>
            path.includes(profile.publicName)
              ? { bindings: [{ type: "plain_text", name: "FORMS_ENABLED", text: "false" }] }
              : baseline,
        }),
        readFingerprints: () => ({
          [profile.name]: settingsFingerprint(baseline),
          [profile.publicName]: settingsFingerprint(baseline),
        }),
      }),
    ).rejects.toThrow(`Live settings for ${profile.publicName} changed`);
    expect(execute.mock.calls.map(([, args]) => args.includes("--dry-run"))).toEqual([true, true]);
  },
);

it.each([false, true])(
  "rejects public binding drift with a legacy key after application upload %s",
  async (partial) => {
    const app = activeSitekey("replacement-sitekey");
    const legacyPublic = { bindings: [...app.bindings, { type: "secret_text", name: "BETTER_AUTH_SECRET" }] };
    const delegatedPublic = {
      bindings: [
        ...legacyPublic.bindings,
        { type: "service", name: "PUBLIC_CONTENT", service: profile.name, entrypoint: "PublicContent" },
      ],
    };
    let applicationUploaded = false;
    const execute = vi.fn((_node, args) => {
      if (!args.includes("--dry-run") && args.at(-1).endsWith("application.jsonc")) applicationUploaded = true;
      return { status: 0 };
    });
    const connect = async () => ({
      api: async (path) =>
        path.endsWith("-public/settings") ? (!partial || applicationUploaded ? delegatedPublic : legacyPublic) : app,
    });
    const prepared = {
      [profile.name]: settingsFingerprint(app),
      [profile.publicName]: settingsFingerprint(legacyPublic),
    };
    await expect(deployPlatform("production", execute, { connect, readFingerprints: () => prepared })).rejects.toThrow(
      `Live settings for ${profile.publicName} changed`,
    );
    expect(applicationUploaded).toBe(partial);
    expect(execute.mock.calls).toHaveLength(partial ? 3 : 2);

    // Even a matching fingerprint cannot grant the legacy exception to a delegating public Worker.
    execute.mockClear();
    prepared[profile.publicName] = settingsFingerprint(delegatedPublic);
    await expect(deployPlatform("production", execute, { connect, readFingerprints: () => prepared })).rejects.toThrow(
      "BETTER_AUTH_SECRET must not be configured",
    );
    expect(execute.mock.calls).toHaveLength(2);
  },
);

it.each(["preflight", "after application upload", "before public upload", "after public upload"])(
  "stops a redirects-off release when subdomain readback changes %s",
  async (phase) => {
    vi.mocked(unstable_readConfig).mockImplementation(({ config }) => {
      const worker = configuration(config.endsWith("publicWorker.jsonc"));
      worker.workers_dev = false;
      worker.vars.CANONICAL_REDIRECTS_ENABLED = "false";
      return worker;
    });
    const baseline = activeSitekey("replacement-sitekey");
    const uploads = [];
    const execute = vi.fn((_node, args) => {
      if (!args.includes("--dry-run"))
        uploads.push(args.at(-1).endsWith("publicWorker.jsonc") ? profile.publicName : profile.name);
      return { status: 0 };
    });
    const api = vi.fn(async (path) => {
      if (!path.startsWith("/workers/workers/")) return baseline;
      const isPublic = path.endsWith("-public");
      const active =
        (phase === "preflight" && isPublic) ||
        (phase === "after application upload" && !isPublic && uploads.length === 1) ||
        (phase === "before public upload" && isPublic && uploads.length === 1) ||
        (phase === "after public upload" && isPublic && uploads.length === 2);
      return { subdomain: active ? { ...privateSubdomain, enabled: true } : privateSubdomain };
    });
    await expect(
      deployPlatform("production", execute, {
        connect: async () => ({ api }),
        readFingerprints: () =>
          Object.fromEntries([profile.name, profile.publicName].map((name) => [name, settingsFingerprint(baseline)])),
      }),
    ).rejects.toThrow("Disable workers.dev and Preview URLs");
    expect(uploads).toEqual(
      phase === "preflight"
        ? []
        : phase === "after public upload"
          ? [profile.name, profile.publicName]
          : [profile.name],
    );
  },
);

it("reports a partial release and accepts fresh settings for the forward release", async () => {
  const baseline = activeSitekey("replacement-sitekey");
  const live = new Map([profile.name, profile.publicName].map((name) => [name, baseline]));
  let failPublic = true;
  const execute = vi.fn((_node, args) => {
    if (args.includes("--dry-run")) return { status: 0 };
    const name = args.at(-1).endsWith("publicWorker.jsonc") ? profile.publicName : profile.name;
    if (name === profile.publicName && failPublic) return { status: 1 };
    live.set(name, { bindings: [...baseline.bindings, { type: "plain_text", name: "FORMS_ENABLED", text: "false" }] });
    return { status: 0 };
  });
  const connect = async () => ({ api: async (path) => live.get(path.split("/")[3]) });
  const fingerprints = () => Object.fromEntries([...live].map(([name, state]) => [name, settingsFingerprint(state)]));
  const prepared = fingerprints();
  await expect(deployPlatform("production", execute, { connect, readFingerprints: () => prepared })).rejects.toThrow(
    `Confirmed uploads: ${profile.name}.`,
  );
  await expect(deployPlatform("production", execute, { connect, readFingerprints: () => prepared })).rejects.toThrow(
    `Live settings for ${profile.name} changed`,
  );
  failPublic = false;
  await expect(
    deployPlatform("production", execute, { connect, readFingerprints: fingerprints }),
  ).resolves.toBeUndefined();
  expect(live.get(profile.publicName)).toEqual(live.get(profile.name));
});

describe("coordinated Turnstile replacement", () => {
  const names = [profile.name, profile.publicName];
  const sitekey = "replacement-sitekey";
  const widget = {
    name: `${profile.name}-platform`,
    sitekey,
    domains: [new URL(profile.appOrigin).hostname, new URL(profile.publicOrigin).hostname],
    secret: "replacement-test-secret",
  };
  function fixture(detail = widget) {
    const live = new Map(names.map((name) => [name, activeSitekey("previous-sitekey")]));
    const api = vi.fn(async (path) => {
      if (path === `/challenges/widgets/${sitekey}`) return detail;
      if (path.endsWith("/settings")) return live.get(path.split("/")[3]);
      throw new Error(`Unexpected API request ${path}`);
    });
    const fingerprints = () => ({
      ...Object.fromEntries(names.map((name) => [name, settingsFingerprint(live.get(name))])),
      turnstileReplacementSitekey: sitekey,
    });
    return { live, api, fingerprints, connect: async () => ({ api }) };
  }

  it("reads replacement readiness during the live preflight without uploading", async () => {
    const { api, fingerprints, connect } = fixture();
    const execute = vi.fn(() => ({ status: 0 }));
    await deployPlatform("production", execute, {
      dryRun: true,
      checkLive: true,
      connect,
      readFingerprints: fingerprints,
    });
    expect(execute.mock.calls.map(([, args]) => args.includes("--dry-run"))).toEqual([true, true]);
    expect(execute.mock.calls.every(([, args]) => !args.includes("--secrets-file"))).toBe(true);
    expect(api.mock.calls.some(([path]) => path === `/challenges/widgets/${sitekey}`)).toBe(true);
  });

  it("pairs clean Workers and resumes an interrupted first release without overwriting the paired Worker", async () => {
    const { live, connect } = fixture();
    const clean = { bindings: [{ type: "secret_text", name: "BETTER_AUTH_SECRET" }] };
    for (const name of names) live.set(name, clean);
    const fingerprints = (workers) => ({
      ...Object.fromEntries(names.map((name) => [name, settingsFingerprint(live.get(name))])),
      turnstileFirstPair: { sitekey, workers },
    });
    let failPublic = true;
    const deliveries = [];
    const execute = vi.fn((_node, args) => {
      if (args.includes("--dry-run")) return { status: 0 };
      const name = args[args.indexOf("--config") + 1].endsWith("publicWorker.jsonc")
        ? profile.publicName
        : profile.name;
      const flag = args.indexOf("--secrets-file");
      const secret = flag < 0 ? null : JSON.parse(readFileSync(args[flag + 1], "utf8")).TURNSTILE_SECRET_KEY;
      deliveries.push([name, secret]);
      if (name === profile.publicName && failPublic) return { status: 1 };
      live.set(name, activeSitekey(sitekey));
      return { status: 0 };
    });
    const initial = fingerprints(names);
    await expect(deployPlatform("production", execute, { connect, readFingerprints: () => initial })).rejects.toThrow(
      `Confirmed uploads: ${profile.name}.`,
    );
    await expect(deployPlatform("production", execute, { connect, readFingerprints: () => initial })).rejects.toThrow(
      "changed after preparation",
    );
    await expect(
      deployPlatform("production", execute, { connect, readFingerprints: () => fingerprints(names) }),
    ).rejects.toThrow("first pairing differs");
    failPublic = false;
    await deployPlatform("production", execute, {
      connect,
      readFingerprints: () => fingerprints([profile.publicName]),
    });
    expect(deliveries).toEqual([
      [profile.name, widget.secret],
      [profile.publicName, widget.secret],
      [profile.name, null],
      [profile.publicName, widget.secret],
    ]);
  });

  it("rejects a secret without a live sitekey even if the prepared fingerprints match", async () => {
    const { live, connect } = fixture();
    live.set(profile.name, { bindings: [{ type: "secret_text", name: "TURNSTILE_SECRET_KEY" }] });
    live.set(profile.publicName, activeSitekey(sitekey));
    const execute = vi.fn(() => ({ status: 0 }));
    await expect(
      deployPlatform("production", execute, {
        connect,
        readFingerprints: () => Object.fromEntries(names.map((name) => [name, settingsFingerprint(live.get(name))])),
      }),
    ).rejects.toThrow("--replace-turnstile");
    expect(execute.mock.calls.map(([, args]) => args.includes("--dry-run"))).toEqual([true, true]);
  });

  it("passes cancellation through settings preflight and starts no upload", async () => {
    const { fingerprints } = fixture();
    const cancellation = new AbortController();
    const execute = vi.fn(() => ({ status: 0 }));
    const connect = vi.fn(async (_profile, { signal }) => ({
      api: async () => {
        cancellation.abort(new Error("Settings interrupted."));
        signal.throwIfAborted();
      },
    }));
    await expect(
      deployPlatform("production", execute, {
        connect,
        readFingerprints: fingerprints,
        signal: cancellation.signal,
      }),
    ).rejects.toThrow("Settings interrupted.");
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("rejects a cancelled preflight even when the widget lookup succeeds", async () => {
    const { api, fingerprints } = fixture();
    const cancellation = new AbortController();
    const execute = vi.fn(() => ({ status: 0 }));
    const connect = async () => ({
      api: async (path) => {
        if (path === `/challenges/widgets/${sitekey}`) cancellation.abort(new Error("Preflight interrupted."));
        return api(path);
      },
    });
    await expect(
      deployPlatform("production", execute, {
        dryRun: true,
        checkLive: true,
        connect,
        readFingerprints: fingerprints,
        signal: cancellation.signal,
      }),
    ).rejects.toThrow("Preflight interrupted.");
    expect(execute.mock.calls.map(([, args]) => args.includes("--dry-run"))).toEqual([true, true]);
  });

  it.each([{ secret: "" }, { domains: [] }, { name: "renamed-widget" }])(
    "rejects a missing or changed widget before uploading either Worker",
    async (patch) => {
      const { connect, fingerprints } = fixture({ ...widget, ...patch });
      const execute = vi.fn(() => ({ status: 0 }));
      await expect(deployPlatform("production", execute, { connect, readFingerprints: fingerprints })).rejects.toThrow(
        /widget|hostnames/i,
      );
      expect(execute.mock.calls.map(([, args]) => args.includes("--dry-run"))).toEqual([true, true]);
    },
  );

  it("refuses a replacement when the two prepared Worker sitekeys differ", async () => {
    vi.mocked(unstable_readConfig).mockImplementation(({ config }) => {
      const publicWorker = config.endsWith("publicWorker.jsonc");
      const worker = configuration(publicWorker);
      if (publicWorker) worker.vars.TURNSTILE_SITE_KEY = "previous-sitekey";
      return worker;
    });
    const execute = vi.fn();
    await expect(deployPlatform("production", execute)).rejects.toThrow("same Turnstile sitekey");
    expect(execute).not.toHaveBeenCalled();
  });

  it("carries only the matching secret in both uploads and can recover after a partial release", async () => {
    const { connect, live, fingerprints } = fixture();
    let failPublic = true;
    const files = [];
    const execute = vi.fn((_node, args) => {
      const config = args[args.indexOf("--config") + 1];
      if (args.includes("--dry-run")) return { status: 0 };
      const name = config.endsWith("publicWorker.jsonc") ? profile.publicName : profile.name;
      const secretFile = args[args.indexOf("--secrets-file") + 1];
      files.push(secretFile);
      expect(statSync(secretFile).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(secretFile, "utf8"))).toEqual({ TURNSTILE_SECRET_KEY: widget.secret });
      if (name === profile.publicName && failPublic) return { status: 1 };
      live.set(name, activeSitekey(sitekey));
      return { status: 0 };
    });
    const prepared = fingerprints();
    await expect(deployPlatform("production", execute, { connect, readFingerprints: () => prepared })).rejects.toThrow(
      `Confirmed uploads: ${profile.name}.`,
    );
    expect(files.every((file) => !existsSync(file))).toBe(true);
    expect(live.get(profile.publicName)).toEqual(activeSitekey("previous-sitekey"));
    await expect(deployPlatform("production", execute, { connect, readFingerprints: () => prepared })).rejects.toThrow(
      "changed after preparation",
    );
    failPublic = false;
    await deployPlatform("production", execute, { connect, readFingerprints: fingerprints });
    expect(files).toHaveLength(4);
    expect(files.every((file) => !existsSync(file))).toBe(true);
    expect(live.get(profile.publicName)).toEqual(activeSitekey(sitekey));
  });

  it("reports a confirmed upload when cancelled after Wrangler reports success", async () => {
    const { connect, fingerprints } = fixture();
    const cancellation = new AbortController();
    let uploadFile;
    const execute = vi.fn(async (_program, args) => {
      if (args.includes("--dry-run")) return { status: 0 };
      uploadFile = args[args.indexOf("--secrets-file") + 1];
      expect(existsSync(uploadFile)).toBe(true);
      cancellation.abort(new Error("Deployment interrupted."));
      return { status: 0 };
    });
    await expect(
      deployPlatform("production", execute, {
        connect,
        readFingerprints: fingerprints,
        signal: cancellation.signal,
      }),
    ).rejects.toThrow(`Deployment interrupted. Confirmed uploads: ${profile.name}.`);
    expect(execute).toHaveBeenCalledTimes(3);
    expect(existsSync(uploadFile)).toBe(false);
  });

  it("waits for an interrupted upload to exit before removing the private file", async () => {
    const { connect, fingerprints } = fixture();
    const cancellation = new AbortController();
    let uploadFile,
      exited = false;
    const execute = vi.fn(async (program, args, options) => {
      if (args.includes("--dry-run")) return { status: 0 };
      uploadFile = args[args.indexOf("--secrets-file") + 1];
      const result = await runWrangler(program, ["-e", "setTimeout(() => {}, 10000)"], {
        ...options,
        onChild(pid) {
          options.onChild(pid);
          cancellation.abort(new Error("Deployment interrupted."));
        },
      });
      exited = true;
      expect(result).toMatchObject({ status: 1, failure: "aborted" });
      expect(existsSync(uploadFile)).toBe(true);
      return result;
    });
    await expect(
      deployPlatform("production", execute, {
        connect,
        readFingerprints: fingerprints,
        signal: cancellation.signal,
      }),
    ).rejects.toThrow("Deployment interrupted. No upload confirmed.");
    expect(execute).toHaveBeenCalledTimes(3);
    expect(exited).toBe(true);
    expect(existsSync(uploadFile)).toBe(false);
  });
});

it("reclaims only old secret directories whose recorded processes have exited", () => {
  const directory = mkdtempSync(join(tmpdir(), "noteflare-release-cleanup-test-"));
  const ended = spawnSync(process.execPath, ["-e", ""]).pid;
  const old = new Date(Date.now() - 172_800_000);
  function release(parent, child, modified) {
    const path = mkdtempSync(join(directory, "noteflare-turnstile-release-"));
    writeFileSync(join(path, "owner.json"), JSON.stringify({ parent, child }), { mode: 0o600 });
    utimesSync(path, modified, modified);
    return path;
  }
  try {
    const abandoned = release(ended, ended, old);
    const liveParent = release(process.pid, null, old);
    const liveChild = release(ended, process.pid, old);
    const recent = release(ended, null, new Date());
    cleanAbandonedSecrets(directory);
    expect(existsSync(abandoned)).toBe(false);
    expect([liveParent, liveChild, recent].map(existsSync)).toEqual([true, true, true]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("refuses Worker-first routing without the asset binding", async () => {
  vi.mocked(unstable_readConfig).mockReturnValue({ ...configuration(false), assets: { run_worker_first: true } });
  const execute = vi.fn();
  await expect(deployPlatform("production", execute)).rejects.toThrow("identity changed");
  expect(execute).not.toHaveBeenCalled();
});
