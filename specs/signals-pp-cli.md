# signals-pp-cli — Agent-Native CRM CLI (Printing Press)

**Status:** Approved (System Design, 2026-08-19) — Dev implements exactly this surface; contract changes go back through design.
**Issue:** [#174](https://github.com/therealtimex/signals/issues/174) · **Related:** [#21](https://github.com/therealtimex/signals/issues/21) `realtimex-signals` skill · [#172](https://github.com/therealtimex/signals/issues/172) thread-attached pipelines · [#118](https://github.com/therealtimex/signals/issues/118) publish lane
**Generator:** [CLI Printing Press](https://github.com/mvanhorn/cli-printing-press)
**Parents:** [`docs/agent-tools.md`](../docs/agent-tools.md), [`src/lib/workflows/template-brief.ts`](../src/lib/workflows/template-brief.ts), `.claude/skills/realtimex-signals/`
**Build precedent:** [therealtimex/realtimex-sdk](https://github.com/therealtimex/realtimex-sdk) (`generate-skill.mjs` + Printing Press); RTX app [`scripts/dev-sdk-build.mjs`](https://github.com/therealtimex/realtimex/blob/main/scripts/dev-sdk-build.mjs)

---

## 1. Problem

Agent workflow templates (prospecting, enrichment, etc.) reliably complete **research** but fail **write-back** to Signals:

1. Agent stages `workflow-runs/<runId>/contacts.csv` (and `.json`) in the RTX workspace.
2. Agent must rediscover the Signals base URL, load the agent-tools manifest, and loop `POST /api/agent-tools/invoke` per row.
3. When Signals is unreachable, the `realtimex-signals` skill is missing, or the agent improvises platform commands (`realtimex-pp-cli list-local-apps` → `403 LOCAL_APP_PEER_MANAGEMENT_FORBIDDEN`), research completes but **CRM stays empty**.

Observed failure (Aug 2026): 24 fintech contacts researched and staged; zero records created.

#172 introduces thread-attached **pipeline** workflows with `code` / `llm` / `agent` executors. The **agent lane** (gallery templates → brief → terminal agent) needs a deterministic **commit step** separate from open-ended CRM playbooks.

---

## 2. Doctrine

| Layer | Owner | Responsibility |
|-------|-------|----------------|
| **Signals server** | Local App | Source of truth; `/api/agent-tools` manifest + invoke |
| **`signals-pp-cli`** | Printed domain CLI | Agent-native CRM operations + compound pipeline commands |
| **`realtimex-pp-cli`** | RTX platform CLI | Workspaces, browser sessions, local app lifecycle — **not** CRM |
| **Skills** | Workspace provision | Workflow doctrine (`realtimex-signals`, `signals-publish`); thin wrappers over CLI |

**Do not** fold Signals CRM commands into `realtimex-pp-cli`. **Do not** replace skills entirely — Printing Press model is **binary + skill pair**.

### Non-Obvious Insight (NOI)

> Signals isn't just a contact database. It's a GTM relationship graph. Every contact, edge, simulation, and publish outcome is a signal about pipeline health.

Compound commands (`import`, `reconcile`, future `stale`) embody this insight. Thin API wrappers alone are insufficient.

---

## 3. Architecture

```
Terminal agent / Agent Flow runCommand
        │
        ├─ realtimex-pp-cli     → RTX platform (browser sessions, prepare --agent)
        │
        └─ signals-pp-cli       → Signals CRM
                │
                ├─ compound: import | reconcile | targets | workflows complete
                ├─ generated: doctor | health
                └─ manifest-backed: agent-tools list | agent-tools invoke
                        │
                        POST {base}/api/agent-tools/invoke
```

### Base URL resolution order

| Priority | Source |
|----------|--------|
| 1 | `SIGNALS_BASE_URL` (`buildAgentWorkflowBrief` writes it into the brief) |
| 2 | `SIGNALS_PP_CLI_BASE_URL` |
| 3 | `RTX_PORT`, then `PORT`, on `localhost`, if `/api/health` there reports `"app": "signals"` |
| 4 | Ports `3010` and `3000` on `localhost`, then on `127.0.0.1`, with the same check |

This is the CLI's own order. The skill launcher picks the app itself and passes it as `SIGNALS_BASE_URL` (§6.4).

Typed exit codes (Printing Press convention): `0` success · `2` usage · `3` not found · `4` auth · `5` API, including a Signals that can't be reached · `6` partial failure · `7` rate limited · `10` configuration. Three exceptions. In `import`, `reconcile` and `targets`, an error answer from Signals exits `2` if it is `VALIDATION_ERROR` and `5` otherwise, auth, rate limit and not-found answers included; a failed import row always exits `5`; `targets` exits `3` when the target doesn't exist or was forgotten. `workflows complete` follows the same rule and exits `3` only when Signals has no such run; an HTTP 404 or a redirect from something else exits `5`. `doctor` exits `0` unless `--fail-on` is set.

The CLI has no error codes of its own for a Signals that isn't running: it prints the connection error. When Signals answers with an error, `agent-tools invoke` prints the whole answer, including its `code`. `import`, `reconcile` and `targets` print the tool and the message, plus the `code` unless it is `VALIDATION_ERROR`. For a missing run, `workflows complete` prints only the message. For HTTP 429 and 5xx it shows the status and response text, masking credentials and shortening long errors. For other Signals errors it follows the same format as `import`.

---

## 4. Command surface

### 4.1 Layer 1 — manifest-backed (generated from `GET /api/agent-tools`)

Wrap existing agent-tools with agent-native UX:

- Auto-JSON when stdout is piped (no `--json` required)
- `--compact`, `--select`, `--dry-run`, `--no-input`
- Human tables in TTY; structured JSON otherwise

There is no command per tool. `agent-tools list` prints the manifest, and `agent-tools invoke` calls any tool in it: `agent-tools invoke --agent --body-json '{"tool":"query_contacts","input":{"search":"acme"}}'`.

**Source of truth:** `docs/agent-tools.md` tool catalog. Generator input is OpenAPI derived from the agent-tools surface (§6.2).

### 4.2 Layer 2 — compound commands (Phase 3 transcendence — **v1 priority**)

`import`, `reconcile`, `targets` and `workflows` are hand-written. `doctor` and `health` come from the generator.

| Command | Purpose |
|---------|---------|
| `signals-pp-cli doctor` | Resolve base URL; check that it answers (requests `/`, not `/api/health`); report auth token status |
| `signals-pp-cli import contacts --file <path> [--dedupe] [--dry-run] [--niche <id>] [--event <id> [--event-role <role>]] [--workflow-run-id <id> [--template-id <id>]]` | Read staged CSV/JSON; dedupe; batch create/enrich; optionally attribute the cohort to a workflow run; emit summary JSON |
| `signals-pp-cli reconcile --file <path>` | Preview dedupe / conflicts without mutating. With `--merge`, merge the duplicate groups staged in the file instead (`--dry-run` previews that) |
| `signals-pp-cli targets list\|show\|prepare\|release` | List, inspect, prepare, and release platform acting targets. `prepare` leases, activates and verifies one; `release` ends the lease |
| `signals-pp-cli workflows complete [--status completed\|failed] [--summary <text>] [--processed-items <n>] [--success-items <n>] [--dry-run] -- <runId>` | Finish a workflow run through `complete_workflow_run` and print the tool's result (#257). Sends the request at most once: no retry and no redirect |
| `signals-pp-cli health` | Print Signals' `/api/health` |

#### `import contacts` contract (v1)

This is the v1 contract. Dedupe has changed since (#567, #568, #582): the CLI checks every platform identity on a row and its email, and reports the row as `match`, `conflict`, `new` or `possible_duplicate`. The `realtimex-signals` skill has the current rules and also lists the newer row fields; where the dedupe rules below differ, they are history.

**Input file paths** (workspace-relative or absolute):

- `workflow-runs/<runId>/contacts.csv`
- `workflow-runs/<runId>/contacts.json`

**Dedupe keys (v1):** email, then `(platform, platformUserId)` when present.

**Workflow attribution:** pass `--workflow-run-id <id>` for workflow imports and optionally
`--template-id <id>`. Supplying `--template-id` alone is a usage error. Before a non-dry-run
import mutates contacts, the CLI validates the run/template pair. Each completed chunk then
records every concrete new or matched contact ID in the run's durable cohort. Repeating the
same import does not duplicate IDs or inflate the run's processed-item count. Dry-run performs
neither the preflight request nor cohort writes.

- The email lookup uses `query_contacts`'s exact `email` filter — a server-side match on the
  normalized channel value, so it also matches non-primary email addresses. Archived
  contacts are excluded.
- The platform lookup uses `resolve_platform_claim`, which is the same resolution
  `upsert_contact_identity` enforces. It sees archived contact owners **and** org-held
  claims, neither of which a `query_contacts` search can report.

**Niche and event links:** `--niche <id>` adds every created or matched contact to the niche
(`belongs_to_niche`, counted in `nicheMembers`). `--event <id>` links each to the event with
`--event-role` (`registered_for` default, `attended`, `spoke_at`, `judged`; counted in
`eventMembers`; #564). For a private (`local_only`) event the role edges are written
`local_only` too. Both are idempotent, and a niche or event that doesn't exist stops the import
with exit 3 before any row is written. An org role (`sponsored`, `organized`), an unknown role, or
`--event-role` without `--event` is a usage error (exit 2).

**Stdout (last line, JSON):**

```json
{
  "success": true,
  "created": 18,
  "skipped": 4,
  "enriched": 2,
  "failed": 0,
  "errors": [],
  "notes": [],
  "nicheMembers": 20,
  "eventMembers": 20,
  "attribution": {
    "workflowRunId": "run_1",
    "templateId": "tpl_1",
    "attributed": 20,
    "cohortSize": 20
  }
}
```

`nicheMembers` and `eventMembers` are present only with `--niche` and `--event`, and are left out
when no row was linked. The additive `attribution` object is present only with `--workflow-run-id`. `attributed` is the
number of distinct contact IDs sent during this invocation; `cohortSize` is the durable server
total after the last successful chunk.

`notes` carries non-failure explanations. A note itself never affects `success` or the exit
code. One is emitted when a row is skipped because its `(platform, platformUserId)` is
already claimed by an **archived contact** (restore it to import the row) or by an **org
identity** (reassign the account first). In both cases no contact is created, because
`upsert_contact_identity` would reject the attach.

A note is not the only way a blocked claim surfaces, because dedupe is **email-first**. If
the row's email matches an existing contact, the platform claim is never resolved, the
import attempts the identity attach on that contact, and the server rejects it. That row is
counted in `failed` with a message in `errors[]` and the run exits `5`.

So the same org-held platform account is a **skip with a note** when the row is matched by
handle, and a **failure with exit 5** when the row is matched by email. Neither creates a
duplicate contact.

**Exit codes:** `0` all succeeded or skipped cleanly · `2` usage error (a bad flag or flag
combination), a file it can't accept, such as one with too many rows, or Signals rejects a check
made before the rows as invalid · `3` file not found, or the `--niche` or `--event` doesn't exist ·
`5` one or more rows failed, or Signals couldn't be reached or answered with any other error, auth,
rate limit and not-found answers included.

**Idempotency:** re-running import with the same file should skip or enrich existing contacts
(dedupe), not duplicate them. For an evidence-backed row whose exact platform identity is already
bound to the matched contact, the rerun does not resubmit the consumed one-use evidence token.

**Batching (v1):** process rows in chunks of **50** (`--batch-size`, default 50, max 50). Hard cap **5,000 rows** per invocation (`--limit`, default 5,000; the cap was 500 before #567); refuse more with exit `2` and actionable message.

#### Staged file schema (v1)

Agents stage `contacts.csv` or `contacts.json` under `workflow-runs/<runId>/`. Both encode an array of contact records.

**CSV columns** (header row required; unknown columns ignored):

| Column | Required | Maps to |
|--------|----------|---------|
| `name` | yes | `create_contact.name` |
| `company` | no | `create_contact.company` / `enrich_contact.company`; also `upsert_contact_identity.candidateCompany` when identity evidence is present |
| `title` | no | `create_contact.title` / `enrich_contact.title` (fill-gaps); also `upsert_contact_identity.candidateTitle` when identity evidence is present |
| `email` | no | primary `channels[]` entry (`channelType: email`) |
| `platform` | no | `upsert_contact_identity.platform` |
| `platform_user_id` | no | `upsert_contact_identity.platformUserId` |
| `platform_handle` | no | `upsert_contact_identity.platformHandle` |
| `profile_url` | no | `create_contact.platformUrl` / `upsert_contact_identity.platformUrl`; a URL that looks like an image (`pbs.twimg.com`, `media.licdn.com`, `avatars.githubusercontent.com`, or a `.jpg`/`.jpeg`/`.png`/… path) is read as the avatar instead |
| `avatar_url` | no | `create_contact.avatarUrl` / `upsert_contact_identity.avatarUrl` |
| `identity_evidence_token` | no | `create_contact.identityEvidenceToken` / `upsert_contact_identity.identityEvidenceToken`; required for Network Snowball LinkedIn identities |
| `provenance_kind` | no | `provenance.kind` on the row's identity (`create_contact` / `upsert_contact_identity`): `self_declared`, `agent_verified` or `inferred`; a weaker kind never replaces a stronger one already stored |
| `provenance_source_url` | no | `provenance.sourceUrl` on the row's identity |
| `provenance_observed_at` | no | `provenance.observedAt` on the row's identity (unix seconds) |
| `notes` | no | `enrich_contact.notes` (fill-gaps) |

**JSON:** array of objects with the same keys (camelCase aliases accepted: `platformUserId`, `platformHandle`, `profileUrl`, `avatarUrl`, `identityEvidenceToken`, `provenanceKind`, `provenanceSourceUrl`, `provenanceObservedAt`; or a nested `provenance` object with `kind`, `sourceUrl` and `observedAt`). CSV headers are case-insensitive and accept the same camelCase aliases, read as the snake_case column. When a CSV has both spellings of a column, the snake_case column is used and the CLI prints a warning to stderr naming the ignored alias.

Dedupe before create: exact normalized `email` (any email channel, not just primary), else `(platform, platformUserId)` via `resolve_platform_claim`.

For a row matched to an existing contact, any required identity write runs before company,
title, or notes enrichment. This lets the server validate Snowball identity evidence before the
CLI mutates any existing contact fields. A rerun skips that identity write only when
`resolve_platform_claim` confirms the row's exact identity is already bound to the same contact;
an unclaimed or differently owned identity still requires fresh one-use evidence.

### 4.3 Layer 3 — local mirror (v1.1, optional)

Printing Press archetype **CRM / project management** may add:

- `sync` — pull contacts into local SQLite
- `search` — FTS over local mirror
- `stale --days N` — neglected contacts

Deferred until Layer 2 is shipped and dogfooded. The generated CLI has a `sync` command; it isn't part of this contract.

---

## 5. Integration

### 5.1 Agent workflow briefs

Extend `buildAgentWorkflowBrief` execution requirements:

```bash
# After staging contacts.csv:
.claude/skills/realtimex-signals/scripts/run-signals-pp-cli.sh import contacts \
  --file workflow-runs/<runId>/contacts.csv \
  --dedupe \
  --workflow-run-id <runId> \
  --template-id <templateId>
```

Add explicit prohibitions:

- Do **not** loop `create_contact` manually for bulk imports.
- Do **not** manage Local Apps via `realtimex-pp-cli`.
- Check health with `run-signals-pp-cli.sh health` before import.

### 5.2 Workspace provisioning

- The plugin provisions the launcher script, inside the `realtimex-signals` skill. Its zip also carries the CLI README. The `signals-pp-cli` binary comes with the Signals standalone artifact (§6.4).
- Ship Printing Press–generated skill **or** slim `realtimex-signals` to delegate invoke to CLI.
- **Preflight (recommended):** refuse agent thread dispatch when `GET {signalsBaseUrl}/api/health` ≠ `{ "app": "signals", "status": "ok" }`.

### 5.3 Skills after CLI ships

| Skill | Role |
|-------|------|
| `realtimex-signals` | Playbooks, avatar rules, troubleshooting; prefer `signals-pp-cli` over `invoke-tool.sh` |
| `signals-publish` | Unchanged — multi-step browser publish lane |

### 5.4 Agent Flows

`runCommand` nodes may call `signals-pp-cli import contacts` for deterministic automation without a terminal agent tool loop.

---

## 6. Build & distribution

Follow the **realtimex-sdk** Printing Press pipeline for **generation**, but ship **`signals-pp-cli` inside the Signals standalone artifact** first. The public npm package `@realtimex/signals-pp-cli` is the fallback (§6.4).

### 6.1 Why artifact-first (npm as the fallback)

| | `@realtimex/pp-cli` | `signals-pp-cli` |
|--|---------------------|------------------|
| Scope | RTX platform — every workspace | Signals CRM — Signals workspaces only |
| Version coupling | RTX app + moderator-sdk plugin | Signals app + agent-tools manifest |
| Auth | Terminal session token, `x-app-id` | Localhost + optional `SIGNALS_AGENT_TOOL_TOKEN` |
| Distribution | `npm install -g` (global infrastructure) | Bundled in the standalone artifact; npm package as the fallback |

Artifact shipping avoids version skew between the running Local App and a globally installed CLI, and removes an install step agents often skip.

### 6.2 Build pipeline (mirror realtimex-sdk)

```
┌─────────────────────────────────────────────────────────────────┐
│ 1. Generate OpenAPI                                              │
│    scripts/generate-agent-tools-openapi.mjs (new)                │
│    → openapi/agent-tools.json                                    │
├─────────────────────────────────────────────────────────────────┤
│ 2. Print CLI (CLI Printing Press)                                │
│    cli-printing-press generate --spec openapi/agent-tools.json   │
│    → tools/signals-pp-cli/source/                                │
├─────────────────────────────────────────────────────────────────┤
│ 3. Patch generated source (Signals-specific)                     │
│    patchSignalsCliSource() — auth, base URL, version pin         │
│    + hand-maintained transcendence: import, reconcile, targets,  │
│      workflows                                                   │
├─────────────────────────────────────────────────────────────────┤
│ 4. Cross-compile binaries                                        │
│    go build per target → tools/signals-pp-cli/bin/<os>-<arch>/   │
│    + optional Node shim: bin/signals-pp-cli.cjs                  │
├─────────────────────────────────────────────────────────────────┤
│ 5. Verify                                                        │
│    generate: go vet, build, govulncheck, run the new binary      │
│    CI: Go unit tests + golden tests on the built binary          │
├─────────────────────────────────────────────────────────────────┤
│ 6. Stage into release artifacts                                  │
│    ├─ npm run build:standalone-artifact                          │
│    │    STAGING/tools/signals-pp-cli/bin/ (the binary)           │
│    └─ scripts/package-realtimex-plugin.sh (no binary)            │
│         STAGING/tools/signals-pp-cli/README.md                   │
│         STAGING/skills/realtimex-signals/ (the launcher)         │
└─────────────────────────────────────────────────────────────────┘
```

**Pin** `cli-printing-press` to a specific version in CI (same discipline as RTX `dev-sdk-build.mjs` — unpinned upgrades can break `patchSignalsCliSource()` regexes).

**Prerequisite:** Signals has no `yarn swagger`. Step 1 emits OpenAPI 3.1 from the **agent-tools registry** (Zod schemas in `src/lib/agent-tools/registry.ts` — same source as `GET /api/agent-tools`). See ADR-174-1.

**Source layout after print (ADR-174-5):**

```
tools/signals-pp-cli/
  source/              # Printing Press output (regenerated; do not hand-edit)
  transcendence/       # hand-maintained: import, reconcile, targets, workflows
  patch/               # patchSignalsCliSource.mjs
  bin/<os>-<arch>/     # cross-compiled binaries
  bin/signals-pp-cli.cjs
```

Regenerating Printing Press output must not clobber `transcendence/`.

### 6.3 What to copy from realtimex-sdk

| From RTX `dev-sdk-build.mjs` / realtimex-sdk | Signals adaptation |
|----------------------------------------------|-------------------|
| `yarn swagger` → `openapi.json` | `generate-agent-tools-openapi` → `openapi/agent-tools.json` |
| `generate-skill.mjs --printing-press-out` | Same pattern; output to `tools/signals-pp-cli/source/` |
| `patchCliSource()` | `patchSignalsCliSource()` — localhost bearer auth, `SIGNALS_BASE_URL`, not terminal token |
| `buildLocalCliPackage()` + `go build` matrix | Cross-compile into `tools/signals-pp-cli/bin/` |
| `npm pack` + publish to npm | Stage binaries in the standalone artifact first; also publish `@realtimex/signals-pp-cli` to npm as the fallback (§6.4) |
| Version from plugin manifest | Version from `package.json` / `realtimex.plugin.json` (same release train as Signals app) |

### 6.4 Artifact layout

**Standalone artifact** (`build:standalone-artifact`). Each release artifact is for one target and holds that target's binary:

```
dist/standalone/…/
  tools/signals-pp-cli/
    bin/
      <os>-<arch>/signals-pp-cli  # darwin, linux or win32; arm64 or x64 (.exe on win32)
      signals-pp-cli.cjs          # platform-selecting shim (optional)
```

**Marketplace plugin zip** (`package-realtimex-plugin.sh`):

```
com.realtimex.signals-plugin.zip
  tools/signals-pp-cli/README.md   # npm bootstrap docs (no native binaries)
  skills/realtimex-signals/       # includes run-signals-pp-cli.sh
  skills/signals-publish/
  flows/…
  marketplace/release-manifest.json
```

Terminal agents start the CLI through `skills/realtimex-signals/scripts/run-signals-pp-cli.sh`. `/api/health` reports `cliBinary`: the path of the host's binary inside the running install and the version it was built with (`null` when the install has none for the host, or when the request's `Host` is not loopback: `localhost`, `127.0.0.1`, `[::1]` or a `.localhost` name). So the path is left out of a request sent to a `SIGNALS_ALLOWED_HOSTS` name or a LAN address; `Host` comes from the caller or a proxy, so this is not a secrecy guarantee. The standalone entry sets `SIGNALS_RUNTIME_ROOT` to its real folder, so the path never goes through the Local App's `current` symlink. The launcher uses `SIGNALS_BASE_URL`, else `SIGNALS_PP_CLI_BASE_URL`, else the app it finds. It reads `cliBinary` only when that URL, matched as the exact text curl gets, is one of those loopback addresses, and asks such an app directly, ignoring proxy settings and `.curlrc`, so a Signals on another computer (or anything answering a remote URL) cannot name a local file to run. It runs that binary when it sits under `tools/signals-pp-cli/bin/<target>/` and its `--version` prints `signals-pp-cli <cliBinary.version>`. Those two checks find a copy that works; they are not a security bound, because whatever answers the loopback port picks both values (it could already pick the npm package). Otherwise it runs `npx --yes <cliPackage>@<cliVersion>`. Both get the resolved `SIGNALS_BASE_URL`, so the CLI talks to the app whose health picked it.

**Revision (bundled first):** npm became the only route in #342 to stop agents running a stale global binary. The bundled copy solves that too, since it comes with the app version that names it, and it removes npm as a dependency of every agent call. npm is now the fallback: Signals versions without `cliBinary`, and installs without a usable host binary. The npm hold (`npm-release.json`) only changes which npm version that fallback runs.

### 6.5 CI integration

`.github/workflows/release.yml`, from the checked-in `openapi/agent-tools.json`:

1. For each target, on its own runner: `npm run build:signals-pp-cli` (installs the pinned `cli-printing-press`, prints, patches, compiles), then `npm run build:standalone-artifact`, which stages that binary
2. Cross-compile for macOS and Linux, then package and publish the npm fallback (nothing is published while `npm-release.json` pins a version)
3. `npm run package:realtimex-plugin` — the CLI README and the launcher, no binary
4. Attach plugin zip + standalone artifacts to the release

**Dev loop:** `npm run build:signals-pp-cli` builds this computer's binary into `tools/signals-pp-cli/bin/<os>-<arch>/`. A Signals run from that checkout reports it in `cliBinary`; with `SIGNALS_BASE_URL` set to that Signals, the launcher uses it. Nothing is installed on `PATH`.

### 6.6 What we explicitly do not do

- Publish `@signals/pp-cli` to npm (`@realtimex/signals-pp-cli` is published as the fallback; see §6.4)
- Require `npm install -g` for end users or provisioned workspaces
- Apply RTX terminal-session auth patches to the generated client
- Run `signals-pp-cli` from inside Signals server processes (P6a v1.1)

---

## 7. Out of scope (v1)

- Merging Signals into `realtimex-pp-cli`
- Replacing `signals-publish` browser workflow
- `signals-pp-mcp` (follow-up; Printing Press emits alongside CLI)
- npm as the main way to get `signals-pp-cli` (it is the fallback; §6.4)
- Server-side `import_contacts_batch` agent-tool (deferred v1.1 per ADR-174-2)
- pp-cli inside Signals server processes (P6a v1.1 lesson: terminal auth unavailable in Local App executor)

---

## 8. Acceptance criteria

- [ ] OpenAPI spec generated from agent-tools surface and checked in; CI fails when it drifts (`check:agent-tools-openapi`)
- [ ] `signals-pp-cli` generated via CLI Printing Press from that spec
- [ ] Each standalone artifact holds the binary for its target; the marketplace plugin zip holds none
- [ ] `doctor` resolves the URL and reports reachability and auth in its JSON; it exits `0` even when Signals is unreachable, unless `--fail-on` is set
- [ ] `import contacts --file <csv|json> --dedupe` is idempotent; stdout suitable for thread summary
- [ ] `buildAgentWorkflowBrief` references import command for bulk write-back
- [ ] `package-realtimex-plugin.sh` includes `tools/signals-pp-cli/README.md` and the launcher script
- [ ] `realtimex-signals` skill prefers bundled CLI over bash curl wrappers
- [ ] QA reproduces Aug 2026 failure scenario → import succeeds when Signals is running (CLI bundled with Signals, no global npm install)
- [ ] The generator's own checks pass on the generated source during the build (`go vet`, `go build`, `govulncheck`, and `--help`, `version` and `doctor` run), and CI passes `test:signals-pp-cli-go` and `test:signals-pp-cli`

---

## 9. Implementation slices (original plan)

This is the plan as approved, kept as history. These parts ended up different: `doctor` comes from the generator and has no error codes, the plugin zip carries no binary (§6.4), nothing puts the CLI on `PATH`, and there is no separate plugin-release workflow (§6.5).

| Slice | Deliverable |
|-------|-------------|
| 1 | ~~This spec approved~~ ✓ |
| 2 | `generate-agent-tools-openapi` + `check:agent-tools-openapi` drift gate |
| 3 | `build:signals-pp-cli` — print → `source/`, compose `transcendence/`, patch, cross-compile, verify |
| 4 | `import contacts` + `doctor` + `reconcile` in `transcendence/` |
| 5 | `package-realtimex-plugin.sh` + `build:standalone-artifact` stage `tools/signals-pp-cli/` |
| 6 | Brief + provisioner PATH wiring + **required** dispatch preflight (ADR-174-6) |
| 7 | Skill slim-down; docs update in `docs/agent-tools.md` |
| 8 | Golden tests: import fixture, doctor error codes, brief snippet test; CI plugin-release workflow |

---

## 10. Design decisions (System Design, 2026-08-19)

**ADR-174-1: OpenAPI is codegen from the agent-tools registry, not hand-authored.** — Accepted. `scripts/generate-agent-tools-openapi.mjs` imports `listAgentToolsManifest()` (or equivalent build-time export) and emits `openapi/agent-tools.json` wrapping `GET /api/agent-tools` + `POST /api/agent-tools/invoke` with per-tool `input` schemas. Checked in; CI fails on drift (`npm run check:agent-tools-openapi`). Rationale: registry + Zod is already the manifest source of truth; duplicating OpenAPI by hand will rot.

**ADR-174-2: Client-side batch only in v1; no `import_contacts_batch` agent-tool.** — Accepted. `import contacts` loops `query_contacts` + `create_contact` / `enrich_contact` / `upsert_contact_identity` in chunks of 50, hard cap 500 rows/run (5,000 since #567). Rationale: ships faster, no server API change; revisit v1.1 only if dogfood shows >30s p95 for 100 rows or repeated `5` errors from overload.

**ADR-174-3: Canonical staged CSV schema is defined in §4.2.** — Accepted. Agents writing `workflow-runs/<runId>/contacts.csv` use the column table above, plus the newer row fields the `realtimex-signals` skill lists (#567, #582); JSON uses the same field names. Fields are added, not renamed. Briefs should reference this section, not invent per-template columns.

**ADR-174-4: Bundled CLI first, health-pinned npm install as the fallback (revised 2026-08, #342; 2026-12, #731).** — Accepted. Publish `@realtimex/signals-pp-cli` to npm on every Signals release (version = `package.json`). `/api/health` exposes `cliBinary`, `cliPackage` and `cliVersion`. Terminal agents start the CLI via `run-signals-pp-cli.sh`: it runs the bundled binary health names when it can (§6.4), else `npx --yes @realtimex/signals-pp-cli@<cliVersion>`. Marketplace plugin ships a thin pointer (`tools/signals-pp-cli/README.md` + skill bootstrap script only); standalone app artifacts carry the bundled binaries. While `pinnedVersion` in `src/lib/signals-pp-cli/npm-release.json` names a version, releases publish nothing to npm and `cliVersion` reports that version instead.

**ADR-174-5: Split generated vs hand-maintained CLI source.** — Accepted. Printing Press writes `tools/signals-pp-cli/source/`; transcendence commands live in `tools/signals-pp-cli/transcendence/` and link against the generated client package. `build:signals-pp-cli` composes both before `go build`. No regen-merge into a single tree.

**ADR-174-6: Dispatch preflight is required for new agent workflow runs.** — Accepted. `runTemplateViaRtx` (and equivalents) must verify `GET {signalsBaseUrl}/api/health` returns `{ app: "signals", status: "ok" }` before creating the thread; fail the run with a user-visible error instead of dispatching an agent into a dead commit path.

---

## 11. References

- Issue: [#174](https://github.com/therealtimex/signals/issues/174)
- PR: [#175](https://github.com/therealtimex/signals/pull/175) (this spec)
- Agent-tools API: `docs/agent-tools.md`
- Workflow brief builder: `src/lib/workflows/template-brief.ts`
- Existing skill: `.claude/skills/realtimex-signals/`
- Plugin packaging: `scripts/package-realtimex-plugin.sh`, `docs/realtimex-marketplace-plugin.md`
- RTX build precedent: [realtimex-sdk](https://github.com/therealtimex/realtimex-sdk), RTX `scripts/dev-sdk-build.mjs`
- Publish lane (separate): `specs/publish-via-terminal-agent.md`
- Pipeline workflows: `specs/contact-profile-pipeline-workflow.md`
- [CLI Printing Press](https://github.com/mvanhorn/cli-printing-press)
- [Agent-native CLI principles](https://trevinsays.com/p/10-principles-for-agent-native-clis)
