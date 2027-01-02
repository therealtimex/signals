# RealTimeX agent-browser profile enrichment

Signals no longer scrapes X profiles with in-process Playwright. Enrichment runs through **RealTimeX Browser** sessions and the **agent-browser** CLI, with CRM writes via the local **Agent Tools API**.

Publish and engage flows for **X** use the RTX Browser `signals-publish` session via CDP (`docs/rtx-browser-publish.md`). LinkedIn publish still uses Signals-managed browser sessions until P6b.

## Architecture

```
RTX terminal agent
  → RealTimeX Browser session (CDP port)
  → agent-browser connect / snapshot / extract
  → POST /api/agent-tools/invoke (enrich_contact | create_contact)
  → SQLite CRM (local)
```

## Prerequisites

1. Signals running from a private source checkout or as an RTX Local App.
2. RealTimeX Browser session with an authenticated LinkedIn or X platform target (see Settings →
   Platform connections and the workspace `agent-browser` skill).
3. Agent Tools API reachable at `http://127.0.0.1:3000/api/agent-tools/invoke` (or your Signals port).

Optional auth when not on localhost:

```bash
export SIGNALS_AGENT_TOOL_TOKEN="your-secret-token"
```

## Workflow (terminal agent)

### Contact Web Research from contact detail

The contact detail **Enrich profile** action is a smart router:

- Contacts with no active identity, `enrichmentScore < 40`, or an empty ARPP `sameAs` launch the
  seeded **Contact Web Research** template through `runTemplateViaRtx`. Its persistent user-facing
  thread is **Contact Enrich Profile**; existing **Contact Web Research** threads are renamed in
  place without changing their slug.
- Rich contacts with a linked identity stay on **Contact profile pipeline** for X hydration,
  avatars, and persona synthesis.
- A successful web-research result with `identityLinked: true` immediately cascades the same
  contact into Contact profile pipeline.

Before a terminal agent is dispatched, Signals chooses and verifies one browser target. An
explicit `targetId` is fail-closed. Without one, Signals first checks the account that is signed in to LinkedIn
in the `signals-publish` session. X comes next only when LinkedIn is signed out there, or when its page or account
can't be read. Any other error, such as a session that something else has leased, doesn't lead to X. Signals prepares
the exact target with `intent: browse`, holds a 600-second lease, and writes its target ID,
session name, start URL, expected/verified handle, and lease ID into the frozen run config and
brief. The agent may only attach `agent-browser` to that already-running session and CDP port; it
must never create, start, delete, or substitute a browser profile.

Signals also takes a blank tab of its own for the run and stores its CDP target ID as
`researchTarget.tabId`. The agent works only in that tab, over an `agent-browser` connection named
`<session>-research`: a pinned tab stays pinned for its name, and the publishing scripts use the plain
one. When the run ends, Signals normally blanks the tab before it releases the lease, so the next run uses it
again. It waits up to five seconds for that. After a minute it doesn't start blanking the tab any more, but a
navigation already underway can finish later. The tab keeps its
page when a person drives the browser then, when RealTimeX doesn't answer, when Signals stops just then, when
something other than a web research run with a tab of its own has reserved the session by then, or when Signals
cancelled the run without a confirmed end of its agent's session; the next run then normally opens another tab. After such a
cancel, the browser session normally stays reserved until its lease runs out. A run that already waits is normally sent after that;
a new start can end at once with the reason `SESSION_LEASE_HELD` meanwhile. If Signals can't get a tab for the run, the agent uses an open page of the
platform, even one that a person opened, and without one the run ends as failed.

The agent of a Contact Relationship Nurture run opens its tab itself. RealTimeX refuses `agent-browser tab new`,
so the brief names `start-browser-session <session> --url <address>`, the pin, and the connection name
`<session>-nurture-<end of the run's ID>`. It also says to close the tab and end that connection once the pages
are read, and before the agent waits for the operator.

The web-research run uses `get_contact_arpp` as its v1 gap checklist (`sameAs`, biography/headline,
and experience). It is identity-first: an existing primary profile URL is opened before Google.
Otherwise the generated brief provides a deterministic primary query and one quoted LinkedIn
refinement.

