import { posix } from "node:path";

export const suites = ["unit", "worker", "e2e", "property", "bombadil", "mutation", "tooling"];
export const bombadilScenarios = ["documents", "tables", "tasks"];

const runtimeGroups = [
  {
    source: [
      "src/client/{EditorPage,WorkspaceNavigation,WorkspaceTree}.tsx",
      "src/client/{editor-*,document-*,collaboration*,page-links*}.{ts,tsx}",
      "src/shared/{tree-model,block-diff,document-*,notion-blocks,notion-markdown*}.ts",
      "src/worker/{document,document-*,notion-api,notion-markdown-tasks}.ts",
    ],
    worker: ["document-changes", "document-response", "notion", "realtime-access", "page-info"],
    e2e: [
      "notes",
      "workspace",
      "editor-features",
      "editor-rendering",
      "editor-teardown",
      "document-ideas",
      "phase1-production",
      "phase3-date-mentions",
      "phase4-offline-shell",
      "reconnect-drafts",
      "upload-cancellation",
      "writing",
    ],
    bombadil: ["documents"],
  },
  {
    source: [
      "src/client/{CollaborativeTablePage,TablePage,TableAuthorityGate,LinkedTableView}.tsx",
      "src/client/{table-*,linked-table-*,cell-drafts}.{ts,tsx}",
      "src/{shared,worker}/table-*.ts",
      "src/shared/formula/**",
    ],
    worker: ["table-authority", "table-coverage", "table-filters", "task-authority-linked", "linked-data", "formula"],
    e2e: [
      "table-authority",
      "table-activity",
      "linked-table-recovery",
      "workspace",
      "reconnect-drafts",
      "notes",
      "public-platform",
    ],
    bombadil: ["tables", "tasks"],
  },
  {
    source: ["src/client/TasksView.tsx", "src/{shared,worker}/{tasks,task-*}.ts"],
    worker: ["task-authority-linked", "table-authority", "linked-data"],
    e2e: ["workspace", "reconnect-drafts", "linked-table-recovery"],
    bombadil: ["tasks"],
  },
  {
    source: [
      "src/worker/{platform*,publication*,public-*}.ts",
      "src/shared/{publication*,public-response}.ts",
      "src/client/{Platform*,Publication*}.tsx",
    ],
    worker: [
      "platform",
      "platform-background",
      "platform-coordinator",
      "platform-security",
      "platform-upgrade",
      "public-platform",
      "publication-scheduling",
      "publication-state-recovery",
      "canonical-redirect",
      "cover-portability",
      "hostname-provisioning",
    ],
    e2e: ["public-platform", "public-share-unlock", "phase1-production"],
    bombadil: [],
  },
  {
    source: ["src/plugin-ui/**", "scripts/build-plugin-ui.mjs", "plugins/noteflare/**"],
    worker: ["notion", "index"],
    e2e: ["plugin-ui"],
    bombadil: [],
  },
  {
    source: [
      "src/client/{offline-*,OfflineWorkspace}.{ts,tsx}",
      "scripts/{build-offline-worker.mjs,offline-worker-template.txt}",
    ],
    worker: ["document-response", "realtime-access"],
    e2e: ["phase4-offline-shell", "editor-features", "reconnect-drafts"],
    bombadil: ["documents"],
  },
  {
    source: [
      "src/worker/{auth,security,security-*,access,access-*,page-access,share-access,realtime-access,password-crypto}.ts",
      "src/client/{SecurityScreen.tsx,authorization-lifecycle.ts}",
    ],
    worker: [
      "authorization",
      "realtime-access",
      "security",
      "security-reset",
      "password-crypto",
      "login-diagnostics",
      "organization",
      "oauth",
    ],
    e2e: null,
    bombadil: bombadilScenarios,
  },
];

const fixtureGroups = [
  ["tests/e2e/held-browser-read.ts", ["linked-table-recovery", "reconnect-drafts"]],
  ["tests/e2e/local-import-fixture.ts", ["notes", "phase1-production"]],
  ["tests/e2e/offline-fixtures.ts", ["phase4-offline-shell", "reconnect-drafts"]],
  ["tests/e2e/fixtures/editor-*.mjs", ["editor-features", "editor-rendering"]],
  ["tests/e2e/fixtures/public-platform.tsx", ["public-platform"]],
  ["tests/e2e/fixtures/table-activity.tsx", ["table-activity"]],
  ["tests/diagnostics/**", ["diagnostics"]],
];

