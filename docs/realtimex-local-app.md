# Signals ↔ RealTimeX Local App

How Signals fits into the RealTimeX platform after the epic #1 migration: local graph/UI in Signals, intelligence and browser automation delegated to RTX.

## Architecture

```
RealTimeX Main App
  ├── manages Signals process (Local AppsManager)
  ├── terminal agents + Agent Flows
  └── RTX Browser (CDP) for agent-browser

Signals Local App
  ├── Next.js dashboard + SQLite knowledge graph
  ├── SDK client (register, permissions, llm.embed / llm.chat)
  └── Agent Tools API (/api/agent-tools)

Terminal agent
  ├── invokes Signals tools (local REST)
  └── agent-browser sessions for enrichment / scraping
```

## Signals documentation map

| Topic | Document |
|-------|----------|
| Startup contract, env vars, embedded vs standalone | [`local-app.md`](./local-app.md) |
| Tool discovery and invoke | [`agent-tools.md`](./agent-tools.md) |
| Replaced in-app AI SDK / chat / workflow runner | [`rtx-agent-orchestration.md`](./rtx-agent-orchestration.md) |
| Replaced in-process Playwright enrichment | [`rtx-agent-browser-enrichment.md`](./rtx-agent-browser-enrichment.md) |
| Product vision + graph model | [`specs/signals-spec-v0.5.md`](../specs/signals-spec-v0.5.md) |

## RealTimeX upstream docs

