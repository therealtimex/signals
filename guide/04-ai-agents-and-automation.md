# AI Agents and Automation

**Not chatbots. Agents that use tools, take actions, and show their work.**

---

## What an Agent Actually Is

The word "agent" gets thrown around a lot. Most products slap it on a chatbot and call it a day. Simon Willison, one of the sharpest voices in AI tooling, offers a [clear definition](https://simonwillison.net/2024/Oct/17/agents/): "An LLM agent runs tools in a loop to achieve a goal." That's what Signals ships — not conversational widgets, but tool-using AI systems that search the web, scrape profiles, update your CRM, and report what they did.

Benedict Evans at a16z has argued that [AI agents represent the next computing platform](https://www.ben-evans.com/benedictevans/2024/01/ai-and-everything-else). The bet is that software shifts from "user clicks buttons in a UI" to "user sets a goal and an agent figures out the steps." Signals is built on this premise. The 10 agents it ships aren't features bolted onto a CRM — they're the core architecture. The UI exists to configure, observe, and override them.

## The Agent Gallery

Navigate to **Automation** in the sidebar to see all available agents.

![Automation dashboard — 10 pre-built agents across 6 categories](assets/automation-dashboard.png)
*The Agent Gallery: system agents organized by category (Search, Enrich, Prune, Content, Engage, Outreach) with cost estimates, run counts, and activation buttons.*

Agents are organized into six categories that mirror a typical outreach workflow:

### Search Agents
Discovery — finding new people to add to your CRM.

- **Top AI Influencers** — Finds influential voices in AI/ML on X and LinkedIn. Searches for thought leaders, researchers, and builders across major tech companies and startups. (~$0.50/run)
- **Fintech Leaders** — Discovers leaders in fintech, crypto, and digital banking. Identifies founders, CTOs, and VPs at financial institutions. (~$0.40/run)
- **Developer Advocates** — Finds developer advocates, DevRel professionals, and technical community builders across major tech companies. (~$0.35/run)

### Enrich Agents
Data completion — filling in missing information on existing contacts.

- **Enrich Low-Score Contacts** — Automatically fills in missing data for contacts with low enrichment scores. Searches the web for company, title, location, and social links. (~$0.50/run)
- **Fill Email Gaps** — Finds email addresses for contacts that are missing them. Uses web search to locate professional email patterns. (~$0.40/run)

### Prune Agent
List hygiene — keeping your CRM focused on active, relevant contacts.

- **Prune Inactive Contacts** — Identifies contacts that appear inactive (no social activity, invalid profiles) and recommends them for archival. (~$0.35/run)
- **Deduplicate & Merge Contacts** — Finds records that are the same person across X, LinkedIn, Gmail, and agent research runs, then consolidates their identities, channels, employment, and activity into one surviving record. Unlike the others, **Run** opens a review panel instead of launching an agent: detection and merging are deterministic, so there is nothing for a model to decide. It still records a run and posts to the agent's thread. (free)

### Content Agents
Content creation — generating and publishing posts.

- **Thought Leadership Posts** — Generates and publishes thought leadership content on X and LinkedIn. Creates posts aligned with your brand voice. (~$0.20/run)
- **Profile Publishing & Repost** — Broadcasts to your own timelines across X, Facebook, and LinkedIn in a single run. Tick every profile you want to cross-post to, paste your raw notes (and optionally point it at a local folder of `.md`/`.txt` notes and screenshots), set how many original posts and curated quote-posts/reposts to publish per profile, pick a tone, and keep the confirmation gate on to review every draft before it goes live. Images from the source folder are uploaded to Signals before publishing, so X and LinkedIn posts carry them; Facebook media rides the browser session instead. The agent reshapes the same idea per platform rather than pasting identical text. (~$0.30/run)

### Engage Agents
Relationship building — interacting with your contacts' content.

- **Reply to Mentions** — Monitors and engages with mentions, replies, and tags on X. Uses browser automation to like and reply to relevant conversations. (~$0.15/run)
- **Social Intent Patrol** — Runs a time-boxed hunting shift on one acting profile: scans monitored communities for high-intent pain posts, replies with technical value, and captures the engagers into the CRM. Outbound only — it never posts to your own timeline (use **Profile Publishing & Repost** for that). The activation dialog exposes sliders for session duration, comments, and how many engagers to ingest, plus an approval checkpoint before any comment is published. (~$0.25/run)

### Outreach Agents
Cold outreach — making first contact through platform engagement.

- **Cold Intro via Comments** — Builds relationships by engaging with target contacts' posts. Finds posts and leaves thoughtful, relevant comments. (~$0.20/run)

Each agent card shows:
- **Category badge** — Color-coded by type
- **Estimated cost** — Per-run cost based on typical API usage
- **Run history** — Number of previous runs and last execution time
- **Run button** — One-click activation
- **Clone and edit icons** — Customize agents for your specific needs

### System vs. Custom Agents

The gallery has two tabs: **System Agents** (the pre-built ones) and **My Agents**. System agents are templates — you can clone any of them and customize the instructions, target criteria, and behavior for your specific use case. Custom agents inherit the same toolset and execution engine.

## Running an Agent

Click **Run** on any agent card to open the activation dialog and configure parameters. **Important:** in-process agent execution was removed from Signals. The UI still records a workflow run for observability, but execution must happen through **RealTimeX terminal agents** and Agent Flows calling `POST /api/agent-tools/invoke`. See `docs/rtx-agent-orchestration.md`.

Signals uses the default agent of its RealTimeX workspace. To change it, open the workspace's settings in RealTimeX and choose another one under **Agent**. A RealTimeX thread that already has an agent keeps it, so a workflow that has run before can go on with its earlier agent. To use the default agent for one run, turn on **Start a new conversation for this run**.

The runs of one workflow normally share one RealTimeX thread. They normally go one after the other: if you start one while the agent works on another one, the new run normally waits. Its page says so, links to the run ahead when Signals knows it, and has a button to cancel it. Signals normally starts it when the agent is done. If you want an agent to work on a run at once, turn on **Start a new conversation for this run** when you start it. If Signals can tell that the agent of the other run is idle while its run isn't finished, it may be waiting for your answer. The new run then normally gets a second thread, such as "Network Snowball — second conversation", so that your answer reaches the right run. Later runs normally use that thread again when they need one. Sometimes RealTimeX can't tell whether an agent is done, for example after you typed in its terminal. The next run then normally starts after Signals has seen no sign of the run ahead for 15 minutes. A waiting run that needs your signed-in browser normally also waits while Signals has that browser reserved for another run, a publish job or a check, or while you drive it yourself. A run that has waited for 24 hours is cancelled, and you can start it again.

To stop a run that an agent works on, open its page and choose **Cancel run**. A run that only writes a persona or a runbook doesn't have it. Signals asks first. Then it cancels the run and asks RealTimeX to end the agent's session, also if you are writing with the agent there. It does that only if it finds the session that it recorded for the run and no other unfinished run uses the same conversation. Cancelling doesn't cut off a session that continues the recorded one, for example after you resumed it. Like after any other run, Signals normally closes it once it is idle. The page says whether the session was ended. If it wasn't, or if nobody knows, the agent may still work and store results: open the conversation and stop it there, or choose **Try again** if the page has it. If another unfinished run uses the same conversation, don't stop the agent there. Tell it to stop working on the cancelled run. What the agent has stored stays, and something that is being sent or published at that moment may still go out.

To go on with a run that failed, was cancelled or ended incomplete, open its page and choose **Continue**. Signals asks first. Then it starts a new run with the same input, normally in the same conversation, and tells the agent which contacts and shared companies Signals has recorded as created by the earlier runs (the IDs of up to 100 of each, and how many more), so that the agent can go on from there. If you set a limit, such as a number of contacts, Signals normally tells the agent that it holds for all these runs together. The two pages link to each other, and each run is continued by one run only; if that one ends early too, continue it from its own page. The new run can have to wait for its turn, like any other. It normally also waits while the agent asks you something for another run in that conversation, and later runs of the same agent then normally wait behind it. If one of the earlier runs, other than a cancelled one, reports after all that it is complete while the new one still waits, Signals normally cancels the new one. Once these runs have created as many contacts as the limit allows, you can't continue them, unless some of these contacts were deleted.

If Signals was closed before it could hand a run to an agent, the run normally ends when Signals starts again, and its page says so. A run that follows on the end of another one is normally started then instead. A run that waits for its turn normally goes on waiting, for 24 hours in all. You can start an ended run again, or continue it if its page offers that.

You can continue runs of these pre-built agents: Contact Web Research, Company Profile Enrichment, Company Signal Scan, Top AI Influencers, Fintech Leaders, Developer Advocates, Enrich Low-Score Contacts, Fill Email Gaps, Prune Inactive Contacts, Prune by Company, Deduplicate & Merge Contacts, and Deduplicate & Merge Companies. The page of another agent's run normally says that it can't be continued, for example for Network Snowball, writing, publishing, nurture and replies. The same goes for your own agents, for a run with instructions of its own, with a conversation of its own or with a follow-on workflow, normally for a run whose workflow you have changed since, and for runs that an agent got before this feature. You can start those again.

When RTX orchestration is wired up, a typical run looks like:

1. **Plan** — Terminal agent reads the template instructions and your CRM context
2. **Tool use** — Agent calls Signals agent-tools (`query_contacts`, `enrich_contact`, `start_workflow`, etc.)
3. **Iteration** — Agent continues until the goal is met or you stop it
4. **Completion** — Results are visible on the workflow run and in the CRM

Until a template is migrated to RTX, runs started from the gallery or scheduler will fail with `AGENT_ORCHESTRATION_UNAVAILABLE`.

Web search and browser scraping are **not** exposed through agent-tools. RTX terminal agents perform search and browser work in the workspace, then write structured results back via `enrich_contact` / `update_contact`. See `docs/agent-tools.md` § “Not exposed via agent-tools”.

## Step-Level Observability

Every agent run is fully observable. Click into any completed run to see the detail view.

![Workflow detail — step-by-step timeline of an agent run](assets/workflow-detail.png)
*Workflow detail for "Cold Intro via Comments": 59 steps, 4 contacts processed, 4 successes, completed in 4 minutes 31 seconds.*

The detail page shows:

### Summary Cards
- **Processed** — How many items the agent worked on
- **Success** — Completed successfully
- **Skipped** — Items the agent decided to skip (already enriched, no action needed)
- **Errors** — Failures with error details
- **Duration** — Total wall-clock time

### Step Timeline
Every action the agent took, in chronological order:
- **Thinking** steps — The LLM's reasoning (what it decided to do next)
- **Web Search** — Query, provider, result count, routing reason, failover status, and duration
- **Browser Scrape** — URL visited, title extracted, and scrape duration
- **Contact updates** — Fields modified, enrichment score changes
- **Progress updates** — Running tallies as the agent works

Each step shows its timestamp and duration. You can trace the agent's entire decision chain — why it searched for something, what it found, what it decided to do with the results.

### Candidate Quarantine

Network Snowball preserves LinkedIn discoveries that fail the identity-evidence gate without adding them to Contacts or Companies. Open **Quarantine** in the sidebar to review the proposed person, company and role, gate failure, attempt history, seed, source workflow run, and agent thread. You can dismiss a candidate without deleting its audit trail, reopen it for a future verification attempt, or promote it after you open the LinkedIn profile and confirm the identity. Agents still cannot write a fallback contact; a candidate joins the CRM through a successful authenticated-browser attestation or this human promote path.

A Network Snowball run that uses LinkedIn doesn't store a person for whom the agent found only an X account. The page of the run names them under **Only an X account**, together with contacts you already had that have an X account and no LinkedIn account. Those contacts aren't among the ones the run discovered or committed, and aren't passed on to the next workflow. The number under **Processed** can include them.

Candidates are in two lists. **Awaiting** holds those that need your decision, for example because the profile shows a different name. **Not checked** holds those whose check could not finish, for example because Signals was not signed in to LinkedIn; a new Network Snowball run can check them. A person whom several runs found normally has one card, with links to these runs, and a decision, yours or an agent's, normally counts for all of them. A dismissed person normally stays dismissed when a run finds them again; the card under **Dismissed** says when that last was. People whose LinkedIn profile is already on one of your contacts are normally under **Already in contacts**, but not when that contact is archived or when they were dismissed or promoted. To work through many candidates at once, filter by reason first. Each reason shows how many candidates it has.

- **Dismiss or reopen many:** tick candidates one by one, or choose **Select all … that match** to take every page of the current filter. Signals shows the exact number and asks once before it changes anything. Candidates that arrive after you selected are not touched. To bring candidates back, open **Dismissed**, select them, and choose **Reopen**.
- **Promote many:** tick each person yourself, up to 100 at a time. The confirmation lists the name, company, and LinkedIn profile of each, and names the ones that can't be promoted. Two candidates with different addresses of the same LinkedIn profile, such as www.linkedin.com and vn.linkedin.com, become one contact.

The result stays on the page until you close it, change the filter, or start another bulk action. It names every candidate that was left as it was, up to 20 of them after a dismissal or reopening. That happens, for example, when someone else changed the candidate after you selected it.

When you promote someone from Quarantine, Signals can use the LinkedIn picture saved during the check if the contact has no picture, the saved address is still valid and the profile addresses match. A country address such as vn.linkedin.com can match for promotion without matching for the picture. The picture isn't used when you correct the profile address during promotion.

Contacts you promoted without a picture can still get one: run **Contact profile pipeline** from the agent gallery. It looks for a picture online, and it writes a persona for contacts that have none when there is enough evidence. By default a run takes up to 20 contacts, those with the lowest enrichment score first, with some places reserved for contacts that only wait for another X lookup; you can choose up to 50 when you start it. When more contacts are due than the number you choose, you can switch on **Go on until all are done**. Signals then works through the contacts due under the template's filters, one batch after the other, up to the number shown. In such a run, contacts that only wait for X come last. For particular people, ask your agent to start that workflow for those contacts only, up to 50 at a time. When RealTimeX's language model isn't available, the run can stop early, and the contacts after that point get no picture in that run. Not everyone has a picture that can be found this way.

After you import an X archive, the Automation page offers the same workflow for X contacts: **Work through all** takes the X contacts with an enrichment score of 40 or less that are due for profile work. If more are due than the template takes in one batch (20 by default), **Only the first N** takes just one such batch. These buttons and the switch **Go on until all are done** take no more contacts than the number they show. If more need work by the time you start, the rest wait for the next run. Several hundred contacts can take many hours, and Signals has to stay open until the run is done. Without a connected X account, Signals reads the public X pages one by one, which is slower.

The page of a running batch has a **Stop** button. Signals finishes the contact in progress, then ends the run. When a run ends before all contacts had their turn, its page says why and how many are left. If you close or restart Signals during a run, Signals marks the run as failed the next time it starts. Only a restart within the same second as the start of the batch can miss it; then restart Signals once more. To take the contacts that are left, run the workflow again from the agent gallery with **Go on until all are done** switched on. Unless the template has filters of its own, a run from the gallery takes every contact that needs profile work, not only X contacts with a low enrichment score. The switch is there only when more contacts wait than fit in one batch.

### Timeline vs. Graph View

Toggle between **Timeline** (chronological list) and **Graph** (visual dependency graph) views. The graph shows how steps connect — which searches led to which scrapes, which scrapes led to which contact updates.

## Workflow Scheduling

Recurring runs are owned by the RealTimeX host app, not by Signals. Schedule a workflow as a **RealTimeX Agent Flow** or a **calendar event**; when it fires, the agent calls back into Signals and the execution shows up under **Runs** like any other.

Signals no longer has a scheduling UI. The **Scheduled Workflows** table was removed — it could only show local maintenance sweeps and disabled legacy rows, never the Agent Flows and calendar events that hold your real schedules. `POST /api/workflows/schedule` now refuses agent templates with `RTX_SCHEDULING_REQUIRED`.

Signals runs its stale-terminal watchdog every 60 seconds. When Signals runs from its source code, an internal 60-second job tick normally does other housekeeping, too: avatar caching, embedding backfill, simulation retention and calibration, and profile pipeline drain. In the installed app this tick is normally off, because RealTimeX owns scheduling there. These are not user-facing schedules and need no configuration.

## Triggering Agents from RealTimeX

Use a RealTimeX workspace thread or terminal agent instead of the removed Cmd+K chat panel:

> "Query my low-score contacts and enrich the top five."

> "Start the Top AI Influencers template workflow via agent-tools."

Agents should call `GET /api/agent-tools` for the manifest, then `POST /api/agent-tools/invoke` with tools such as `query_contacts`, `start_workflow`, and `enrich_contact`. See `docs/agent-tools.md`.

## Agent Tools API (integration surface)

Signals exposes CRM and workflow tools over `POST /api/agent-tools/invoke`. Common tools include `query_contacts`, `enrich_contact`, `start_workflow`, `query_content`, `query_goals`, and graph/persona tools. Run `GET /api/agent-tools` at session start for the full manifest and JSON schemas.

If an answer has `ignoredKeys`, the tool didn't know these parts of the call, or couldn't read their value, and ran without them. The agent should stop and correct the call: a list can have entries that a mistyped filter should have left out, and a change can already be saved.

## What's Next

Agents generate data. Analytics help you understand it. Goals give it direction.

**Next: [Analytics and Goals](05-analytics-and-goals.md)** — Track agent performance, contact growth, and set demand generation targets.