The queries and the list of pages use names, companies, titles, headlines and places, and the handles
and pages of profiles on X, LinkedIn, Substack, Instagram, Facebook, Threads, TikTok, YouTube and Bluesky
(`RESEARCH_PLATFORMS` in `src/lib/privacy/public-research.ts`; a new platform stays out until it is
added there), and the contact's own page. The phone numbers, also masked ones in the usual notations,
and the email addresses that Signals recognizes are cut out of a text, and a handle or page that has
one is normally left out (#743). Without a name, a company or such a handle the brief
has no query, and says so.

At the end of the run, `complete_workflow_run` looks at the web addresses that the agent reports. When
one that it reports as opened (in `visitedUrls`, `blockedUrls`, `emailPagesVisited` or `errors`) is a
search that Signals recognizes, with a phone number or email address stored for this contact, the run is
normally partial and has the error `private_identifier_in_search`. A page of `wa.me`,
`whatsapp.com`, `t.me` or `telegram.me` for one counts as such a search. The value is normally taken out
of every reported address with `https://` or `http://` before the report is stored; an address or number
in the words around it normally stays. In a text, an address normally ends at the first space or quote. The brief
asks for the address of every search in `visitedUrls`. A search that the agent doesn't report as opened
isn't noticed.

Before opening any result, the agent must snapshot the SERP and write
`workflow-runs/{runId}/serp-candidates.json`. Signals owns the scoring rules: LinkedIn `/in/`
`+100`, X profile `+80`, matching company domain `+70`, Crunchbase person `+50`,
Wikipedia/Wikidata person `+40`, and news/directories `-50`, plus name/company/role text matches
and a `-80` wrong-person penalty. Only candidates scoring at least 60 may be visited; SERP position
is not a selection rule. AI Overview citations are candidate URLs, never evidence until opened.

Ambiguous or sub-threshold results get one refined search and a second triage. Remaining ambiguity
must complete without `upsert_contact_identity`, with `ambiguous: true` and `partial: true`.

The brief branches on the provenance of the primary identity (#571): the active identity marked
primary, else the first active one. When it is `self_declared` (the person linked it on a profile
they control, such as their Luma page) or `agent_verified`, the agent skips the same-human check for
that identity, mines it directly, and records each differing display name as an alias with
`enrich_contact { aliases }` instead of declaring ambiguity. It never writes `self_declared` itself.
`inferred` and unknown provenance (`null`, every identity stored before migration 0040) keep the
ambiguity rule above. Other candidates always keep it.

The total budget is two Google searches, three post-SERP page visits, two registrable domains, and
about 120 seconds, the same as the generated brief and the seeded system prompt. Expanding About,
Contact info or Experience on the same verified profile, including its `/details/experience/` view,
is not another page visit. The search for a business email has a budget of its own: at most three
pages, two registrable domains and about 60 seconds, and no search.

LinkedIn auth walls/login/checkpoints, Google CAPTCHA/reCAPTCHA pages, Google Accounts login, and
X login flows are source failures rather than evidence. The agent reports them in `blockedUrls`,
and the server independently classifies blocked URLs found in `visitedUrls`. Losing auth on the
prepared target platform fails the run; a block on another source makes the result partial. In the
search for a business email, the agent skips such a page and names it in `message` instead. Such
URLs are rejected by `upsert_contact_identity` even if an agent attempts to write one.

Dashboard endpoints:

| Method | Path | Purpose |
|--------|------|---------|
| `GET` | `/api/contacts/:id/web-research` | Poll the latest run state and structured result |
| `POST` | `/api/contacts/:id/web-research` | Launch Contact Web Research (`202`; `threadPath` is null and `waiting` has `{ behindRunId, message }` while the run waits for its turn, see below), reject duplicate work (`409 ENRICHMENT_IN_PROGRESS` with `details.workflowRunId`), or return actionable `RESEARCH_TARGET_UNAVAILABLE` (`409`) |

**Runs that wait (#556).** Research runs normally share one RealTimeX thread and go one after the other. A run
that starts while the agent works on another one is normally kept in Signals and sent when that
agent is done, or cancelled after 24 hours. It normally also keeps waiting while another run, a publish job or a check by
Signals holds the lease of its browser session, or while a person drives that browser. A new start
isn't kept back for the browser: when no run is ahead of it and no agent works, it ends at once, for a held lease
with the reason `SESSION_LEASE_HELD`. A run made with **Continue** waits, too. The `GET` reports it as `pending` with `waiting: true`. A new `POST` for
the contact answers `409` meanwhile. `POST /api/workflows/:id/stop` cancels a run that waits.

**Unconfirmed handoffs (#581).** RealTimeX sometimes cannot confirm that the terminal took the
handoff (`SEND_MESSAGE_OUTCOME_UNKNOWN`, a relay 5xx), although the agent often has it and reports
back minutes later. `POST` then still answers `202`, with `dispatchState: "uncertain"`, a `message`
and a `pollPath`. The run row stays `running` (the `GET` reports it as `pending`) and keeps its
research lease and browser session.

- **Poll, do not re-POST.** A re-POST while the run is live answers `409 ENRICHMENT_IN_PROGRESS`
  with the live `workflowRunId`; it never starts a second run.
- **A late completion settles the run normally**, with no `launch_failed` left on it.
- **If the agent never reports**, the dispatch-liveness watchdog (#572) fails the run as
  `dispatch_lost`, but not on a fixed clock. It counts from the run's last heartbeat (a write to the
  run row, a recorded step, or the dispatch settling), not from the `POST`, and it checks every 60 s
  and on each `GET` or `POST` of this endpoint. After 15 minutes without a heartbeat
  (`WORKFLOW_DISPATCH_LIVENESS_TIMEOUT_MS`), it asks RealTimeX what the run's terminal is doing:
  - **idle**, or Signals has no RealTimeX API configured: the run fails. If RealTimeX says for certain
    that the terminal is idle or closed, the running browser sessions that its agent created stop at the
    same time, unless another unfinished run uses the thread (#388);
  - **busy**: the run is kept and checked again on the next pass. That holds for every run in the
    terminal, because RealTimeX doesn't say which runs its agent has in hand. So a run that was lost
    while another one works there fails once the terminal is idle, or at the timeout below;
  - **no answer** (an error, or nothing within 15 s, `WORKFLOW_DISPATCH_INSPECTION_TIMEOUT_MS`): the
    run is kept, as long as it has had a heartbeat within the terminal-run timeout below.
- **No run that was sent stays in research past the terminal-run timeout**, 4 hours after it was
  sent by default (`WORKFLOW_TERMINAL_RUN_TIMEOUT_MS`), whatever its terminal reports. The same pass fails
  such a run, also in an installed app, where the scheduler is off, and needs no answer from
  RealTimeX to do it. The run fails with the timeout message and no `errorCode`, rather than as
  `dispatch_lost`; cleanup of its terminal session is scheduled, and retried while the terminal is
  still busy. So a terminal that stays busy, or a RealTimeX that stays down, keeps the contact in
  research for at most 4 hours plus one pass after the run was sent. A run can normally wait for up to 24 hours
  before that. Passes start every 60 s; one that is still running
  when the next is due (RealTimeX slow to answer) delays it until it ends.
- **A Company Profile Enrichment run ends earlier (#388)**: after 45 minutes without a sign of its agent, if
  RealTimeX says for certain that every open terminal in its thread is idle, and that its own terminal is
  one of them or was closed. The run fails with a message that says so, and the running browser sessions
  that its agent created stop, unless another unfinished run uses the thread. A report that comes later still counts.
  When the terminal is busy or isn't listed, or RealTimeX can't tell or doesn't answer, the terminal-run
  timeout applies. It also applies alone when `WORKFLOW_TERMINAL_RUN_TIMEOUT_MS` is set
  to a positive number. A sign is a heartbeat, a value that the run saved in the company's profile, or the end of a turn
  in an open terminal of its thread. RealTimeX doesn't name the last turn of a closed terminal. An agent
  that waits for a person's answer gives no sign either, so the 45 minutes count from its question while its terminal is open.
- **A new `POST` is accepted once the run has failed**, and only then moves the template to a new
  thread. Poll for that instead of re-POSTing on a timer.

The completion callback stores `fieldsUpdated`, `unresolvedFields`, `identityLinked`,
`visitedUrls`, `blockedUrls`, `serpCandidates`, `emailDiscovery` (see [agent tools](./agent-tools.md)),
`ambiguous`, `partial`, `identityProvenanceUsed`
(`self_declared`, `agent_verified`, `inferred` or `unknown`), `aliasesAdded`, and `message` under the
workflow run result. It stops browser sessions as described below, releases the exact research lease,
then emits cascades. Only facts from visited, non-blocked pages may be written back.

Browser sessions at the end of a run:

- Signals stops the sessions that an agent created from the run's thread, and only when no other active
  run uses that thread.
- These stay open: `signals-publish`, every browser connection set up in Signals, a session that a
  person controls, and one that somebody else has started again since.
- When RealTimeX runs on another computer than Signals, no session is stopped.

`GET /api/contacts/:id/web-research` returns the latest run's `identityProvenanceUsed` (or `null`),
`aliasesAdded`, `profileSectionsInspected` and `experiencesUpserted` (or `null`) beside the other
result fields, so a check need not read the run itself (#583).

If no authenticated target is usable, the contact action remains failed and links directly to
`/dashboard/settings?tab=platforms` (**Settings → Platform connections**). Connect or verify the
intended LinkedIn profile there, then retry.

### 1. Select contacts to enrich

```bash
curl -s http://127.0.0.1:3000/api/agent-tools/invoke \
  -H 'Content-Type: application/json' \
  -d '{"tool":"query_contacts","input":{"pageSize":10,"sort":"enrichmentScore","order":"asc"}}'
```

Prioritize low `enrichmentScore` contacts or pass explicit IDs from the dashboard.

### 2. Open RealTimeX Browser and attach agent-browser

This section describes an ad-hoc manual enrichment. The seeded Contact Web Research action does
not create a session here; it must use the exact prepared session in its brief as described above.

Follow the workspace **agent-browser** skill:

1. Create/start a RealTimeX Browser session (moderator SDK or `realtimex-pp-cli`).
2. Log into X in the content tab if needed.
3. Attach: `agent-browser --session <name> connect <remoteDebugPort>`
4. Select the HTTPS X tab (not the Electron shell target).

### 3. Scrape profile evidence

Use agent-browser upstream commands (`snapshot`, `get text`, etc.) to read:

- Display name, bio, location, website
- Pinned tweet and recent tweets (when visible)
- Public email/phone only when explicitly present in bio

Do not guess fields. Only write what you can cite from the page.

### 4. Write structured updates

Use `enrich_contact` to fill gaps without overwriting existing data:

```bash
curl -s http://127.0.0.1:3000/api/agent-tools/invoke \
  -H 'Content-Type: application/json' \
  -d '{
    "tool": "enrich_contact",
    "input": {
      "contactId": "<id>",
      "title": "CTO",
      "company": "AcmeAI",
      "email": "jane@acme.ai",
      "headline": "CTO at AcmeAI"
    }
  }'
```

For net-new people discovered during prospecting, use `create_contact` instead.

### 5. Record provenance (optional)

Add a note on the contact or log an interaction when enrichment came from a manual agent pass:

```bash
curl -s http://127.0.0.1:3000/api/agent-tools/invoke \
  -H 'Content-Type: application/json' \
  -d '{
    "tool": "log_interaction",
    "input": {
      "contactId": "<id>",
      "interactionType": "note",
      "summary": "Profile enriched via RTX agent-browser on 2026-08-15"
    }
  }'
```

## Signals UI behavior

- **Automation → Workflows → Enrich Profiles (RTX)** shows migration guidance on the Workflows tab. It does not queue or run in-app enrichment.
- **Contact detail → Enrich profile** launches Contact Web Research for sparse or identity-less
  contacts and Contact Profile Pipeline for rich linked contacts. The legacy in-app `RTX enrich`
  button remains removed.
- An authenticated-target failure displays the server error plus **Open Platform connections**,
  linking to the Platforms settings tab. Retrying clears the stale repair link before the next
  response.
- **Settings → Browser Session** remains for **publish/engage**, not in-app enrichment.

## Related docs

- `docs/agent-tools.md` — tool manifest and invoke envelope
- `docs/rtx-agent-orchestration.md` — removed in-app AI SDK / chat / agent runner
- Workspace skill: `.claude/skills/agent-browser/SKILL.md`