const wholeSuite = [
  ["{package.json,pnpm-lock.yaml,pnpm-workspace.yaml,.node-version,tsconfig*.json,patches/**}", suites],
  ["{migrations/**,wrangler*.jsonc,worker-configuration.d.ts}", ["worker", "e2e", "bombadil"]],
  ["{src/worker/index.ts,src/worker/env.ts}", ["worker", "e2e", "bombadil"]],
  ["{src/worker/{page-access,share-access}.ts,src/shared/public-response.ts}", ["worker"]],
  [
    "{vite.config.ts,index.html,public/**,src/client/App.tsx,src/client/main.tsx,src/client/**/*.css}",
    ["e2e", "bombadil"],
  ],
  ["{playwright*.config.ts,scripts/e2e-*.mjs,tests/e2e/security-helpers.ts}", ["e2e"]],
  ["{vitest.config.ts,src/client/test-setup.ts}", ["unit"]],
  ["{vitest.worker.config.ts,src/worker/worker-test.d.ts}", ["worker"]],
  ["{vitest.property.config.ts,tests/property/parameters.ts}", ["property"]],
  ["{vitest.mutation.config.ts,stryker.config.mjs,tests/tooling/mutation-targets.mjs}", ["mutation"]],
  [
    "{tests/tooling/**,scripts/{test-changed,test-bombadil,bombadil-fixture,capacity-process,local-test-owner}.mjs}",
    ["tooling"],
  ],
  [
    "{scripts/test-bombadil.mjs,scripts/bombadil-fixture.mjs,scripts/local-test-owner.mjs,scripts/capacity-process.mjs,tests/bombadil/support.ts}",
    ["bombadil"],
  ],
];

const matches = (file, glob) => posix.matchesGlob(file, glob);
const spec = (name) => `tests/e2e/${name}.spec.ts`;
const integration = (name) => `src/worker/${name}.integration.test.ts`;
export const importedTestInput = (file) =>
  matches(file, "{tests/helpers,tests/property}/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs,json}");
export const metadataOnly = (file) =>
  !matches(file, "{plugins/noteflare/**,tests/**}") &&
  matches(
    file,
    "{docs/**,**/*.md,.github/**,.agents/**,.claude/**,skills-lock.json,.gitignore,.oxfmtrc.json,.oxlintrc.json,.fallowrc.json}",
  );

export function selectRuntime(file, exists, add) {
  for (const [glob, lanes] of wholeSuite) {
    if (matches(file, glob)) lanes.forEach((lane) => add(lane, null, file));
  }

  if (matches(file, "src/worker/**/*.integration.test.ts")) {
    if (exists) add("worker", file, file);
    return;
  }
  if (matches(file, "{src,scripts,tests/property}/**/*.test.{ts,tsx,mjs}")) {
    if (exists) add(file.startsWith("tests/property/") ? "property" : "unit", file, file);
    return;
  }
  if (matches(file, "tests/e2e/*.spec.ts")) {
    if (exists) add("e2e", file, file);
    return;
  }
  if (matches(file, "tests/bombadil/*.spec.ts")) {
    const scenario = posix.basename(file, ".spec.ts");
    if (exists && bombadilScenarios.includes(scenario)) add("bombadil", scenario, file);
    return;
  }
  if (matches(file, "tests/bombadil/**")) {
    add("bombadil", null, file);
    return;
  }
  if (matches(file, "tests/{e2e,diagnostics}/**")) {
    const fixtures = fixtureGroups.filter(([glob]) => matches(file, glob));
    if (!fixtures.length) add("e2e", null, `unmapped browser fixture ${file}`);
    for (const [, names] of fixtures) names.forEach((name) => add("e2e", spec(name), file));
    return;
  }

  if (matches(file, "tests/tooling/**")) return;
  if (matches(file, "tests/property/**")) {
    if (!exists || !importedTestInput(file) || file.endsWith(".json")) add("property", null, file);
    return;
  }
  if (matches(file, "tests/**")) {
    if (file === "tests/fixtures/docx/rich-text.docx") {
      add("unit", "src/worker/docx.test.ts", file);
    } else if (!(exists && importedTestInput(file))) {
      add("unit", null, `unmapped test input ${file}`);
      add("worker", null, `unmapped test input ${file}`);
    }
    return;
  }

  if (matches(file, "{plugins/noteflare/**,scripts/link-plugin.mjs}"))
    add("unit", "scripts/link-plugin.test.mjs", file);
  if (
    matches(
      file,
      "{plugins/noteflare/evals/cases.json,plugins/noteflare/skills/documents/SKILL.md,scripts/evaluate-plugin.mjs}",
    )
  )
    add("unit", "scripts/evaluate-plugin.test.mjs", file);

  const groups = runtimeGroups.filter(({ source }) => source.some((glob) => matches(file, glob)));
  for (const group of groups) {
    group.worker.forEach((name) => add("worker", integration(name), file));
    if (group.e2e === null) add("e2e", null, file);
    else group.e2e.forEach((name) => add("e2e", spec(name), file));
    group.bombadil.forEach((name) => add("bombadil", name, file));
  }
  if (!groups.length && matches(file, "src/{browser,client,worker,shared}/**")) {
    if (!matches(file, "src/{browser,client}/**")) add("worker", null, `unmapped runtime dependency ${file}`);
    add("e2e", null, `unmapped runtime dependency ${file}`);
    add("bombadil", null, `unmapped runtime dependency ${file}`);
  }
  if (!exists && matches(file, "{src,scripts}/**")) {
    add("unit", null, `unavailable dependency ${file}`);
    if (matches(file, "src/{browser,client,shared}/**")) add("property", null, `unavailable dependency ${file}`);
    if (matches(file, "src/shared/**")) add("mutation", null, `unavailable dependency ${file}`);
  }
}
