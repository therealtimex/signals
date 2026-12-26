# Signals as a RealTimeX Local App

Signals is distributed as a **RealTimeX Local App**. Developers can also run it from a private source checkout with `npm run dev`.

## Startup contract

| Item | Value |
|------|-------|
| **Runtime** | RealtimeX-managed Node 24.22.2 (module ABI 137), the Node the host provisions for Local Apps |
| **Command** | `{runtime.executable}` |
| **Args** | `["server.js"]` |
| **Health check** | `GET /api/health` → `{ status: "ok", app: "signals", rtx: { ... }, instance: { ..., node: { version, abi } } }` |
| **Home URL** | `http://localhost:{port}/dashboard` |
| **Default port** | `3000` (override with `--port`, `PORT`, or `RTX_PORT`) |
| **Data directory** | `~/.signals/` (override with `SIGNALS_DATA_DIR`) |

See [`rtx-local-app.example.json`](../rtx-local-app.example.json) for the marketplace v2 runtime
contract. For source-checkout QA, run the checkout as a **Signals Dev** app on the RealTimeX Dev
host with `scripts/qa/qa-local-app.mjs up` (see [Signals Dev apps](#signals-dev-apps-541)); never
repoint the canonical **Signals** app.

### Upgrading an installed app from a Node 22 build (0.2.24 or earlier)

The manifest's `args` stay `["server.js"]`; what changes is the artifact that `server.js` belongs
to and the Node that runs it. Move the Local App `command` to Node 24.22.2 **together with** the new
artifact:

- A Node 24 build refuses to start on Node 22, and a Node 22 build refuses to start on Node 24. Both
  refuse at the ABI check in `server.js`, before the database opens, so a mismatch never touches
  data.
- Rolling back is the same move in reverse: the previous artifact, with `command` back on
  Node 22.16.0.
- `GET /api/health` reports the running Node in `instance.node` (`version`, `abi`); check it after
  the switch.

A hand-deployed app whose arguments hold an absolute path to a versioned `server.js` updates that
path in its own deploy steps. That is a detail of the deployment, not of the manifest.

Back up the entire data directory, not only `data.db`: approved voice-evidence profiles are
immutable files under `writing/voice-profiles/`, with lifecycle state in that directory's
`index.json`; Personality statements, exact proposals (including unmanaged workspace prose),
bindings, and transaction journals live under `personality/`. Restore that directory as one unit;
never reconstruct immutable proposals from current workspace files. If a `.store.lock` names
another host, never delete it automatically; confirm that
the other host is no longer using the shared data directory before removing the lock manually.

Voice selection is owner-isolated. Signals no longer falls back to another contact's approved
profile, and legacy approved profiles with `ownerContactId: null` are reported as
`unclaimed_only`, never activated. To claim one, register a new version with
`upsert_voice_profile(ownerContactId=<self contact id>)`, then call `approve_voice_profile` with
durable user evidence. No profile is silently backfilled.

## Environment injection (RTX Electron)

`LocalAppsManager` injects these variables when starting Signals:

| Variable | Purpose |
|----------|---------|
| `RTX_APP_ID` | Local App UUID — enables embedded mode |
| `RTX_APP_NAME` | Display name for SDK registration |
| `RTX_PORT` | Preferred port (Signals also honors `--port`) |
| `SERVER_URL` | RealTimeX Main App API base for SDK calls |
| `REALTIMEX_BASE_URL` | Alternate API base (fallback) |

Signals Dev apps (#541) also carry variables that `scripts/qa/qa-local-app.mjs` pins at creation:

| Variable | Purpose |
|----------|---------|
| `SIGNALS_INSTANCE` | `dev` marks a Signals Dev app. Signals then refuses external effects (publish, X writes, `signals-publish` browser session, OAuth connect, SMTP probe) with HTTP 403 `DEV_INSTANCE_GUARD`, refuses to boot against `~/.signals`, and reports `instance` in `/api/health`. There is no override. |
| `SIGNALS_DEV_WORKTREE` | The checkout the Dev app's launcher shim (`scripts/qa/signals-dev-local-app-launcher`) runs `npm run dev` in. |
| `SIGNALS_SCHEDULER_ENABLED` | Pinned to `0` in Dev apps so a snapshot's scheduled jobs stay inert. |

Inherited from the desktop runtime when available: `SERVER_PORT`, `REALTIMEX_USER_DATA_PATH`, etc.

### Workflow webhook egress

When a workflow completes with **agentic router** enabled, Signals POSTs a signed `workflow.completed` event to the RealTimeX webhook ingress. The destination is resolved in this order:

1. `REALTIMEX_WEBHOOK_URL` or `SIGNALS_WEBHOOK_URL` (explicit override)
2. `{RTX server origin}/api/v1/webhook-ingress/inbound/signals-orchestrator`, where the server origin is derived from `SERVER_URL` / `REALTIMEX_BASE_URL` / `RTX_API_BASE_URL` (stripping a trailing `/cli` segment)

Dev desktops typically use `REALTIMEX_BASE_URL=http://127.0.0.1:3101/cli`, so deliveries land in the same RTX database that **Settings → Webhooks & Events** reads. Override with `REALTIMEX_WEBHOOK_URL` when ingress is hosted elsewhere.

The end of a run can be reported to Signals more than once. The receiver normally gets one message for each end (#812). If `completed` is stored before Signals has recorded that it sends the message for `failed`, the receiver gets only the one for `completed`. A message that was recorded before can still go out. These rules hold:

- `eventId` is the same in every message about one end of a run. A repeated report sends nothing, unless the receiver certainly refused the message (it refused the connection or answered outside 2xx). The next report of the same end then sends it again with the same `eventId`. `X-Webhook-Id` and `x-realtimex-delivery-id` name the delivery and are new each time.
- A run that was reported as `failed` and is completed after all normally gets a second message with `status: "completed"`, an `eventId` of its own, and `corrects: { "eventId": "…", "status": "failed" }`, which names the message it replaces. `corrects` is missing when Signals hadn't recorded the first message or the receiver had already refused it.
- A run that somebody cancelled sends no message, whatever its agent reports later. Before, the message said `status: "completed"`. The answer of the route below gives the reason in `noMessageReason`.
- `attempt` counts the tries to send this message, from 1. A receiver has nothing to do with it: it only makes sure that no try is dropped as a copy of the one before.
- A message that the receiver refused is a failed step on the page of the run, also when the run itself is completed.
- These fields are additions. A receiver that doesn't know them reads the message as before, with `runId` and `status`.

`POST /api/webhooks/workflow-completed` follows the same rule for a run that has ended: a repeated call starts no follow-on workflow a second time. It sends the message again only after a certain refusal, and otherwise answers `outboundDelivered: false`. For a run that is still at work, each call starts the follow-on workflows and sends a message, without `eventId`, as before. Only the profile pipeline has changed there: it needs contacts, so a call without any creates no run of it, and a run gets at most 50. The end of the run then starts its own.

## SDK bootstrap

On server start (`src/instrumentation.ts`), when `RTX_APP_ID` is set Signals:

1. Resolves the RTX API base from `SERVER_URL` / `REALTIMEX_BASE_URL` / `RTX_API_BASE_URL`
2. Calls `POST /sdk/register` with permissions from [`rtx-manifest.json`](../rtx-manifest.json)
3. Calls `GET /sdk/ping` to verify connectivity

### Calendar connection at startup

Before the steps above, and before the startup backfills, Signals connects to the RealTimeX
Calendar so that the Snowball Seed Scout can queue the post links it finds as Calendar proposals
(0.2.31). It does this only when RealTimeX started it with the private Calendar credential
(`REALTIMEX_CALENDAR_SUBMISSION_TOKEN`) and a loopback `REALTIMEX_CALENDAR_SUBMISSION_BASE_URL`;
otherwise it skips this step at once. Startup waits for this call:

- each attempt waits at most 5 seconds for an answer;
- if RealTimeX answers 503 because it is still starting, Signals waits 1 second and tries again,
  up to 3 attempts in all, so startup can wait about 17 seconds;
- any other answer, a timeout or a refused connection ends the step without a retry.

On the first 503 Signals logs one line,
`[calendar-connection] RealTimeX answered 503 (still starting); retrying the Calendar connect up to 2 more times, about 12 s at most.`
It names no credential, URL or response body. If the step doesn't connect, Signals still starts.

When the Scout queues posts:

- If the private Calendar credential or a loopback base URL is missing, Signals makes no connect
  call and answers at once: "Signals is not connected for verified Calendar tasks. Restart it
  through RealTimeX Local Apps."
- When the private Calendar credential and a loopback base URL are present but Signals has not yet
  confirmed its Calendar identity, it makes the same connect call first, with the same waits and
  log line. If that doesn't connect either, a deployed Scout answers that RealTimeX has not
  confirmed its Calendar identity and queues nothing; restart Signals from RealTimeX Local Apps
  and retry.

### Requested permissions

Terminal agents own open-ended intelligence: they read evidence (`get_persona_evidence`) and write conclusions (`upsert_persona`) with their own reasoning, and no `workflow_runs` row is fabricated for that compute. Signals requests `llm.chat` solely for **structured, schema-validated workflow synthesis** it orchestrates itself (persona generation; future workflow migrations per ADR-022-9) — always provenance-tracked via `workflow_runs`, never conversational.

| Permission | Why |
|------------|-----|
| `credentials.list` | Discover platform credential metadata via RTX broker |
| `credentials.use` | Use bounded credential broker for OAuth/sync |
| `webhook.trigger` | Allow RTX flows to trigger agent tasks against Signals |
| `llm.embed` | On-demand embedding for semantic search (vectors stay local in Signals) |
| `llm.chat` | Structured persona synthesis workflow (`generate_persona`) |
| `desktop.browser` | Open and use RealTimeX Browser sessions for connected platforms |
| `desktop.runtime-sessions` | Run RealTimeX terminal agents: publishing, agent workflow runs, and persona generation in terminal-agent mode |
| `workspace.personality.write` | Commit approved Personality proposals through the host's locked, recoverable transaction writer |

### Personality writer recovery

Signals never applies or recovers a Personality proposal during startup. Inspect local binding,
drift, proposal, and attempt state through `GET /api/personality/binding`; inspect capability and
permission separately through `GET /api/personality/host`. A user-triggered proposal retry first
inspects the same durable host transaction ID. If the host reports `recovery_required`, that retry
requests restore and stops; a later explicit retry may allocate a new attempt only after the host
proves `restored_failure`. If a desktop operator keeps newer workspace bytes, Signals records
`resolved_discarded`, marks the old proposal stale, and requires a new review proposal. Never edit
the Signals index or copy host before-images into `SIGNALS_DATA_DIR/personality/` by hand.

Personality-bound writing is stored only in existing JSON metadata; it adds no SQLite migration.
Signals-writing 1.0.x artifacts remain legacy-unbound and are never backfilled or revoked merely
because the first binding is applied. Version 1.1.0 and later must select the active binding and
the server stamps the complete immutable lineage. Existing and new platform targets also remain
unbound until a user records an explicit representation decision. Rolling back to a pre-binding
binary preserves the unknown JSON metadata and legacy artifacts; bound audits may safely fail the
older hash check. Restore a #379-capable binary to resume them—do not down-convert approvals or
delete target decisions.

### RealTimeX host dependency (`llm.chat`)

Persona generation records `${provider}:${model}` provenance on every `workflow_runs` row. Signals **rejects** `POST /sdk/llm/chat` responses that omit `response.provider` or `response.model` (no client-side fabrication).

Deploy Signals persona generation only with a RealTimeX Main App build that includes the SDK chat response contract (`response.provider` + `response.model` in the sync chat payload). See RTX `docs/local-apps/sdk-llm-proxy.md` §3.2 and `server/endpoints/sdk/llm.js` (tracked regression: `server/__tests__/endpoints/sdk/llm.test.js`).

## Removed embedded features (#4)

The following no longer run inside Signals:

- Cmd+K chat panel and `/api/chat` — use RealTimeX workspace threads
- In-process agent tool loops — use RTX agents + `/api/agent-tools/invoke`
- Content AI routes (`/api/content/ai-generate`) — use RTX creative flows

See `docs/rtx-agent-orchestration.md` for migration guidance.

See also `docs/realtimex-local-app.md` for the full RTX integration map.

## Removed Playwright enrichment (#5)

Profile scraping for contact enrichment no longer runs inside Signals:

- `sync-x-profiles` / `/api/platforms/x/enrich` — delegate to RTX agent-browser
- In-process scrapers (`x-scraper`, `browser-scrape` tool) — removed

Publish and engage browser flows still use Signals-managed sessions. See `docs/rtx-agent-browser-enrichment.md`.

## Modes

| Mode | Detection | Browser |
|------|-----------|---------|
| **Standalone** | No `RTX_APP_ID` | CLI opens browser after boot |
| **Embedded** | `RTX_APP_ID` set | RTX shell embeds UI; no auto-open |

## Debugging

- `GET /api/health` — lightweight probe (used by smoke tests + RTX health checks). `instance.node` reports the Node `version` and module `abi` the process runs on.
- `GET /api/rtx/status` — manifest, permissions, and last bootstrap result

## Local development

Use `nvm use` from the repository root before installing dependencies. The checked-in `.nvmrc`, release builders, and smoke tests require Node `24.22.2` / ABI `137`, matching the RealtimeX host and preventing native `better-sqlite3` ABI mismatches. The shipped runtime hard-fails on an incompatible ABI, including Node 22 (ABI `127`), but permits later Node 24 patches with ABI `137`, logging a version-drift warning instead of blocking startup.

```bash
# Standalone (default)
nvm use
npm run dev

# Simulate embedded mode against a local RTX server
RTX_APP_ID=your-local-app-uuid \
SERVER_URL=http://127.0.0.1:3001 \
RTX_PORT=3000 \
npm run dev
```

Register the app in **Settings → Local Apps** first so `/sdk/register` resolves the app id.

### Signals Dev apps (#541)

QA and agent work run each checkout as its own **Signals Dev** app on the RealTimeX Dev host
(`3101`); the installed app keeps only the canonical **Signals**. From the checkout:

```bash
node scripts/qa/qa-local-app.mjs up --cli <wrapper>   # create or reuse, start, verify the guard
node scripts/qa/qa-local-app.mjs down                 # stop + checks; keeps app, data, grants
node scripts/qa/qa-local-app.mjs remove               # delete the app and ~/.signals-dev/<slot>
node scripts/qa/qa-local-app.mjs prune [--apply]      # apps/slots whose checkout is gone
```

The rules (scoped key, `--profile snapshot`, permissions, the slice-1 migration of the old Dev
`Signals` row) are in AGENTS.md §10 and [`specs/signals-dev-local-app.md`](../specs/signals-dev-local-app.md).
`scripts/qa/provision-signals-local-app.mjs --restore-canonical` survives only as the restore path
for that migration; it is not a QA setup step.

**Agent Workflow Run QA** (issue #153) uses the same `desktop.runtime-sessions` bridge as publish.
If `POST /api/workflows/templates/{id}/run` returns `503` with a plain `Not Found` body, the
RealTimeX host at `SERVER_URL` / `RTX_API_BASE_URL` does not expose
`/sdk/desktop/runtime-sessions/*` — update or restart the RealTimeX desktop app, confirm
`desktop.runtime-sessions` is granted to the Signals Dev app, and rerun `qa-local-app.mjs up` if
needed. Do not modify the canonical app.

**Agent workflow preflight** (issue #157):

1. Signals Local App **running** (`curl -s http://localhost:3000/api/health` — use your actual port).
2. Plugin workspace provision deployed with `realtimex-signals` skill: `node scripts/qa/verify-signals-plugin-provision.mjs`.
3. Run a built-in template → **Run Agent**; confirm the RTX thread brief `Signals base URL` matches step 1 and the agent can `GET {base}/api/agent-tools`.

### Embedded-host QA (`generate_persona`)

Unit tests mock RTX chat. To verify persisted `provider:model` provenance against a real owned RTX dev host:

1. **RTX co-requisite worktree** (not the main checkout — `rtxtest` refuses main):
   ```bash
   RTX_REPO="$PWD/../../worktrees/realtimex-ai-app-issue-64-sdk-llm-chat-provenance"
   RTXTEST="$PWD/../../.claude/skills/rtx-test-runner/scripts/bin/rtxtest"
   RTXTEST_TARGET=local node "$RTXTEST" dev up --repo "$RTX_REPO" --electron-no-sandbox
   ```
   Branch: `issue-64-sdk-llm-chat-provenance` @ MR !1684 (`response.provider` + `response.model` on `POST /sdk/llm/chat`).

2. **Signals Local App permissions** — grant `llm.chat` (and keep `llm.embed`) for the Signals app in **Settings → Local Apps**. Canonical Marketplace-managed app id: `b74ecb1d-f174-5832-b8bb-d0fecd88302a`. The legacy hand-deployed app `47e45f71-3279-42f5-8e95-731de01b6eae` is disabled as **Signals (hand-deploy)** and kept only for rollback. `provision-signals-local-app.mjs --restore-canonical` is intended for the Dev profile, but explicit --db or RTX_DB_PATH writes to whatever database is given, with no path guard. The restore refuses a database containing the managed row, or a legacy row that a plugin manages. These are its only row-protection guards, checked atomically with the write.

3. **Chat provider** — the RTX host must return a successful chat with `response.provider` and `response.model` (probe: `POST /sdk/llm/chat` with `x-app-id`).

4. **Run embedded QA** from the Signals worktree:
   ```bash
   ./scripts/qa/run-embedded-generate-persona.sh --prime-llm
   ```
   `--prime-llm` fetches a LiteLLM virtual key from the canonical signed-in dev profile, persists it to the worktree DB, restarts the owned RTX dev session, then runs the gated vitest project. Manual alternative: `node "$RTX_REPO/scripts/qa/persist-embedded-llm-credentials.mjs"` then restart RTX dev.

   Or explicitly: `SIGNALS_EMBEDDED_QA=1 RTX_APP_ID=... SERVER_URL=http://127.0.0.1:<port> npx vitest run --project embedded src/lib/workflows/generate-persona.embedded.test.ts`

`SERVER_URL` defaults to `RTX_REPO/tmp/dev-runtime/endpoints.json` → `serverUrl` when the owned dev session is running.

## References

- Integration map: [`docs/realtimex-local-app.md`](./realtimex-local-app.md)
- Epic #1 / issue #2
- RTX: [Local Apps architecture](https://rtgit.rta.vn/rtlab/rtwebteam/realtimex-ai-app/-/blob/realtimex-dev/docs/local-apps/architecture.md)
- RTX: `frontend/src/electron/features/local-apps/LocalAppsManager.cjs`