Canonical docs in the [realtimex-ai-app](https://rtgit.rta.vn/rtlab/rtwebteam/realtimex-ai-app) repository (`realtimex-dev` branch):

| Topic | Link |
|-------|------|
| Local Apps architecture | [architecture.md](https://rtgit.rta.vn/rtlab/rtwebteam/realtimex-ai-app/-/blob/realtimex-dev/docs/local-apps/architecture.md) |
| SDK LLM proxy (`llm.embed`, `llm.chat`) | [sdk-llm-proxy.md](https://rtgit.rta.vn/rtlab/rtwebteam/realtimex-ai-app/-/blob/realtimex-dev/docs/local-apps/sdk-llm-proxy.md) |
| Local Apps admin / registration | [user-guide.md](https://rtgit.rta.vn/rtlab/rtwebteam/realtimex-ai-app/-/blob/realtimex-dev/docs/local-apps/user-guide.md) |

Signals [`local-app.md`](./local-app.md) documents the concrete startup command, health probe, and permission manifest (`rtx-manifest.json`) for this app.

## Responsibility split

| Concern | Owner |
|---------|--------|
| CRM data, graph, dashboard UI | **Signals** (local SQLite) |
| Conversational / open-ended agent work | **RTX terminal agents** → Signals agent-tools |
| Deterministic automation chains | **RTX Agent Flows** → `apiCall` / webhooks → Signals |
| Profile enrichment scraping | **RTX Browser + agent-browser** → `enrich_contact` |
| Publish / engage (current) | **Signals** Playwright sessions (`#6` migrates to agent-browser) |
| Structured persona synthesis | **Signals** workflow + RTX `llm.chat` (provenance on `workflow_runs`) |
| Embeddings for semantic search | **Signals** calls RTX `llm.embed`; vectors stored locally |

## How Signals looks inside RealTimeX

**Decision (#14):** Signals keeps its own design system
([`specs/04-frontend-design.md`](../specs/04-frontend-design.md)). Moving it to RealTimeX's theme
contract is deferred with no date. What is planned instead is that Signals follows RealTimeX's light
or dark mode (#11); that doesn't exist yet.

### Who owns what

| Part | Owner |
|------|-------|
| Window, tabs and RealTimeX's own sidebar; the Local Apps page with its start and stop buttons; permission dialogs | **RealTimeX** |
| Everything inside the page: Signals' sidebar, header, colors, fonts, dialogs and its light and dark mode | **Signals** |

- **Separate pages.** The desktop app opens Signals in a tab with a browser view of its own, at
  `http://localhost:<port>/dashboard`. RealTimeX's page has another origin. Stylesheets, CSS
  variables and local storage of one page don't reach the other.
- **Not an iframe.** Signals answers with `frame-ancestors 'self'`, so a browser refuses to show it in
  a frame of any other site.
- **One layout.** Signals has the same sidebar, header and spacing inside RealTimeX and on its own,
  without an extra border. Inside RealTimeX it offers more, for example in Settings and Compose.

### What not to port, and why

Don't bring RealTimeX's `bg-theme-*`, `text-theme-*` or `text-type-*` classes, its `--theme-*`
variables or its theme resolver into Signals:

- The two interfaces share no component package: Signals is a Next.js app, RealTimeX's interface is
  built with Vite.
- RealTimeX's theme CSS can't reach a page of another origin, so the classes would have no values.
- Every Signals screen would have to be rewritten, and Signals would lose its own look.

Look at the decision again if RealTimeX ships a shared component package or a theme bridge for Local
Apps, if people who use Signals ask for RealTimeX's look, or if Signals has to offer themes that
users can edit.

### Light and dark mode today

- Signals starts with the mode of the operating system and follows it when it changes.
- The sun or moon button in Signals' header stores a fixed choice, light or dark. From then on
  Signals no longer follows the system. While nothing is stored, the first press always chooses dark.
  There is no control that returns to the system's mode.
- The choice is stored in the browser for this address, port included. Another port or another browser
  starts with the system's mode again.
- Signals doesn't read the mode or theme chosen in RealTimeX. With RealTimeX on dark and the system on
  light, Signals is light until somebody presses the button. In December 2026 we found no way in
  RealTimeX for a Local App to read them; #11 needs one first.

### Tokens side by side

For orientation when you compare the two interfaces. The pairs have a similar role, not the same
color, and nothing keeps them in step.

| Role | Signals token | RealTimeX theme token |
|------|---------------|-----------------------|
| Page background | `--background` | `bg.primary` |
| Card | `--card` | `bg.secondary` |
| Sidebar | `--sidebar` | `bg.sidebar` |
| Menu and popover | `--popover` | `popup-menu-bg` |
| Text | `--foreground` | `text.primary` |
| Supporting text | `--muted-foreground` | `text.secondary` |
| Main action | `--primary` | `button.primary` |
| Border | `--border` | `modal.border` |
| Focus ring | `--ring` | `accent-ring` |
| Success, warning, information | `--success`, `--warning`, `--info` | `status.success-fg`, `status.warning-fg`, `status.info-fg` |
| Failure | `--destructive` | `status.danger-fg` |
| Live state, platform and chart colors | `--live`, `--platform-*`, `--chart-*` | none |

RealTimeX writes a theme token as a CSS variable, for example `bg.primary` as `--theme-bg-primary`. It
also sets some variables with the same names as Signals, such as `--background`, but as bare HSL
channels for `hsl(var(--background))`. Signals stores whole `oklch(...)` colors there, so a value
copied from one to the other doesn't work.

Related: #11 (follow RealTimeX's mode), #12 (these guidelines), #13 (contrast of charts and badges),
#14 (this decision), #10 (Signals' own design system, done).

## Migration status (epic #1)

| Change | Status | Doc |
|--------|--------|-----|
| Local App bootstrap + SDK | Shipped (#2) | `local-app.md` |
| Agent Tools API | Shipped (#3) | `agent-tools.md` |
| Remove Vercel AI SDK | Shipped (#4) | `rtx-agent-orchestration.md` |
| Remove Playwright enrichment | Shipped (#5) | `rtx-agent-browser-enrichment.md` |
| Publish/engage browser migration | Shipped (#6) | `rtx-browser-publish.md` |
| Cron → RTX flows | Open (#7) | — |

## Legacy specs

Pre-migration implementation specs under `specs/` (e.g. `05-browser-enrichment.md`, `06-unified-workflows.md`, `07-agentic-workflows.md`) are **historical**. They carry a superseded banner — implement from the docs above, not from those files.

## Quick start (embedded)

**Production:** Install via RealtimeX marketplace plugin — see [`realtimex-marketplace-plugin.md`](./realtimex-marketplace-plugin.md).

**Local dev:**

1. Register Signals in RTX **Settings → Local Apps** (see `rtx-local-app.example.json`). Source
   checkouts for QA and agent work run as Signals Dev apps on the RealTimeX Dev host through
   `scripts/qa/qa-local-app.mjs` (#541, AGENTS.md §10).
2. Start Signals from RTX or locally with `RTX_APP_ID` + `SERVER_URL` — details in [`local-app.md`](./local-app.md).
3. Install plugin pack: `npm run package:realtimex-plugin` → upload zip → Deploy workspace provision.
4. Use a terminal agent with the Signals skill / agent-tools to query and mutate CRM data.
5. For enrichment, follow [`rtx-agent-browser-enrichment.md`](./rtx-agent-browser-enrichment.md).
