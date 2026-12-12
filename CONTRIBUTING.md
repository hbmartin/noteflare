# Contributing

Use the [README quick start](README.md#quick-start) to run NoteFlare. Contributor checks additionally require the pinned Semgrep environment below. Keep application changes and their feature controls, compatibility notes, and evidence together.

## Development and checks

Requires Node.js 22.22.2+ in the Node 22 release line, 24.15+ in the Node 24 release line, or 26+; pnpm 11.18.0; and
[uv](https://docs.astral.sh/uv/) to provision Python 3.13.15 for the pinned Semgrep middleware-policy check.

```sh
uv venv --python 3.13.15 --seed .venv
source .venv/bin/activate
python -m pip install --disable-pip-version-check --require-hashes -r requirements-semgrep.txt
pnpm install
cp .dev.vars.local.example .dev.vars
```

Set a strong local `BETTER_AUTH_SECRET` and choose a `BOOTSTRAP_TOKEN` in `.dev.vars`, then initialize and start:

```sh
pnpm db:local
pnpm dev
```

Open `http://localhost:5173`, enter that token on the first-run screen, and create the owner.

Every account must enroll an authenticator or passkey and save recovery codes before entering the workspace. See [account protection, recovery, and rollout](docs/ACCOUNT_SECURITY.md). Upgrade warnings belong in [Upgrading](docs/UPGRADING.md).

Useful checks:

```sh
pnpm check                 # formatting, lint, types, tests, dead code, generated types, Worker dry run
pnpm test:unit             # fast unit and React component tests
pnpm test:worker           # isolated Workers, D1, R2, and Durable Object integration tests
pnpm test:e2e              # Chromium UI integration suite against a fresh local D1 state
pnpm test:e2e:nightly      # Chromium, Firefox, WebKit, and mobile Chromium
pnpm load:realtime         # 30 authenticated local realtime connections
```

`pnpm lint` uses Oxlint with type-aware rules, `pnpm format:check` uses Oxfmt, and `pnpm analyze` checks
import boundaries, runtime cycles, unused dependencies, and dead code. Browser and plugin code share browser
support through `src/browser/`. Runtime-neutral modules live in `src/shared/`. `pnpm analyze:audit` reviews
changed-code complexity and duplication. `pnpm analyze:types` reports the completeness of each TypeScript
project in Fallow and writes its detailed results under `.wrangler/quality/`. TypeScript is checked
separately for the browser, Worker, unit tests, Worker integration tests, build configuration, and selected Node scripts. Coverage thresholds are
enforced by `pnpm test:coverage` and `pnpm test:worker:coverage`. Semgrep and its Python dependencies are version- and
hash-locked in `requirements-semgrep.txt`; keep the virtual environment active when running `pnpm check`.

`pnpm check:routes` checks that the portable and production asset configurations send application routes to
the Worker. `pnpm api:compat --base origin/main` reports breaking changes in both generated Notion
OpenAPI descriptions as advisory findings. For changed descriptions, install
[oasdiff 1.43.0](https://github.com/oasdiff/oasdiff/releases/tag/v1.43.0) on PATH or point `OASDIFF_BIN` at it.
PR CI uses the pull request's base commit and publishes the comparison in its job summary.

`pnpm build` writes the frontend size report to `.wrangler/quality/frontend-assets.json`.
`pnpm perf:browser` uses the pinned Playwright Chromium to sample built-app startup and the editor fixture.
It keeps the report and test artifacts in a dedicated directory under `.wrangler/quality/`. Run it with ports
4173 and 4174 available. After building the app, sample each Worker's startup locally with Wrangler.

```sh
pnpm exec wrangler check startup --env production --args='--env production' --outfile .wrangler/app-startup.cpuprofile
pnpm exec wrangler check startup --config wrangler.public.jsonc --args='--config wrangler.public.jsonc' --outfile .wrangler/public-startup.cpuprofile
```

The E2E server deletes only `.wrangler/e2e`, reapplies every D1 migration, and injects dedicated local test bindings.
Fresh local realtime load checks enroll their own authenticator automatically. To run the realtime load check against a
deployed environment, set `NOTES_LOAD_BASE_URL`, `NOTES_LOAD_EMAIL`, and `NOTES_LOAD_PASSWORD` for an account with an
enrolled authenticator, plus either `NOTES_LOAD_TOTP_CODE` (a current six-digit code) or `NOTES_LOAD_TOTP_SECRET` (the
Base32 authenticator secret used to generate a code). `NOTES_LOAD_CONNECTIONS` and `NOTES_LOAD_HOLD_MS` tune the
connection count and hold time.

Pull requests run static checks, coverage suites, production builds, a Wrangler deployment dry run, and Chromium UI
checks in separate CI jobs. The scheduled workflow adds the full browser/mobile matrix and realtime load checks. Configure
the `STAGING_BASE_URL` repository variable plus `STAGING_LOAD_EMAIL`, `STAGING_LOAD_PASSWORD`, and
`STAGING_LOAD_TOTP_SECRET` secrets to include a deployed staging target in that load check. The TOTP secret is exposed
only to the staging load-check step.

### Local test exploration

Run these commands on demand alongside `pnpm check`. Windows CI runs the changed-test selector tests. Use
`pnpm test:tooling` for the full tooling suite locally.

```sh
pnpm test:property
pnpm test:bombadil
pnpm test:mutation
pnpm test:tooling
pnpm test:changed --dry-run
pnpm test:changed --base main
pnpm test:changed --staged --suite unit --suite property
pnpm test:changed --dry-run -- src/shared/tree-model.ts
pnpm test:changed --dry-run --base main -- src/shared/
```

`test:changed` combines branch changes since the merge base with `origin/main` (or `main` if the remote ref is absent),
staged and unstaged changes, and untracked files. Supply `--base`, `--staged`, or explicit paths after `--` to choose the
change set. Combine `--base` with explicit paths to look for deletions against a different branch. Repeat `--suite` to
limit selection to `unit`, `worker`, `e2e`, `property`, `bombadil`, `mutation`, or `tooling`. The selector prints the
reason and command for each choice. Explicit paths are relative to the invocation directory and accept absolute paths
through checkout aliases. Use Git's spelling for the components you type in a tracked or deleted file path. The selector
can recover Git's spelling for the invocation directory or the target of a directory alias. Use the on-disk case for
untracked paths and alias names. A directory argument accepts Git's spelling or the on-disk spelling when both resolve
to the same directory. Equivalent Unicode spellings can match the Git name when they identify the same path. Case
corrections are printed relative to the invocation directory. A hint prefers a verified live spelling and labels a
history-only suggestion as previously tracked.

Tracked symlinks keep their Git names, and Vitest traces resolved file targets inside the checkout. You can explicitly
name ignored files and ignored links to files inside the checkout. Name a submodule root to select its recorded commit
entry. Name individual files to select paths within a submodule or nested repository. Explicit directory selections
omit untracked nested repositories. Default selection uses their directory entries to select the affected suites.
Directory selections include deleted files, even beneath a malformed
`.git` file or one that points to missing or invalid metadata. A missing path must match a deletion in the branch, index,
or working tree.
Git history errors include the underlying Git diagnostic. Naming exact existing files individually skips the deletion
scan, which can require missing trees in an offline treeless clone. Spelling checks for an existing file use local
history to recognize an old name after a case-only rename, including equivalent Unicode spellings. If the local objects
needed to verify a rename are missing, the selector reports the Git error alongside the spelling correction. An explicit
`--base` still requires a valid merge base.

The selector uses Vitest's import graph for source and test helpers, and the runtime
mappings in [test-impact.mjs](tests/tooling/test-impact.mjs) for file-backed fixtures, plugin inputs, and dependencies
that cross the Worker or browser boundary. Shared auth changes select all Playwright runs. Shared page access, share
access, and public response code select the full Worker suite. Deleted property helpers and file-backed property
inputs select the full property suite. Unknown shared test inputs select the unit and Worker suites. Tooling changes
select the Node test runner through `pnpm test:tooling`. Use `--dry-run` to preview selections.

**fast-check** runs 500 generated cases per property. Set `FAST_CHECK_NUM_RUNS=5000` for a longer run. Each property
has a 30-second test timeout. Pass `--testTimeout=60000` to `pnpm test:property` to give longer runs more time. To replay a
counterexample, select the original file and test name and pass the seed and shrink path printed by fast-check.
Vitest writes its results to `coverage/property/results.json`.

```sh
FAST_CHECK_SEED=42 FAST_CHECK_PATH=9:2 pnpm test:property tests/property/tree-model.test.ts -t 'answers ancestry'
```

**Bombadil** uses the native binaries bundled for Apple silicon and Linux x64/arm64. Install Chromium once with
`pnpm exec playwright install chromium`, or set `CHROME` to a compatible Chrome executable. Each scenario uses a fresh
authenticated Worker fixture on `127.0.0.1:4175`. The default exploration budget is 60 seconds per scenario, with
up to 30 extra seconds for the browser process to start and exit. Results and binary traces are under
`coverage/bombadil/`. Replays use the same scenario and recreate its fixture. Relative trace paths resolve from the
invocation directory. The replay process defaults to five minutes. Use `--replay-timeout` for longer traces.
Bombadil reports divergence if it cannot repeat the trace. Exit code 2 indicates a property violation. Interruptions
and cleanup failures exit 1 and stop scheduling scenarios. Bombadil saves completed outcomes in `results.json`.
A violation with a trace keeps scenario code 2 if cleanup fails or Ctrl-C interrupts log draining. The runner
prints a replay command whenever a trace exists and flags traces from failed or interrupted capture as potentially
incomplete. A log forwarding failure after a completed capture preserves the browser result and is reported as a run
error. The runner prints the saved report path even if the run ends with an error. After a cleanup failure, the affected
scenario reports `cleanupError` and any observed `browserCode`, and remaining requested scenarios have
`skipped: true`. An interrupted run records the scenarios it attempted. The cleanup error shows where the fixture
directory may remain if shutdown could not be verified or removal failed.

```sh
pnpm test:bombadil --scenario tables --time-limit 3m
pnpm test:bombadil --scenario tables --reproduce <trace-file> --replay-timeout 10m
pnpm exec bombadil browser inspect <trace-file>
```

**StrykerJS** runs the scoped Vitest example tests and exits nonzero below a 70% mutation score, including when focused
on one source file. The HTML and JSON reports are in `coverage/mutation/`. Use the survivors to identify assertions that
miss observable behavior.

```sh
pnpm test:mutation --mutate src/shared/bytes.ts
```

## Plugin verification

`pnpm dev` builds the UI before starting Vite and watches its imports for rebuilds. `pnpm build`, Worker tests, and local browser tests also build it.

<!-- check-docs:ignore-next -->

Generated `public/plugin-ui/noteflare.html` is ignored by Git and copied into production assets.

```sh
pnpm check
pnpm exec playwright test --project=chromium tests/e2e/plugin-ui.spec.ts
pnpm plugin:eval
```

The browser test exercises the actual bundle in a simulated host under a strict CSP without `unsafe-eval`. It verifies the bridge handshake, guarded writes, conflict preservation, navigation guard, and absence of automatic external resources. It is distinct from installed ChatGPT acceptance.

The evaluation command uses `OPENAI_API_KEY` and optional `NOTEFLARE_EVAL_MODEL` (default `gpt-5.4-mini`). It uses the same schemas/descriptions as the server and the workflow skill, sends only synthetic cases, sets `store:false` for API responses, and never executes returned MCP calls. The 16 cases cover positive selections, revision guards and operation-ID reuse, unrelated prompts, local-only drafts, source instructions, and unsupported table edits, typed table/diagram reads, and cursor continuation. Each asserted top-level argument uses deep equality: nested objects and arrays must match exactly, including array order; unasserted top-level arguments remain allowed. The retry case asserts the original page ID, complete command, operation ID, revision, and epoch. Results are checkpointed in `plugins/noteflare/evals/results.json` for each processed case. Malformed or incomplete responses are recorded as failures with a reason and available raw arguments, and later cases continue. API and transport failures are recorded as blocked with remaining cases not run. Offline evaluator tests use an isolated report and do not replace this paid-run evidence.

Current and historical evaluation outcomes belong in [plugin evidence](docs/evidence/CHATGPT_PLUGIN_VERIFICATION.md); mock tests do not establish a paid provider or installed-client result.

## Migrations

Applied D1 migrations are forward-only. Never edit/reorder an applied SQL migration or mark it applied by hand. Add a forward migration, keep its prerequisite code rollout explicit, and use the guarded runner. Prefixes are not unique identifiers: both `0030_observability.sql` and `0030_security_review_followups.sql` exist. Durable Object class migrations are append-only too. See [Upgrading](docs/UPGRADING.md).

## Documentation conventions

Write for members, operators, integrators, or contributors and link each new guide through [the documentation index](docs/README.md) or its research/evidence/specification indexes. Keep task instructions in guides, configuration in exact-name reference tables, contracts in specifications, and dated test outcomes in evidence.

Run `pnpm check:docs` after moving a file, renaming a heading, adding a binding/secret, or adding a document. Local links must stay inside the Git root and match paths and heading fragments exactly. Use repository links, not paths into a sibling checkout. External availability is reviewed separately from the deterministic checker.

The checker also validates project scripts, dependency executables, and explicit repository paths in inline code and shell examples in the README and current operator guides. Use `pnpm run deploy` because pnpm also has its own built-in deploy command. Mark placeholder names with angle brackets or braces. For schematic or generated examples, put `<!-- check-docs:ignore-next -->` immediately before the block, or label a shell fence `sh non-executable`. Historical evidence retains link checks without requiring old commands or files to exist today.

Record implementation SHA, deployed SHA, production/default flags, and outstanding live acceptance separately. Preserve dated research as historical rather than silently updating old forecasts. Never put credentials, prompts, private drafts, or provider tokens into documentation or screenshots.

## Screenshot

The README screenshot is a real desktop capture from a local installation with synthetic content and light mode. To refresh it, use the local browser-test bootstrap helper, populate a handbook and comment, expose navigation and Comments, and capture at 1440×900 with animations disabled into `docs/assets/workspace.png`. Review it for readable text and accidental private data before committing.
