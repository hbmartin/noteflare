# Architecture overview

This guide is for engineers who are new to the codebase. It explains how NoteFlare is put together, which component is authoritative for which data, and how a request or an edit moves through the system. It describes structure, not every rule. For deeper material, see [Operations › System model](OPERATIONS.md#system-model), the [table and computed-data architecture](implementation/architecture.md), and [Contributing](../CONTRIBUTING.md).

NoteFlare is a self-hosted, collaborative wiki. Each installation serves one private workspace and runs entirely in the owner's Cloudflare account. The design rests on three ideas:

1. **Each collaborative object has one authority.** Every document or diagram _epoch_ has its own Durable Object (DO), and so does every table. That object orders writes and holds the newest state.
2. **D1 holds metadata and projections.** Search, backlinks, mentions, task lists and API block indexes in D1 are derived from the authorities. They can lag behind, and they can be rebuilt.
3. **Background work is recorded in D1 first.** Jobs, outbox rows and platform intents are committed to D1 before anything runs. Workflows, Queues, alarms and cron only carry that work out, so a lost wakeup delays work but does not lose it.

The codebase intentionally has no ORM, Redis, Postgres, custom WebSocket protocol or repository layer. Queries are raw SQL against D1 and DO SQLite.

---

## 1. System at a glance

```mermaid
flowchart LR
  subgraph Clients
    SPA["Browser SPA<br/>React · BlockNote · React Flow · Yjs"]
    SW["Service worker<br/>offline app shell"]
    IDB[("IndexedDB<br/>document copies")]
    Ext["Integrations<br/>/v1 API · MCP · ChatGPT · Slack"]
  end

  subgraph Edge["Main Worker: src/worker/index.ts"]
    Router["Hono router<br/>/api · /v1 · /mcp · /oauth · /share"]
    Party["PartyServer router<br/>/parties/*"]
    Cron["scheduled()<br/>every 15 min"]
    QC["queue() consumer"]
  end

  subgraph DOs["Durable Objects (SQLite-backed)"]
    DocDO["Document<br/>one per page~epoch"]
    TblDO["TableAuthority<br/>one per table"]
    WsDO["WorkspaceEvents<br/>one per workspace"]
    PlatDO["PlatformCoordinator"]
    PwDO["PasswordCrypto"]
  end

  D1[("D1<br/>metadata · FTS5 · projections · work queues")]
  R2[("R2<br/>snapshots · versions · attachments")]
  WF["Workflows<br/>NotesJobWorkflow"]
  Q["Queue + DLQ<br/>delivery"]
  Pub["Public Worker<br/>published sites · shares · forms"]
  Opt["Optional services<br/>Vectorize · Workers AI · Images ·<br/>Browser Rendering · OpenAI"]

  SPA <--> SW
  SPA <--> IDB
  SPA -- HTTPS --> Router
  SPA -- WebSocket --> Party
  Ext --> Router
  Party --> DocDO & WsDO
  Router --> TblDO & PwDO & D1 & R2 & WF & PlatDO & Opt
  DocDO --> R2 & D1
  TblDO --> D1
  WF --> D1 & R2
  Router -- outbox --> Q
  Q --> QC
  Cron --> D1 & PlatDO
  PlatDO --> Q
  QC --> Opt
  Pub --> D1 & R2 & DocDO & TblDO
```

The main Worker is a single deployable unit. It serves the static SPA through the `ASSETS` binding, the JSON API, the realtime WebSocket endpoints, the Queue consumer and the cron handler. An optional second Worker, `src/worker/public-worker.ts` (configured in `wrangler.public.jsonc`), serves anonymous traffic on a separate hostname. It reuses the main Worker's Durable Objects through `script_name` bindings.

### Cloudflare bindings

| Binding                                     | Resource                                      | Role                                                             |
| ------------------------------------------- | --------------------------------------------- | ---------------------------------------------------------------- |
| `DB`                                        | D1                                            | Accounts, membership, page tree, projections, comments, queues   |
| `BUCKET`                                    | R2                                            | Document snapshots, immutable versions, attachments, job outputs |
| `PUBLICATIONS_BUCKET`, `AUDIT_BUCKET`       | R2 (optional)                                 | Built public sites; archived audit logs                          |
| `DOCUMENT`                                  | DO `Document`                                 | Yjs room for one document or diagram epoch                       |
| `TABLE`                                     | DO `TableAuthority`                           | Ordered command log and state for one table                      |
| `WORKSPACE_EVENTS`                          | DO `WorkspaceEvents`                          | Page-tree invalidation fan-out and realtime access fences        |
| `PLATFORM`                                  | DO `PlatformCoordinator`                      | Schedules optional platform jobs                                 |
| `PASSWORD_CRYPTO`                           | DO `PasswordCrypto`                           | Stateless password hashing, isolated from request CPU            |
| `NOTES_WORKFLOW`                            | Workflow `NotesJobWorkflow`                   | Resumable import, export, clone, migration and reindex jobs      |
| `DELIVERY_QUEUE`                            | Queue (with DLQ)                              | Slack, webhook, notification and platform deliveries             |
| `ASSETS`                                    | Static assets                                 | Built SPA and `sw.js`                                            |
| `AI`, `SEMANTIC_INDEX`, `IMAGES`, `BROWSER` | Workers AI, Vectorize, Images, Browser (opt.) | Semantic search, image derivatives, PDF rendering                |
| `OBSERVABILITY`                             | Analytics Engine                              | Request, queue and job metrics                                   |
| `API_*_LIMIT`, `CLIENT_TELEMETRY_*`         | Rate limiting                                 | Per-user and per-source request budgets                          |

Environment variables in `wrangler.jsonc` `vars` act as feature flags, for example `TABLE_AUTHORITY_ENABLED` and `OFFLINE_EDITING_ENABLED`. Their meanings and rollout gates are in [Flags](FLAGS.md) and [Configuration](CONFIGURATION.md).

---

## 2. Repository layout

```mermaid
flowchart TB
  client["src/client<br/>React SPA, editors, settings UI"]
  plugin["src/plugin-ui<br/>embedded MCP / ChatGPT editor"]
  shared["src/shared<br/>types, protocols, validation,<br/>projections, formula engine"]
  worker["src/worker<br/>HTTP API, DOs, jobs, integrations"]
  mig["migrations/<br/>forward-only D1 SQL"]
  scripts["scripts/<br/>build, deploy, migrate, verify"]
  tests["tests/<br/>Playwright e2e"]

  client --> shared
  plugin --> shared
  worker --> shared
  worker -. "serves bundle" .-> plugin
  scripts -. "applies" .-> mig
  tests -. "drive" .-> client
```

`src/shared` is the contract layer. It holds wire types (`types.ts`, `table-protocol.ts`), document projection logic, the formula engine and the Notion-Markdown converters. Browser and Worker import the same code, so validation and projections match on both sides. Unit tests sit next to the code (`*.test.ts`). Worker integration tests (`*.integration.test.ts`) run in the Workers runtime through `@cloudflare/vitest-plugin`.

A few files are large and central:

| File                             | What lives there                                                           |
| -------------------------------- | -------------------------------------------------------------------------- |
| `src/worker/index.ts`            | Worker entry: Hono routes, realtime handshake, `fetch`/`scheduled`/`queue` |
| `src/worker/document.ts`         | `Document` DO: Yjs persistence, compaction, versions, restore              |
| `src/worker/table-authority.ts`  | `TableAuthority` DO: commands, receipts, computed values, D1 projection    |
| `src/worker/jobs.ts`             | `NotesJobWorkflow`, job lifecycle, outbox sweep and Queue consumption      |
| `src/worker/workspace-events.ts` | `WorkspaceEvents` DO: event stream and realtime access fences              |
| `src/client/App.tsx`             | SPA shell: navigation, page routing, workspace-level state                 |
| `src/client/collaboration.ts`    | Yjs providers, IndexedDB persistence, workspace event connection           |

---

## 3. Life of an HTTP request

Every request passes through the same pipeline in the default export of `src/worker/index.ts` before it reaches a route handler.

```mermaid
flowchart TD
  A[Incoming request] --> B["withObservabilityContext<br/>request ID, ray ID, tracing span"]
  B --> C{"Canonical<br/>redirect?"}
  C -- yes --> R1[307 to canonical origin]
  C -- no --> D["withUsage + withAuditRequest<br/>metering and audit context"]
  D --> E["enforceAccessBoundary<br/>Cloudflare Access when AUTH_MODE=access_required"]
  E --> F["verifyPublicChallenge<br/>Turnstile on public input surfaces"]
  F --> G{"/parties/* ?"}
  G -- yes --> H["handlePartyRequest<br/>authorize, then route to DO"]
  G -- no --> I["withRealtimeAccessTracking<br/>then Hono app.fetch"]
  I --> J["Route handler<br/>requireMember → pageForMember → SQL / DO call"]
  J --> K["Response decoration<br/>x-request-id, noindex, metrics"]
  K --> L{"Mutation and<br/>platform features on?"}
  L -- yes --> M[Background wakePlatform]
  L -- no --> N[Return]
  M --> N
```

Some conventions are enforced mechanically:

- **Middleware registration goes through `registerMetricMiddleware`.** Semgrep rules in `.semgrep/middleware.yml` (`pnpm check:middleware`) reject direct `app.use`, aliasing, new Hono apps and routes with more than one handler. This keeps route-level metric names accurate.
- **Authorization is explicit in each handler.** `requireMember` resolves the session, workspace and role (`owner`, `editor` or `viewer`). `pageForMember` and `spaceForMember` apply space membership and private-space visibility. The only global Hono middleware records metric route names, so no middleware performs authorization for you.
- **Page visibility is written once.** `src/worker/page-visibility.ts` owns the SQL for which pages a principal can see: `pageStateSql` (never a staged import; archived pages and templates by option) for every principal, `spaceVisibleSql` and `spaceEditableSql` for members, and `memberPageVisibleSql` combining them. Semgrep rules in `.semgrep/access.yml` (`pnpm check:access`) reject hand-written `import_job_id IS NULL` and space-visibility predicates elsewhere in the Worker. A query that deliberately needs different rules keeps its SQL with a `nosemgrep: page-visibility-inline -- <reason>` comment, and a unit test rejects opt-outs without a reason.
- **Paged lists sort by a unique key last.** An `OFFSET` page ends its `ORDER BY` with the row id, and a row-value cursor such as `(created_at, id) > (?, ?)` ends with it too, so rows that share a timestamp are never skipped or repeated between pages. Semgrep rules in `.semgrep/pagination.yml` (`pnpm check:pagination`) reject `OFFSET` pages with no `ORDER BY`, and paged queries whose last key is not named `id`. A query that is unique by another key needs a `nosemgrep` comment that says why. The rules match SQL text, so they are a heuristic. They miss an `ORDER BY` built at runtime, and they do not check that a cursor's `ORDER BY` uses the same columns as its comparison.
- **Errors use `HttpError(status, code, message)`.** They are serialized to `{ error: { code, message, details } }`. Unexpected errors are logged and returned as a generic 500.
- **Read replication is opt-in per route.** `read-session.ts` routes chosen read paths (`tree`, `backlinks`, `search`, `v1`) through a D1 session when `D1_READ_REPLICATION_ENABLED` is set.

---

## 4. Where state lives

Most recovery and correctness questions come down to one thing: which store is authoritative for the data in question.

```mermaid
flowchart LR
  subgraph Authoritative
    DOSQL[("Document DO SQLite<br/>Yjs update log since last snapshot")]
    R2S[("R2<br/>current snapshot + immutable versions")]
    TSQL[("TableAuthority SQLite<br/>rows, cells, views, receipts, events")]
    D1A[("D1 core<br/>users, sessions, members, spaces,<br/>page metadata, comments, jobs, outbox")]
  end

  subgraph Derived["Derived (rebuildable, may lag)"]
    D1P[("D1 projections<br/>FTS5 search, page_references,<br/>member_mentions, api_blocks,<br/>transclusions, table_* mirrors")]
    VEC[("Vectorize<br/>semantic chunks")]
    PUBR2[("Publications R2<br/>built public sites")]
  end

  DOSQL -- "compaction ~30 s" --> R2S
  DOSQL -- "compaction" --> D1P
  TSQL -- "projection events" --> D1P
  D1P -- "platform jobs" --> VEC
  D1A -- "publication builds" --> PUBR2
```

| Fact                        | Authoritative store                       | Notes                                                  |
| --------------------------- | ----------------------------------------- | ------------------------------------------------------ |
| Document or diagram content | R2 snapshot **plus** DO SQLite update log | Neither half is enough alone                           |
| Table rows and schema       | `TableAuthority` SQLite                   | D1 `table_*` rows are a projection when the flag is on |
| Page tree, titles, spaces   | D1 `pages`, `spaces`                      | Changes are broadcast through `WorkspaceEvents`        |
| Search, backlinks, mentions | Derived in D1                             | Updated on compaction, not on every keystroke          |
| Comments                    | D1 `comment_threads`, `comments`          | Anchors are marks inside the Yjs document              |
| Identity and sessions       | D1 (Better Auth tables)                   | Passkeys, TOTP and recovery codes                      |

The full plane table and recovery procedures are in [Operations](OPERATIONS.md#system-model) and [Backup and recovery](BACKUP_AND_RECOVERY.md).

---

## 5. Collaborative documents and diagrams

Documents (BlockNote) and diagrams (React Flow) are both Yjs documents served by the `Document` class. That class extends PartyServer's `YServer` with `hibernate: true`. The room name is `<pageId>~<contentEpoch>`. Restoring a version creates a **new epoch**, and therefore a new room. The old room is retired, so stale clients get `409 stale_epoch` and reload.

### Connecting

```mermaid
sequenceDiagram
  autonumber
  participant B as Browser (YPartyKitProvider)
  participant W as Worker handlePartyRequest
  participant D1 as D1
  participant WE as WorkspaceEvents DO
  participant DO as Document DO (page~epoch)

  B->>W: GET /parties/document/page~epoch (WebSocket upgrade, cookie)
  W->>D1: requireMember + pageForMember
  W->>W: check content_epoch == epoch
  W->>WE: registerRealtimeRoom → auth generation
  W->>D1: re-read member and page (race guard)
  W->>DO: routePartykitRequest with x-notes-user-id, role,<br/>expires-at (≤5 min), auth-generation headers
  DO->>DO: onConnect: ≤30 connections, generation ≥ fence
  DO-->>B: Yjs sync step 1/2 + awareness
  Note over B,DO: The client reconnects before the grant expires to renew authorization
```

The Worker strips any client-supplied `x-notes-*` headers and sets them itself. The DO trusts only those headers. Viewers and diagram `mode=read` connections are read-only inside the DO (`isReadOnly`).

### Persistence path

```mermaid
flowchart LR
  K[Keystroke] --> Y["Client Y.Doc<br/>+ IndexedDB copy"]
  Y -- "WebSocket update" --> DO["Document DO<br/>in-memory Y.Doc"]
  DO -- "bufferUpdate" --> BUF[Pending updates]
  BUF -- "onSave debounce<br/>1 s wait / 5 s max" --> LOG[("SQLite update_events<br/>+ update_chunks ~1 MiB")]
  LOG -- "alarm ~30 s<br/>compactOnce" --> SNAP[("R2 current snapshot")]
  LOG --> PROJ["D1 batch: search text, headings,<br/>references, mentions, transclusions,<br/>api_blocks, webhook events"]
  LOG -- "every 15 min" --> VER[("R2 immutable version<br/>+ page_versions row")]
  PROJ --> WEV["WorkspaceEvents broadcast<br/>+ notification / webhook outbox"]
```

Key properties:

- **Durability window.** An edit is durable in DO SQLite within the five-second maximum debounce. A crash inside that window can lose in-memory server state, but the client's IndexedDB copy re-syncs it on reconnect.
- **Load.** `onLoad` applies the R2 snapshot and then replays every logged update after `snapshot_seq`.
- **Size limits.** Editors are warned at 16 MiB. At 24 MiB the DO sets a _sticky_ read-only flag, which only a version restore clears.
- **Versions.** The DO prunes automatic versions that are older than 30 days or beyond the newest 200.
- **REST and MCP edits** do not bypass the DO. `/v1` block mutations and MCP writes are sent to the same room through `onRequest`, with operation-ID receipts (`api_operation_inputs`) that make retries idempotent.

### Room lifecycle

```mermaid
stateDiagram-v2
  [*] --> Idle: first connection or API call
  Idle --> Active: onStart + onLoad
  Active --> Hibernated: no messages (WebSockets kept)
  Hibernated --> Active: message or alarm
  Active --> ReadOnly: snapshot ≥ 24 MiB
  Active --> Archiving: page archived
  Archiving --> Idle: connections closed, snapshot flushed
  Active --> Retired: version restored, new epoch created
  ReadOnly --> Retired: version restored
  Retired --> Purged: permanent deletion job
  Purged --> [*]
```

### Offline behaviour differs by page kind

| Page kind | Client persistence                             | Edits while disconnected                    |
| --------- | ---------------------------------------------- | ------------------------------------------- |
| Document  | IndexedDB, keyed `workspace:page:epoch:schema` | Allowed (when `OFFLINE_EDITING_ENABLED`)    |
| Diagram   | In-memory only                                 | Blocked until a server sync completes       |
| Table     | Per-cell drafts (`cell-drafts.ts`)             | Drafts are kept; commits need the authority |

---

## 6. Workspace events and access revocation

`WorkspaceEvents` is also a `YServer`, but clients use it as a read-only broadcast channel, not a shared document. It pushes `pages-upserted`, `pages-removed`, `task-list-invalidated`, `workspace-invalidated` and similar events (`WorkspaceEvent` in `src/shared/types.ts`). It keeps durable stream positions, so a reconnecting client can tell whether it missed anything. It holds **no authoritative data**. Losing one costs freshness, not content.

It is also the **fence** for realtime access. D1 triggers on sessions, membership, space, and page-lock changes increase a per-workspace revision in `realtime_revocations`, and record in `realtime_revocation_scopes` whom that revision affects. When the request finishes, `withRealtimeAccessTracking` pushes it out to every registered room:

```mermaid
sequenceDiagram
  participant O as Owner action (remove member, change role)
  participant D1 as D1 realtime_revocations
  participant WE as WorkspaceEvents DO
  participant DO as Document / Table DOs
  participant C as Affected clients

  O->>D1: membership write → trigger: revision + 1
  O->>WE: after request: /revoke-rooms (generation = revision)
  WE->>DO: raise each registered room's fence
  DO->>C: close 4403 "Access changed"
  C->>C: reconnect → full re-authorization
  WE-->>D1: completed_revision = revision
  Note over D1,WE: If fan-out fails, the cron drains pending revisions,<br/>and new handshakes block until the fence completes
```

Each grant carries its user, session, and the revision it was issued at. A room closes a socket only if the workspace fence, or a fence for that socket's user or session, is above that revision:

- **Session**: deleting a session row. Signing out one device leaves the member's other devices connected.
- **User**: the member's workspace role, space role, or space membership changes.
- **Workspace**: space visibility, a page moving between spaces, or an account protection reset. These fence everyone, as every revision did before scopes existed.
- **Page**: locking or unlocking. The page's document room rereads the lock and switches open editors to read-only, or back, in place. Nobody reconnects.

The coordinator reads the scopes for every revision since its last import. A failed read or an oversized batch falls back to a workspace fence. A grant issued before an unrelated revocation still connects. Fences live in each room's SQLite storage, so they survive hibernation. Spent scope rows are pruned once every grant they could stop has expired.

Because WebSocket grants also expire after at most five minutes, a missed fence is bounded in time.

---

## 7. Tables

Table pages use a separate authority, `TableAuthority`, keyed by table page ID. It is a plain `DurableObject` that keeps rows, cells, properties, views, receipts and an ordered `events` log in its own SQLite. It does not use Yjs. Clients read through HTTP query endpoints and write with commands. A table WebSocket carries only readiness and invalidation signals.

```mermaid
sequenceDiagram
  autonumber
  participant C as Client (CollaborativeTablePage)
  participant W as Worker /api/tables/:id/*
  participant T as TableAuthority DO
  participant D1 as D1 projections

  C->>W: POST commands {operationId, command}
  W->>W: requireMember + host/source page authorization
  W->>T: fetch with x-table-actor + HMAC x-table-signature
  T->>T: verify signature, check receipts (actor, operationId)
  T->>T: apply in SQLite txn, recompute formulas, revision++
  T-->>W: result + revision
  W-->>C: 200 result
  T--)D1: replay projection_steps (alarm, resumable)
  T--)C: socket "table-changed" → client re-queries
```

- **Signed actors.** The Worker signs a short-lived actor (user, role, deadline) with `BETTER_AUTH_SECRET`. The DO refuses unsigned or expired calls, so request bodies cannot claim trusted context.
- **Projection is durable and replayable.** Large changes are split into `projection_steps` that resume after failure. D1 never overwrites a newer revision.
- **Flagged rollout.** With `TABLE_AUTHORITY_ENABLED=false`, legacy D1-backed tables stay in use, with leases. Migration is explicit and fenced.
- **Formulas** run in the pure `src/shared/formula` engine, which both browser previews and the authority use. See the [computed data architecture](implementation/architecture.md).

---

## 8. Background work

There are four asynchronous mechanisms. Each has one clear job, and all of them read their real state from D1.

```mermaid
flowchart TB
  subgraph Triggers
    U[User / API mutation]
    CR["Cron */15 * * * *"]
  end

  subgraph D1Intents["D1: durable intent"]
    JOBS[(jobs)]
    OUT[(outbox)]
    PJ[(platform_jobs)]
    DEL[(deletion_jobs, archive targets, reminders, ...)]
  end

  U --> JOBS & OUT & PJ & DEL
  JOBS -- "create instance" --> WF["NotesJobWorkflow<br/>import · export · template_clone ·<br/>comment_migration · search_reindex"]
  OUT -- "enqueue {outboxId}" --> Q[[DELIVERY_QUEUE]]
  PJ -- "wakePlatform" --> PC["PlatformCoordinator DO<br/>alarm-phased dispatch"]
  PC -- "enqueue {platformJobId}" --> Q
  Q --> QC{"queue()"}
  QC -- outbox --> DLV["Slack · webhooks · notifications"]
  QC -- platform --> PH["semantic · publication · hostname ·<br/>image · key-rotation handlers"]
  Q -. "after 5 retries" .-> DLQ[[Dead-letter queue]]
  CR --> SWEEP["Named maintenance tasks<br/>deletion, archive disconnects, outbox sweep,<br/>reminders, digests, pruning, recoverQueuedJobs,<br/>wakePlatform"]
  SWEEP --> JOBS & OUT & PJ & DEL
```

| Mechanism               | Use it for                                                    | Source of truth                          |
| ----------------------- | ------------------------------------------------------------- | ---------------------------------------- |
| **Workflows**           | Long, multi-step, user-visible jobs with progress and cancel  | D1 `jobs` (attempt, status, progress)    |
| **Outbox + Queue**      | At-least-once delivery to external systems                    | D1 `outbox` and per-topic receipt tables |
| **PlatformCoordinator** | Optional platform features with their own pacing and cooldown | D1 `platform_jobs`                       |
| **Cron (`scheduled`)**  | Retries, recovery, retention and pruning                      | The D1 tables listed above               |

### Transactional outbox

```mermaid
sequenceDiagram
  participant H as Handler or DO
  participant D1 as D1
  participant Q as DELIVERY_QUEUE
  participant C as queue() consumer
  participant X as Slack / webhook endpoint

  H->>D1: one batch: domain write + INSERT outbox(topic, payload)
  H--)Q: send {outboxId} (best effort)
  Q->>C: deliver batch (≤10)
  C->>D1: claim row (lease) and check receipts
  C->>X: send
  alt success
    C->>D1: mark delivered, write receipt
  else rate limit or in progress
    C->>Q: retry after Retry-After
  else other failure
    C->>Q: retry with exponential backoff (≤300 s)
  end
  Note over D1,Q: If the send is lost, the cron outbox sweep re-enqueues pending rows
```

Outbox topics include `notification`, `webhook_event`, `webhook_delivery` and about twenty `slack_*` topics: unfurls, digests, thread replies, captures, shares and more. Handlers must be idempotent, because Queue delivery is at least once.

> **The cron is load-bearing.** It closes connections to archived pages, finishes permanent deletions, recovers stuck jobs and re-drives the outbox. Disabling it leaks Durable Objects and R2 objects. See [Operations](OPERATIONS.md#the-cron-is-load-bearing).

---

## 9. Identity and external surfaces

```mermaid
flowchart LR
  subgraph Principals
    M[Member in browser]
    IT[Integration token holder]
    OA[OAuth client: MCP / ChatGPT]
    SL[Slack user]
    AN[Anonymous visitor]
  end

  subgraph Auth
    BA["Better Auth session<br/>password via PasswordCrypto DO,<br/>passkey, TOTP, recovery codes"]
    CFA["Cloudflare Access<br/>(AUTH_MODE=access_required)"]
    TOK["Bearer integration token"]
    OAUTH["/oauth/* authorization server<br/>scoped access tokens"]
    SIG["Slack request signature<br/>+ verified user link"]
    SHARE["Share key / publication<br/>+ optional Turnstile"]
  end

  subgraph Surfaces
    API["/api/* SPA API"]
    PARTY["/parties/* realtime"]
    V1["/v1/* Notion-shaped API<br/>+ signed webhooks"]
    MCP["/mcp tools + plugin-ui"]
    SLK["/api/slack/* events, commands,<br/>interactions"]
    PUB["/share/* and Public Worker<br/>sites, shares, forms"]
  end

  M --> BA --> API & PARTY
  M --> CFA --> BA
  IT --> TOK --> V1
  OA --> OAUTH --> MCP
  SL --> SIG --> SLK
  AN --> SHARE --> PUB
```

- **Bootstrap.** The first owner is created with a private `BOOTSTRAP_TOKEN`. After that, members join by invitation. Account protection (passkey or authenticator, plus recovery codes) is required. See [Account security](ACCOUNT_SECURITY.md).
- **Password hashing** runs in a dedicated, stateless `PasswordCrypto` DO, so expensive hashing does not consume request CPU. See [Password cryptography](PASSWORD_CRYPTO.md).
- **Every caller resolves to a user.** OAuth/MCP clients and linked Slack users act as a member. A `/v1` integration acts as its own bot user, limited to the pages it was granted. Space and page permissions then apply in the same way as for the browser. `/v1` follows the Notion API shape (see [API compatibility](API_COMPATIBILITY.md)). MCP and the embedded `src/plugin-ui` editor are covered in [Integrations](INTEGRATIONS.md) and the [ChatGPT plugin](CHATGPT_PLUGIN.md).
- **AI writing** calls the OpenAI Responses API with explicit, member-selected sources. It is funded either by an owner-configured API key or by a connected ChatGPT account. Optional semantic retrieval uses Workers AI and Vectorize. See [AI writing](AI_WRITING.md).

---

## 10. Client architecture

```mermaid
flowchart TB
  main["main.tsx<br/>telemetry, chunk recovery,<br/>service worker registration"] --> startup["Startup<br/>browser feature check"]
  startup --> app["App.tsx<br/>session, workspace tree, routing"]
  app --> ws["WorkspaceUI / WorkspaceTree"]
  app --> pages{Page kind}
  pages --> ed["EditorPage<br/>BlockNote + y-prosemirror"]
  pages --> dg["DiagramPage<br/>React Flow + Yjs"]
  pages --> tb["CollaborativeTablePage / TablePage<br/>query + commands"]
  app --> views["TasksView · SearchView ·<br/>ActivityView · Settings"]

  ed & dg --> collab["collaboration.ts<br/>Y.Doc + YPartyKitProvider"]
  collab --> idb[("y-indexeddb<br/>documents only")]
  app --> wsconn["workspace-events connection<br/>(read-only Yjs channel)"]
  tb --> tconn["table-connection.ts<br/>invalidation WebSocket"]
  ed & dg & tb & views --> api["api.ts<br/>fetch /api/*"]
```

- The SPA is plain React 19 with hand-written components and CSS. `MantineProvider` is there mainly for BlockNote's UI. There is no client router library or global state library. `App.tsx` handles navigation, and each page owns its connection lifecycle.
- `@blocknote/core`, `@blocknote/react` and `y-prosemirror` are patched (`patches/`). Upgrade them carefully.
- `scripts/build-offline-worker.mjs` generates `sw.js` from the Vite manifest, so the app shell can start offline.
- In-flight mutations are counted (`pending-work.ts`). Unload warnings and automatic chunk-reload recovery respect that count. Comment and cell drafts are persisted locally, so they survive reloads.

---

## 11. Build, test and deploy

```mermaid
flowchart LR
  subgraph Check["pnpm check (CI and release gate)"]
    direction TB
    f["format · OpenAPI · docs · lint"] --> sg[Semgrep middleware/deploy]
    sg --> tc[typecheck ×5]
    tc --> ut["unit tests<br/>vitest + jsdom"]
    ut --> wt["worker tests<br/>vitest Workers pool"]
    wt --> dc["fallow dead code ·<br/>binding types"]
    dc --> b["build app + both<br/>Worker dry runs"]
  end

  PR[Pull request] --> Check
  Check --> main[Merge to main]
  main --> gate["Deploy workflow<br/>release gate re-runs check"]
  gate --> q["Migration quiescence gate"]
  q --> live["deploy:platform --dry-run --check-live"]
  live --> migr["Apply D1 migrations<br/>pnpm db:remote"]
  migr --> dep["Deploy main + public Workers"]
  Night["Nightly"] --> e2e["Playwright cross-browser,<br/>30-connection realtime load"]
```

- **Migrations** in `migrations/` are forward-only and numbered (more than 120 so far). Some require quiescence before deploy. The deploy workflow detects these and blocks on them. See [Upgrading](UPGRADING.md).
- **Test tiers.** Use `pnpm test:unit` for pure logic and React components, `pnpm test:worker` for DOs, D1 and Queues inside Miniflare, and `pnpm test:e2e` for full browser flows against a local Worker.
- **Deployment** targets are the browser one-click flow and the manual or CI path. Both are described in [Deployment](DEPLOYMENT.md) and [Continuous deployment](CONTINUOUS_DEPLOYMENT.md).
- **Observability.** Structured logs, traces and Analytics Engine metrics share a correlation ID that crosses `fetch`, DO, Workflow and Queue boundaries. See [Observability](OBSERVABILITY.md).

---

## 12. Patterns to recognize

These patterns appear throughout the codebase. Recognizing them makes unfamiliar code easier to read.

| Pattern                       | What it looks like                                                    | Why it exists                                             |
| ----------------------------- | --------------------------------------------------------------------- | --------------------------------------------------------- |
| **Authority + projection**    | A DO commits, then a replayable step updates D1                       | D1 can lag or fail without losing user data               |
| **Operation-ID receipts**     | `operationId` on mutations; `*_receipts` tables                       | Safe client and Queue retries; exactly-once effects       |
| **Generations and fences**    | `auth_generation`, `content_epoch`, `attempt`, revision stamps        | Late or superseded work cannot overwrite newer state      |
| **Leases and claims**         | `claim_token`, `lease_until`, `lease_token` columns                   | Concurrent consumers and crashed workers recover safely   |
| **Intent first, wake second** | Insert a D1 row, then best-effort enqueue or alarm                    | A lost wakeup only delays work, because cron re-drives it |
| **Fail closed**               | Missing auth headers, expired grants and unknown versions are refused | Security boundaries never default open                    |
| **Feature flags as vars**     | `*_ENABLED` strings in `wrangler.jsonc`                               | Code ships dark, and rollout is a configuration change    |

When you change code, check which side of the authority/projection line it sits on. Writing to an authority is a correctness change. Writing to a projection is a freshness change. Mixing the two up is the most common source of subtle bugs in this codebase.

## Further reading

- [Operations](OPERATIONS.md): queues, leases, repair and the full system model.
- [Table and computed-data architecture](implementation/architecture.md).
- [Cloudflare platform release](implementation/cloudflare-platform-release.md) and [retrieval](implementation/cloudflare-retrieval.md).
- [Historical research](research/README.md): why Yjs on Durable Objects was chosen.
- [Roadmap](roadmap/README.md): phase-by-phase scope and exit criteria.
