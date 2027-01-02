# RTX Browser publish (agent lane)

Signals **does not** publish X content in-process. Compose sends drafts to a **RealTimeX terminal agent** via `POST /api/content/send-to-agent`; the agent runs deterministic publish scripts in the `signals-publish` browser session and reports back through agent-tools.

LinkedIn uses the deterministic `linkedin-publish.cjs` script in beta. Signals does not collect LinkedIn or Facebook post metrics.

X replies are engagements. The dashboard and `x-reply.cjs` both require explicit approval for the acting profile, source post and exact reply. Signals records the attempt before submission and links a confirmed reply to its content post and outbound engagement. An uncertain result requires reconciliation before another attempt. Assist-only nurture proposals remain export-only.

Facebook publish runs on the same agent lane as X via `facebook-publish.cjs` inside the `signals-publish` skill. Browser connect in Settings still handles session validation and target registration.

## Prerequisites

1. Signals running as a **RealTimeX Local App** (`RTX_APP_ID` + `SERVER_URL`).
2. Manifest permission **`desktop.runtime-sessions`** granted (Local Apps consent).
3. RealTimeX desktop running (relay for terminal agent launch).
4. Skills installed in the Signals workspace: `realtimex-signals` + `signals-publish`.
5. One-time login: open a browser connection from **Settings → Platform Connections**, sign in, then add the current acting target. The shared default connection is **`signals-publish`**.

## User flow

| Step | What happens |
|------|----------------|
| Compose | User drafts in Signals, selects platforms, clicks **Send to agent** |
| CRM | `publish_jobs` row created (`queued`); item → `queued`; RTX thread + terminal agent launched |
| Agent | `get_publish_job` → prepare target → publish over CDP → `complete_publish` → release lease → `check_published_post` (X) |
| List | Row shows `queued` → `publishing` → `published` / `failed`; **Open thread** raises RTX |

## Session doctrine

| Rule | Value |
|------|-------|
| Default session | `signals-publish` (shared by all platforms) |
| Shared concurrency | One whole-operation lease per connection; tabs do not make different-target work safe |
| Dedicated concurrency | Different dedicated connections can execute concurrently |
| Lifecycle | Stop between runs — **never delete** the profile |
| Login recovery | Agent asks in-thread; user signs in via RealTimeX Browser |

### Guardrails

RealTimeX anchors every **named** browser session to the first URL opened in it, so a
shared session would lock itself to whichever platform connected first and reject tab
opens for the others (`The RealTimeX Browser session is locked to https://x.com.`).

Signals therefore declares guardrails itself, on **every** connect, for the session of the
connection it is driving. `POST /cli/create-browser-session` on an existing session replaces
each guardrail key the request carries and keeps the others, so a session anchored by an
earlier build migrates in place with its profile and logins intact. Signals sends only these
three keys; RealTimeX keeps `primaryOrigin`, `allowNewTab` and `allowCloseTab`:

| Field | Value |
|-------|-------|
| `mode` | `unrestricted` — no single-origin anchor |
| `allowedOrigins` | The Signals defaults plus the websites the user allowed for **this** connection (#547). Defaults come from `PLATFORM_URLS` and each platform's `extraOrigins`: `https://x.com`, `https://www.linkedin.com`, `https://lnkd.in` (LinkedIn short links), `https://www.facebook.com`. Adding a platform extends them automatically. |
| `blockedOrigins` | Empty |

Because RealTimeX replaces `allowedOrigins` rather than merging it, Signals always sends the
complete list. User additions live in the `browser_connection_origins` table, so a reconnect
or another client's re-declare can't lose them: the next connect puts them back.

**Allowed websites** (Settings → Platforms) adds or removes a website for one connection: it
saves the normalized origin (`URL.origin`, the same string RealTimeX compares), re-declares the
full list and reads it back with `list-browser-sessions`. The UI says a website is active only
when RealTimeX holds it. A run that RealTimeX refused (`The RealTimeX Browser session does not
allow <origin>.`) shows the denied website with an **Allow website…** action on the run page.
The API is `/api/browser-connections/[id]/allowed-origins`; see
[`specs/browser-allowed-websites.md`](../specs/browser-allowed-websites.md).

Allowing a website only lets the browser open it. It authorizes no publishing, messaging or
other outbound action.

Two properties worth knowing:

- The guardrail check only covers **RTX-routed** tab opens and navigations, against the
  origin of the URL requested. In-page navigation and redirects are never checked, and CDP
  clients bypass guardrails entirely — which is how session validation and the publish
  scripts drive the browser. Allowing `https://lnkd.in` adds exactly that origin; it does not
  authorize where a short link redirects, and nothing in Signals widens the list to make a
  redirect pass. RealTimeX enforcing the list on redirects is
  [realtimex-ai-app#2502](https://rtgit.rta.vn/rtlab/rtwebteam/realtimex-ai-app/-/issues/2502).
  The allowlist is blast-radius control on a session holding live logins, not a boundary.
- The registration call carries **no** `url`. A `url` makes RealTimeX start the session
  and open a tab; opening tabs is the caller's job (see below).

### Open vs validate

| Action | Call | Effect |
|--------|------|--------|
| **Open session** (Settings) | `start-browser-session` **with** the platform login URL | Starts the session if stopped, then opens and focuses a tab — including when the session is already running |
| **Validate** | `start-browser-session` **without** a URL | Ensures the session runs, then detects login over CDP in the platform's existing tab |

RealTimeX hosts its own tabs, so a CDP client cannot create one — `newPage()` fails
against the RealTimeX Browser. When validation finds no tab for the platform it therefore
asks RealTimeX to open one at the platform **home** URL (not the login URL, which reads as
logged out until it redirects) and waits for that tab to appear. Validation on a platform
that already has a tab still opens nothing.

Preparing, verifying or discovering a **LinkedIn** target is different: it loads the feed and, when
the page doesn't name the member, `https://www.linkedin.com/in/me/`, which LinkedIn redirects to
the signed-in member's profile. It does that only in a tab of Signals' own, because an open LinkedIn
tab may be in use by a person or an agent. RealTimeX opens that tab, and afterwards it stays blank
(`about:blank#signals-own-tab`) for the next check. RealTimeX has no call to close a tab, so if
somebody uses the blank tab, the next check opens another one. So does a second check that starts
while the first is running, unless another blank tab of Signals' own is free. `linkedin-publish.cjs` puts the blank
tab back when it started there and the post is verified; otherwise it leaves the page to look at.

A **Contact Web Research** run without a chosen account checks LinkedIn first. It checks X only when LinkedIn is
signed out, or when its page or account can't be read: normally in a tab of Signals' own, too, and in the first open
X tab when an error interrupts that check. Each web research run normally keeps a tab of Signals' own
for its agent until it ends (see `rtx-agent-browser-enrichment.md`).

A **post check** without a usable X API sign-in uses the same tab of Signals' own: it loads the published
post once, reads the page until the account, the text and the files are the same twice, half a second or more apart, and leaves the tab blank. It takes a lease
of 90 seconds, clicks nothing and starts a stopped session, but never creates one. The tab stays as it
is when a person has taken over, or when it shows anything but the post, X's own sign-in and security
pages or the browser's own blank and error pages after it has been at the post. X's start page then counts
as another page. If the tab moves to another X page before Signals first sees the post, Signals can mistake
that page for a redirect and clear it. The lease goes back at the end. When Signals' tab
didn't appear in time, whether the request for it failed or not, or when Signals stopped during the check, the lease runs out by itself:
until then another check, or a publish job, finds the session in use.

Login detection polls: `locator.isVisible()` returns immediately rather than waiting, and
markers are probed one selector at a time — a comma-joined union resolves through
`.first()` to the first match in DOM order, so one hidden early match hides the rest.

## APIs

| Endpoint | Role |
|----------|------|
| `POST /api/content/send-to-agent` | Queue publish job + launch agent. `alreadyPublished` in the answer names posts of this item that are recorded for the job's profiles |
| `GET /api/content/publish-jobs` | Poll job status from Content list |
| `GET`, `POST /api/content/publish-jobs/:id` | What the publish scripts ask: the job, and for a LinkedIn repost the one run that may post |
| `POST /api/content/publish-jobs/:id/open-thread` | Focus RTX on job thread |
| `POST /api/content/publish-jobs/:id/fail` | "Mark failed": ends a job that is queued or publishing and had no news for 30 minutes, also when it isn't the last one of the post. Otherwise `errorCode` says why not: `job_not_stale`, `job_ended` or `not_found` |
| `POST /api/content/publish-jobs/:id/retry` | Send a failed job again as a new job. No body: text, kind, source post, further posts, media and targets come from the failed job. Refused, for example, while a job of the post is running and when Signals has already recorded an agent's report that the post is published for every target of that job, also on an earlier attempt. If that holds for only some targets, the new job normally goes to the others |
| `POST /api/content/publish` | **410 Gone** — use send-to-agent |

## Agent-tools (publish lane)

- `get_publish_job` — payload snapshot + media paths
- `prepare_platform_target` — acquire the session lease, switch when supported, and verify the live identity
- `update_publish_job` — mark target in-flight and renew its lease
- `complete_publish` — record success/failure and acting `targetId`; creates `content_posts`. A success is stored also after the target had failed
- `release_platform_target` — release the lease in a finally/cleanup step
- `check_published_post` — after a successful X publish and the release, read the post once and compare it with what was sent

X shared sessions support best-effort account switching. LinkedIn shared sessions are verify-only; use a dedicated connection for multiple members. LinkedIn preparation has four ways to fail, each with its own code: `LOGIN_REQUIRED`, `TARGET_IDENTITY_UNREADABLE`, `TARGET_ACTIVATION_UNSUPPORTED` (another member is signed in, or the stored target has no member name to compare) and `TARGET_PAGE_UNAVAILABLE`. Facebook profile/Page targets support original-post publish on the agent lane; repost and quote jobs are X-only, except for a LinkedIn repost with own words from an approved `linkedin/quote` draft (beta, see "The publish job of a LinkedIn repost" in `docs/agent-tools.md`). When target preparation returns a non-null `expectedHandle`, mutating actions include it and fail closed with `wrong_account` if the browser identity differs.

See `docs/agent-tools.md` and `.claude/skills/signals-publish/SKILL.md`.

## Packaging skills

```bash
scripts/package-realtimex-signals-skill.sh
scripts/package-signals-publish-skill.sh
```

Upload zips to the workspace agent-skills endpoint (see script output).

## Automated tests (no live X login)

```bash
npx vitest run src/lib/publish
```

Verification/selector unit tests run against `src/lib/publish/x-browser/`.

## Related

- Spec: `specs/publish-via-terminal-agent.md`
- Issue: [#118](https://github.com/therealtimex/signals/issues/118)
