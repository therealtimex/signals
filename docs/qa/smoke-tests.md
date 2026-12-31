# Signals smoke tests

Integration smoke tier (`test:integration`) verifies that Signals boots, serves key pages, and exposes working API routes. Implementation uses **Vitest** against a production `next start` server — no browser or Playwright install required.

Runtime Playwright in `src/lib/browser/*` (publish/engage sessions) is separate and slated for agent-browser migration.

## Quick start

```bash
# Build the production app first (integration uses next start). The build migrates the database that
# it finds, normally your own one in ~/.signals, so give it a throwaway folder
SIGNALS_DATA_DIR=$(mktemp -d) npm run check:build

# Run integration smoke (starts server via vitest globalSetup)
npm run test:integration
```

Uses a free port and a database of its own under `.ci/signals-e2e/`, unless you set the variables below.

## Scripts

| Command | Purpose |
|---------|---------|
| `npm run test:integration` | Vitest integration project (`src/test/integration/`) |
| `npm run verify:fresh-import` | Import-safety vitest project (no server) |

## What `test:integration` covers

### HTTP (no browser)

1. `/` redirects to `/dashboard`
2. Dashboard HTML includes pipeline / stat copy
3. Contacts and Settings pages return expected HTML

### API

1. `GET /api/health` → `{ status: "ok", app: "signals" }`
2. Contacts list + create + validation error
3. Settings auth metadata (no secrets)
4. Goals list + create
5. `GET /api/rtx/status` manifest + permissions

### Agent tools

1. `GET /api/agent-tools` manifest
2. `invoke` create + enrich contact
3. Unknown tool → 404 `TOOL_NOT_FOUND`
4. A caller that isn't on localhost: `401` with a wrong or missing token, on a server of its own that
   has one
5. The fields in the answers of the most used tools (see [agent-tools.md](../agent-tools.md))

### RTX Local App (optional)

When `RTX_APP_ID` is set, health reports embedded mode.

## Environment variables

| Variable | Default | Purpose |
|----------|---------|---------|
| `E2E_PORT` | a free port | Server port. The run stops when something already listens on it |
| `SIGNALS_DATA_DIR` | `.ci/signals-e2e` | Hermetic SQLite data |
| `E2E_FRESH_DB` | — (`1` in CI) | Set `1` to empty the data dir before the run |
| `INTEGRATION_SERVER_LOG` | — | Set `1` to print server stdout/stderr |

## CI

The **Quality gate** job in `.github/workflows/pr-ci.yml` runs:

1. `npm run verify:node-runtime` and `npm run verify:marketplace-versions`
2. `npm run check:all` (`npm run check`, then the production build)
3. `npm run verify:fresh-import`
4. `npm run test:integration`

Keeping these steps in one job avoids a second dependency install and production
build. For a new version, `.github/workflows/release.yml` repeats the same gate before
building release artifacts.

No Chromium or Playwright Test install step.

## Adding scenarios

Add specs under `src/test/integration/` with suffix `.integration.test.ts`. Use `smokeFetch` / `smokeJson` from `src/test/integration/http-client.ts`.

Prefer stable API contracts over brittle HTML substring matches when possible.

## Non-goals

- Full Gherkin/BDD suite
- Visual regression or real browser navigation
- OAuth or live platform flows in CI
