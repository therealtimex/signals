# RealtimeX marketplace plugin (Signals)

Package and distribute Signals through the **RealtimeX marketplace** — not public npm.

**Platform dependency:** [RealtimeX #1614](https://rtgit.rta.vn/rtlab/rtwebteam/realtimex-ai-app/-/issues/1614) (marketplace install orchestration for target-specific local apps).

## What ships

| Artifact | Path | Purpose |
|----------|------|---------|
| Plugin zip | `dist/com.realtimex.signals-plugin.zip` | Workspace provision, skills, flows, config |
| Target runtime | `dist/signals-{version}-{platform}-{arch}.tar.gz` | Compiled Local App runtime for one native target |
| Release manifest | `marketplace/release-manifest.json` | Generated v2 platform map, runtime contract, sizes, and SHA-256 digests |
| Signature envelope | `marketplace/release-manifest.sig.json` | Generated detached Ed25519 signature over the exact release-manifest bytes |

Plugin id: `com.realtimex.signals`  
Local app id: `47e45f71-3279-42f5-8e95-731de01b6eae`

Unreleased: The `start_workflow` agent tool now starts a template the way the app's Run action does. It refuses a deploy-only template, such as the Snowball Seed Scout, with `deploy_only_template` and records nothing; use Deploy instead. Before, embedded Signals sent the agent a brief that did nothing. It runs a pipeline template, such as the Contact profile pipeline, in Signals and returns the run, its status and the contacts it selected. Before, an agent could not start a pipeline with the tool. A pipeline started by the tool runs one batch of up to 50 contacts and starts no further batches. Setting `config.scheduleDrain` to `true` returns `VALIDATION_ERROR` before a run is recorded. `targetContactIds` now scopes the run: a pipeline processes only those contacts, and an embedded agent run's brief lists them. A pipeline run takes at most 50, an id that names no contact is refused, and so are contact ids that differ from the run's own `contactIds`. Before, the tool accepted `targetContactIds` and ignored it. `parentWorkflowId`, also ignored before, is now refused with a validation error that names it; start a child run with `dispatch_follow_on_workflow`. Rolling back to 0.2.33 restores the old behaviour: both parameters are ignored again; templates launch through RealTimeX when embedded, while standalone starts record the existing immediate failed fallback run without an RTX launch or brief.

Version 0.2.33: A relationship-goal dispatch's nurture run can now mark the task the dispatch created as done, with the new agent tool `update_task`. Before, the run's instructions named a task tool that does not exist, so the task stayed open. `update_task` takes the run and that dispatch's task only, moves the task only forward (to in progress or done), never reopens a done or blocked task, and refuses a run that failed or reported a refusal. The built-in Reply to Mentions and Cold Intro via Comments templates now tell the agent to find posts, read them, like and reply in RealTimeX Browser, with X replies posted through the Signals publish helper, instead of naming tools that do not exist (`search_web`, `fetch_url`, `engage_post`). Prune Inactive Contacts, Prune by Company and Deduplicate & Merge Contacts now say to report progress in the run's thread instead of naming a removed tool (`report_progress`). The first start of this version updates these built-in templates in an existing install, and like every built-in template update it replaces the instructions of all built-in templates, including any edits made to them; your own templates are not changed. Rolling back to 0.2.32 keeps the new template instructions, but its nurture runs again name the missing task tool. When an agent creates a contact whose name already belongs to other contacts, such as a contact imported with a name and company but no platform account, `create_contact` now lists those contacts in a new `possibleDuplicates` field and in its message. Before, it created the second contact without saying so. Signals still creates the new contact and merges nothing on a name alone. The agent can check the listed contacts and merge them if they are the same person. `resolve_platform_claim` accepts an optional `name`. For an account that no contact or organization holds, it lists the same-name contacts too, so an agent can attach the account to the right contact before it creates one. When two or more contacts share the name at the same company, `create_contact` no longer adds the platform account to one of them. Before, it added the account to one of them. It now creates a new contact and lists them, at most 25 (`query_contacts` finds the rest). A single contact with that name and current company is still reused, as before, and now also when the agent gives that company only as a current employment in `employments`. Names are compared as `query_contacts` compares them, and at the same company also in either word order, so “Dinh Van An” matches “Đinh Văn An”. Archived contacts are not listed.

Version 0.2.32: You can now deploy and redeploy the Snowball Seed Scout from the released app, including on Windows. These actions previously failed with “Missing scout script”. Redeploy keeps your existing Scout settings. Signals refuses a non-null relationship status when the contact has no goal. Clearing a goal also clears its status. Nurture playbooks now identify their run when updating a goal, so a late write from a failed dispatch is refused. When automatic achievement is off and a contact’s goal is to connect on LinkedIn, the nurture run reports an existing first-degree connection or an observed request acceptance for your review. It leaves the goal and interaction history unchanged and moves on to the next contact. An untagged late write can still change a goal restored to a non-null value or set a new goal.

Version 0.2.31: The Snowball Seed Scout queues the post links it finds again. Signals now sends each one to the RealTimeX Calendar as a proposal from the Signals Local App, authenticated with the private credential RealTimeX gives Signals when it starts it; before, RealTimeX refused the Scout's requests and nothing was queued. This needs RealTimeX 1.2.312 or later, with Signals started from RealTimeX Local Apps; otherwise the Scout reports that Signals is not connected for verified Calendar tasks and queues nothing. Signals stores each proposal before sending it, so a timeout or a lost response never creates a second proposal for the same post: a retry sends the stored one again, from the same RealTimeX installation only. If a different installation finds such a proposal, whether its outcome is unknown or RealTimeX already accepted it, it doesn't send it: the Scout reports that post as failed with `CALENDAR_PRODUCER_CHANGED`, and the stored proposal stays as it is. If RealTimeX doesn't confirm which installation Signals sends from, the Scout stores and sends nothing: a deployed Scout answers with an error that its Calendar identity isn't confirmed, and otherwise each post is reported as failed with `CALENDAR_PRODUCER_UNCONFIRMED`. When RealTimeX rejects a proposal, the Scout's result keeps the rejection's status, code and details for that post, alongside the posts that were queued, and Signals sends the same stored proposal again the next time the Scout offers that post. Signals no longer marks the Calendar task done itself when the dispatch launches the Network Snowball workflow: the dispatching agent reports it, and only a launch Signals confirms counts as success. Signals also no longer closes the dispatcher's terminal session after the launch. Three new tables hold the proposals and each Scout deployment's admitted Calendar templates; nothing already stored changes. Rolling back to 0.2.30 leaves these tables and their rows in place, and 0.2.30 starts and works normally on them, but its Scout goes back to the old request that RealTimeX refuses. After upgrading again, Signals uses the stored proposals as before.

Version 0.2.30: When a relationship-goal playbook ends failed, or reports every writing intent refused with no draft, Signals now restores the contact's prior goal even after the playbook's own run set the goal in progress again. On 0.2.29 the run's `update_contact` call that re-sent the in-progress status, which the playbook's steps ask for, counted as a later change, so the task was blocked but the goal stayed in progress. A contact's goal update time, the `relationshipGoalUpdatedAt` that `get_contact` returns, now changes only when the goal or its status changes: a write that sends the goal and status already stored leaves it as it was. A change the run makes to the goal or its status, such as another goal or marking it achieved, is still kept. Runs that failed on 0.2.29 are not backfilled.

Version 0.2.29: When a relationship-goal playbook is reported failed, Signals fails it as timed out or lost, or the run cannot be started, Signals now settles the task and goal changes that dispatch made. It also settles a completed run when the agent explicitly reports that every writing intent was refused and no proposal or draft was produced, using the new optional `result.writingOutcome: "refused_no_draft"` completion field. If its task is still to do or in progress, Signals marks it blocked and adds the failure reason, or says that no reason was recorded; it includes the run id when one exists. If the dispatch started the goal, Signals restores the prior goal and status only while the goal, in-progress status and recorded update timestamp still match. The comparison uses a timestamp with one-second resolution; a later write that returns the goal to the same goal and in-progress status within that second can still be reverted. The playbook now reads the contact's goal after its checks. A goal started while those checks run is not replaced; a `connect` playbook rechecks `contact_has_other_goal` and `already_connected` against that fresh state and stops only when one applies. A goal set during the checks but not started is the prior goal Signals restores. A task completed while Signals settles it stays completed. A completed run without that explicit signal is unchanged by this settlement, including one with no draft or a refusal reported only in text. Previously failed runs are not backfilled. When RealTimeX refuses to start a workflow, `start_workflow` now returns the reason, the same one the Workflows page gets when it starts that agent template: the error's message is the refusal's, and its details name the refusal's code (such as `invalid_source_url`, `research_target_unavailable`, `signals_not_running` or `launch_failed`), its HTTP status and its own details. Such a call now fails, with `success: false` and an error code (for example `VALIDATION_ERROR`, `CONFLICT` or `WORKSPACE_UNAVAILABLE`); before, the call succeeded, and its result was a second, failed run saying that in-process agent orchestration was removed from Signals. A template id that doesn't exist failed with a database error before; it now returns `NOT_FOUND`. The second run is no longer recorded; a failed run that the launch itself recorded, for example when Signals wasn't reachable or the launch failed, stays as before, and the error names it as `workflowRunId`. An unexpected error while starting is now returned as an `EXECUTION_ERROR` with its message, where before it too became that second, failed run.

Version 0.2.28: A finished workflow run now keeps its outcome: a late or repeated update no longer sets a completed, failed or cancelled run back to running, or a completed run to failed, and Signals logs a warning instead; an agent can still report as completed a run that Signals had failed as lost or timed out. Agents can now start a contact's relationship-goal playbook with the `dispatch_goal_tactic` tool, and make a target the default acting profile for its platform with `set_default_platform_target`. Starting a playbook, from the tool or from a contact's page, now first checks that the workspace Personality is bound, that RealTimeX grants it and that it isn't drifted or unavailable, that the default acting profile for the contact's platform is compatible with it (as `get_personality_binding` reports it; only X, LinkedIn and Facebook have acting profiles, so a Gmail contact gets every check but this one), and that a voice profile is approved. If a check fails, it stops before anything changes and says what to fix: the Personality state to resolve, which compatible profile to set as default, or which draft voice profile to approve. Before, it created the task, marked the contact's goal in progress and started the run anyway; with an unusable Personality or acting profile, that run refused minutes later. Starting the Contact Relationship Nurture workflow from the Workflows page doesn't run these checks yet. The playbook's steps now match the platform the run is for, so a run for LinkedIn gets LinkedIn steps, not X ones. They also leave out persona values that say the evidence is missing, such as a tone of "Unknown from available evidence", and no longer say what a contact responds to unless the contact's persona names it. `log_interaction` now lists the interaction types it accepts, and rejects any other type as a `VALIDATION_ERROR` that names them; before, it failed with an `EXECUTION_ERROR` and no details. The relationship-nurture workflow now tells the agent to log each touchpoint with a type `log_interaction` accepts: a direct message as `dm`, and a comment as `comment` on LinkedIn and Facebook or `reply` on X; before, its LinkedIn and Facebook calls failed. Contacts can now have a LinkedIn `connect` goal, which is marked achieved when the agent logs `connection_accepted` or when a LinkedIn Connections import or sync shows the contact as a connection. A `connect` goal is refused for a contact whose platform isn't LinkedIn, pointing to `follow_back`, for a contact already connected or whose connect goal is already achieved, and for a contact whose goal is another one already started (in progress, paused or achieved), which a dispatch never replaces. LinkedIn runs, `connect` ones included, can't draft yet: activating a LinkedIn acting profile still fails (#596), so such a run stops at that step. Agents can now record a post they saw on a contact with `log_seen_post`: its link, an excerpt of up to 500 characters and when it was seen, kept private by default. Seen posts are persona evidence: a persona can name a post it drew on, and a persona built from a private post is itself kept private, so it doesn't appear on the contact's page, in simulations or in semantic search, and `upsert_persona` refuses to make it, or any later version that keeps any of its text, inherited or repeated, shared; generating the persona again replaces it, unless it was scoped local_only by hand: then generation doesn't replace it, and only an `upsert_persona` call that writes its text anew, repeating none of it, does. A contact whose generated persona names a private (local_only) niche is no longer listed as its member by `query_graph`, niche member counts or simulation audiences: its membership is now private too, even when the persona is shared. A membership recorded before stays as it is until the contact's persona is generated again, unless Signals recorded it at startup from the persona's interests, as it does for a persona written with `upsert_persona`: 0.2.28's first start makes that membership private. A request with unchanged evidence is skipped, and `generate_persona` with `force: true` rewrites it while the persona still names that niche. Rolling back to 0.2.27 keeps private personas private when read, but 0.2.27 lets `upsert_persona` share a persona built from a private seen post and stores as shared the persona from a persona job that 0.2.28 started, so let persona jobs finish before rolling back and don't re-scope private personas to shared on 0.2.27; after upgrading again, `generate_persona` with `force: true` or `upsert_persona` with scope `local_only` makes such a persona private again, but a niche that such a job named from the private post stays shared, as does the contact's membership in it. `start_workflow` no longer starts the Contact Relationship Nurture workflow, which runs for one contact at a time through `dispatch_goal_tactic`: it now refuses with an error that says so, where before it recorded a run that could only fail, and `list_workflow_templates` no longer lists that workflow.

Version 0.2.27: The Snowball Seed Scout now runs on Python 3.9, the `/usr/bin/python3` that Apple's Command Line Tools and Xcode install on a Mac. Before, it needed Python 3.11 or later, and where its `python3` was older it stopped at its first step with an ImportError, for example when it was run by hand outside RealTimeX. Where its `python3` was 3.11 or later, as on a RealTimeX desktop that gives shell tasks its own Python 3.11, it wasn't affected. `signals-pp-cli import contacts` and `reconcile` now read a CSV saved as Excel's "CSV UTF-8": the byte-order mark at the start of such a file hid its first column, so a file whose first column was `name` imported nothing and reported no error. Merging contacts now also moves their email candidates, the organization activity entries and the organizations (as owner) linked to them, the snowball candidates promoted to them and their media, such as an avatar, to the contact kept; merging organizations now also moves the snowball candidates promoted to them, their embeddings and their media. Before, these stayed linked to the merged-away record, which is archived. The merged-away contact's stored avatar moves only when the contact kept shows no picture, whether from a stored picture, a linked profile or Gravatar, so it never replaces the picture the contact kept shows. A persona the agent was still building for the merged-away contact, even one it was saving as the merge ran, is now stopped rather than finishing on the archived contact: its job ends as `superseded`, with the code `contact_merged`. Where both records have an email candidate for the same address, the record kept keeps its own, unless only the merged-away one was verified or found invalid. Links left on records merged before this release stay where they are: this release doesn't move them, and merging the same records again doesn't either, because they count as already merged. LinkedIn Connections imports, from a CSV or a Basic Data Export zip, now keep a contact whose quoted field spans several lines, such as a multi-line position or a cell edited in Excel, instead of splitting it in two: before, that contact lost the rest of its row and the second half became an extra contact with garbled fields. Google Takeout contact imports from a CSV now keep reading after a cell that holds a double quote without being quoted itself, such as 27" Displays in a file edited by hand, where before every row after it could be lost. Both imports, and their previews' row counts, now read the file the same way. Contacts already imported this way stay as they are: importing the same file again updates the affected contact, but doesn't remove an extra contact an earlier import created. Signals now applies its database migrations with foreign-key enforcement off and checks each migration itself, so a migration that rebuilds a table keeps the rows that refer to that table instead of deleting them. If a migration would leave a new reference to a row that doesn't exist, the upgrade stops with an error that names the migration and the tables involved, and none of that upgrade's migrations is applied. A database that already has such a broken reference still upgrades, and keeps it as it was.

Version 0.2.26 adds events as their own records, each with a name and an optional start, end, timezone, venue, provider (Luma, Eventbrite, Meetup or other), source link and description, and a status (active, the default, or cancelled); an event with no start is `unscheduled`. People link to an event as `registered_for`, `attended`, `spoke_at` or `judged`, organizations as `sponsored` or `organized`, and a goal can target one event. An event's phase (`unscheduled`, `upcoming`, `live` or `past`) is worked out each time it is read, so it never goes stale; a cancelled event shows its status beside its phase. New agent tools create or update events (`upsert_event`), list them with their phase, organizers and member counts (`query_events`), list an event's people and organizations by role, optionally only the people who work or worked at a given organization (`query_event_members`), and delete an event with all its links (`delete_event`); `upsert_goal` takes an `eventId`, `get_contact` returns the contact's events, and `upsert_edge`, `query_graph` and `semantic_search` accept `event` as a node type. `query_events`, `query_event_members` and `get_contact` return `local_only` events and roles only when `includeLocalOnly` is passed. `signals-pp-cli import contacts --event <id>` links every created or matched contact to an event, with `--event-role` choosing the role, and running it again adds nothing. A new **Events** page in the sidebar lists events by phase, with a search by name or venue and an **Include private** switch; each event has its own page with its organizers, sponsors and people by role, and a contact's Details tab shows their events. Merging contacts or organizations moves their event roles to the one kept, and archiving a contact drops its event roles. A workflow run whose agent terminal stays busy, such as a Contact Web Research run, now ends 4 hours after it started in an installed app too, where before it could stay running indefinitely: the run fails as timed out, its research target is released, its terminal is queued for cleanup, a message in its thread says it failed, and every running RealTimeX browser session except the shared `signals-publish` one is stopped, including those of other runs still in progress. Signals no longer fails with "database is locked" when several of its processes open a new database at the same time. Releases now also publish the signing public key, `release-manifest.pub.pem`, beside the signed manifest; the repository's `npm run verify:release-signature` checks a manifest only against a key committed in the repository, and no key is committed yet. Duplicate detection for contacts and organizations, and `create_contact`'s match on name and company, now fold Đ, ß, ø and similar letters, so "Dinh Van An" matches "Đinh Văn An" and "Dong A Bank" matches "Đông Á Bank", while "Inh Van An" and "Ông A Bank" no longer do; `create_contact` also reuses an existing contact when any of their current jobs is at that company, not only the one shown as their company. `signals-pp-cli import contacts` and `reconcile` now read the camelCase CSV headers that JSON rows use, such as `platformHandle` and `profileUrl`, which were ignored before; when a file has both spellings of a column, the snake_case one is used and a warning names the ignored header. In agent tools, `query_workflows` accepts `workflowType: "persona"`, which returned a validation error before, and the niche and event searches fold İ to i and ignore the ʻokina, so "istanbul" finds "İstanbul" and "hawaii" finds "Hawaiʻi", while a search of only ʻokina and spaces matches nothing instead of everything. Upgrading adds one database table, `events`, with two indexes (migration 0041, additive); no existing table changes. The runtime is unchanged from 0.2.25 (Node.js 24.22.2), so a Local App already on 0.2.25 needs no change to its command. A database upgraded to 0.2.26 still opens on 0.2.25 and keeps its events, but each time 0.2.25 starts it deletes every link to an event (the people registered for, attending, speaking at or judging it, its sponsors and organizers, and a goal's event), so back on 0.2.26 those events have no one linked: once events have links, don't roll back to 0.2.25, or restore the backup taken before the upgrade instead.

Version 0.2.25 runs Signals on Node.js 24.22.2 (module ABI 137), the Node RealTimeX installs for Local Apps, so it needs a RealTimeX desktop that runs on Node.js 24. A Local App whose command is `node` gets that Node from RealTimeX; one whose command is an absolute path to Node.js 22 must be pointed at Node.js 24.22.2 when it moves to this build. Started on a Node other than 24, Signals stops before it opens the database, with a message naming the ABI it needs and the Node it got (another Node 24 release starts, with a warning), and `GET /api/health` now reports the Node it runs on. The app's fonts are now bundled with Signals, so building it no longer downloads Google Fonts; text looks the same, and Vietnamese is spaced slightly tighter because each font is one file. When RealTimeX can't confirm that a Contact Web Research handoff reached the research thread, the run now stays live instead of failing at once: polling the run shows it in progress, asking again returns the live run instead of starting a second one, and a late result completes it normally. If nothing is heard for 15 minutes and RealTimeX reports the research terminal idle, the run fails as `dispatch_lost`; if RealTimeX can't be reached, after up to 4 hours. The research status now also returns the identity provenance, the aliases added, the profile sections read and the number of employments saved, as the run reported them. Re-importing a cohort with `--dedupe`, which is off by default, now also catches same-name duplicates: a row whose name matches an existing contact (ignoring case, accents and honorifics, so "Dinh Van An" matches "Đinh Văn An") but no identity or email is flagged `possible_duplicate` and skipped unless `--allow-possible-duplicates` is passed, and a `contactId` column from an earlier import's mapping forces the match. A Gmail Takeout re-import with an empty title or company cell no longer clears the title or ends the current job. Changing a contact's company now keeps their employment history, ending the previous job instead of deleting it; `get_contact` returns each employment's start and end dates, and an organization's timeline shows a former member's interactions only up to the end of their time there. In agent tools, `query_contacts` returns `tags`, `archived` and the contact a merged one was merged into, and filters by `name` and `contactId`; `update_contact` takes `tags` as an array; `query_workflows` filters by exact `runId`; `query_workflows` and `query_niches` reject filters they don't know instead of ignoring them; `query_niches` `search` matches `%` and `_` literally and ignores case beyond ASCII; and `enrich_contact` lists only the fields it actually stored, and says in `warnings` when a title or profile field couldn't be stored. Upgrading adds no database migration.

Version 0.2.24 fixes the gaps found running a 603-guest event cohort through Signals. Contact Web Research no longer stalls silently: a run with no completion or heartbeat is failed as `dispatch_lost`, and a shared thread that stops answering is replaced before dispatch. Contacts get a readable ICP fit score (`score_contact_fit`), and `query_contacts` filters by tags, niche, fit tier and minimum score. Identities record where they came from (`self_declared`, `agent_verified` or `inferred`), research trusts identities a person linked themselves and keeps name differences as aliases, and it reads the LinkedIn Experience section. `import contacts` accepts several identities per row with bio, headline, website, location, tags and `--niche`, returns a row-to-contact mapping, and checks every identity for duplicates instead of creating them. A new `remove_contact_identity` tool and per-platform handle checks clean up junk handles, and a new `upsert_goal` tool creates or updates goals, with `query_goals` hiding `local_only` links unless asked. Composed nurture runs now carry an account objective, an inline or saved markdown brief, from dispatch through writing, launch and both review cards; without one, a run stays relationship-only and Signals never infers an objective. `signals-pp-cli` builds with Go 1.26.11 for standard-library security fixes. Upgrading adds nullable columns and one index (migrations 0039 and 0040, additive): fit-score fields and aliases on contacts, provenance fields on contact identities. On first start, research runs left stuck by the old dispatch are failed as `dispatch_lost`.

Version 0.2.23 adds **Allowed websites** for browser connections. Settings → Platform connections lists the websites Signals always allows, now including `https://lnkd.in` so LinkedIn short links open, and lets you add or remove websites per connection by pasting any link. When RealTimeX blocks a website during a workflow run, the run page names it and offers **Allow website…**; the change is applied to the RealTimeX session without restarting it or losing sign-in. This release also includes writing media in publish jobs and hardens X compose, builds `signals-pp-cli` with Go 1.26.9 for standard-library security fixes, and adds the Signals Dev Local App tooling for testing on the RealTimeX Dev host. Upgrading adds one database table (migration 0038, additive).

Version 0.2.22 makes email, phone and messaging channels first-class on the contact page: the Identities & Channels tab counts them alongside platform identities and lets users add, edit, label, verify, set primary and remove them, offers social-profile enrichment for contacts with a corporate email domain, and repairs contacts that earlier merges left with several primary emails.

Version 0.2.21 synchronizes TipTap composer state and adds deterministic verification to LinkedIn publishing, guards social posting against untracked payloads and fabricated URLs across X, Facebook, and LinkedIn, prevents duplicate submissions on verify timeout via verify_uncertain, and records observed LinkedIn profiles on Snowball attestation failures.

Version 0.2.20 fixes Facebook self-profile detection and adds a reviewed recovery proposal when a
Personality-bound workspace moves to a different directory. The recovery still requires explicit
approval before writing a new binding.

Version 0.2.19 expands Network Snowball from event-specific seeds to public URL sources, adds Luma
ingest and Hop 0 graph anchors, graduates verified candidates, and makes evidence acceptance,
terminal teardown, launch configuration, and browser-lease recovery safe under concurrent runs.
The dashboard now exposes consistent contact totals and actionable pending work, while email
enrichment gains an evidence-backed intelligence ladder. QA Local Apps report and wait for required
RealtimeX permissions. `signals-writing` stays at 1.1.0.

## Build

Dependency installation, release builds, and smoke tests require exact Node `24.22.2` (module ABI `137`), matching the Node the RealtimeX host provisions for Local Apps (`nodeVersion` in the desktop app's `runtime-versions.json`). The installed runtime hard-fails on ABI mismatch, including Node 22 (ABI `127`), but warns and continues on compatible Node 24 patch drift. This prevents native dependencies such as `better-sqlite3` from being published for the wrong ABI without making an otherwise compatible host patch a startup blocker.

**Upgrading an installed Local App from a Node 22 build (0.2.24 or earlier):** the manifest's `args` stay `["server.js"]`. The Local App `command` must move to Node 24.22.2 together with the new artifact whose `server.js` it runs. A Node 24 build refuses to start on Node 22, and a Node 22 build refuses to start on Node 24, in both cases at the ABI check before the database opens. A rollback restores the previous artifact with `command` back on Node 22.16.0. `/api/health` `instance.node` reports the Node `version` and `abi` that are running. See [Upgrading an installed app](./local-app.md#upgrading-an-installed-app-from-a-node-22-build-0224-or-earlier); a hand-deployed app's absolute `server.js` path is a deployment detail, not a manifest change.

The release manifest and signature are generated release outputs and are not tracked. A native artifact build creates a one-target manifest; release CI merges all six target manifests before signing and packaging.

```bash
nvm use
npm run verify:node-runtime
npm run verify:marketplace-versions

# Builds the current native target and a one-target release manifest.
npm run build:standalone-artifact
npm run test:standalone-artifact

# Plugin pack (installs signals-publish skill deps, runs validate-plugin.cjs)
npm run package:realtimex-plugin
npm run test:plugin-package
```

## CI / GitHub Releases

| Workflow | When | What |
|----------|------|------|
| `.github/workflows/pr-ci.yml` | Pull request | React Doctor, Node/runtime contract verification, app quality gate, fresh-import verification, and integration smoke |
| `.github/workflows/native-runtime-smoke.yml` | Pull request touching a file its steps read (`.nvmrc`, `.npmrc`, package manifests, the build and migrate config, the runtime contract, the artifact build, entry, smoke and `LICENSE`, the release and Local App manifests, the `signals-pp-cli` build, sources, spec or tests), **except** the app source, content and migrations (`src/`, `guide/`, `public/`, migrations): its steps read those too, but `pr-ci.yml` builds and tests them on every PR, so a change only there does not run this workflow | Build and test `signals-pp-cli` (`test:signals-pp-cli`, as in `release.yml`), then build and boot the native artifact on all six targets; no upload, signing or publishing |
| `.github/workflows/release.yml` | Push to `main` or tag `v*` | For a new version, repeat every gate, build all native targets, sign and package the Marketplace bundle, then publish |

**Release on merge (recommended):** bump `package.json` and `realtimex-plugin/realtimex.plugin.json` to the same version in your PR. After merge to `main`, the release plan checks whether that version already exists. New versions repeat React Doctor, the consolidated quality and integration gate, all native runtime tests, and Marketplace package validation before publishing. Existing versions stop after the release plan, so docs-only or CI-only merges do not spend time rebuilding artifacts.

Each target archive is a production-runtime allowlist: compiled Next.js output, traced runtime dependencies, public and guide assets, and database migration data. CI rejects raw application source, tests, coverage reports, build scripts, source maps, and nested archives, then boots the extracted artifact against a fresh database on the same operating system and architecture. The boot must run the instrumentation hook (migrations, backfills, template seeding) and must not start the in-app scheduler: `scripts/standalone-entry.mjs` sets `SIGNALS_SCHEDULER_ENABLED=0`, because RealTimeX owns scheduling for installed Local Apps.

Pull requests do not package or publish Marketplace artifacts; only runtime-touching pull requests build and boot them, through `native-runtime-smoke.yml`. Publishable `main` and tag releases build and smoke-test `darwin-x64`, `darwin-arm64`, `linux-x64`, `linux-arm64`, `win32-x64`, and `win32-arm64`, then merge their target manifests. This target set maps 1:1 to the host packages published by `realtimex-sdk`. The marketplace selects exactly one artifact using `${process.platform}-${process.arch}`.

Release pushes require these repository settings:

- Secret `SIGNALS_RELEASE_SIGNING_PRIVATE_KEY_B64`: base64-encoded Ed25519 PKCS#8 PEM private key.
- Variable `SIGNALS_RELEASE_SIGNING_KEY_ID`: identifier for the corresponding public key pinned by the marketplace.

The private key never ships. RealtimeX must verify `release-manifest.sig.json` against its pinned publisher public key before parsing the manifest, then verify the selected artifact's SHA-256 before extraction.

One-time publisher setup (store the private file outside the repository):

```bash
openssl genpkey -algorithm Ed25519 -out signals-release-private.pem
openssl pkey -in signals-release-private.pem -pubout -out signals-release-public.pem
base64 < signals-release-private.pem | tr -d '\n' | gh secret set SIGNALS_RELEASE_SIGNING_PRIVATE_KEY_B64
gh variable set SIGNALS_RELEASE_SIGNING_KEY_ID --body signals-2026-08-01
```

Give `signals-release-public.pem` and the matching key id to the marketplace trust-store owner. Rotate by adding the new public key before changing the repository secret and key-id variable.

**Verifying a release yourself.** `npm run verify:release-signature -- <release-manifest.json> <release-manifest.sig.json>` checks the envelope's version, algorithm, key id, file name and manifest SHA-256, then the Ed25519 signature, against the public key pinned in this repository at `marketplace/release-signing/<key id>.pub.pem`. The key id defaults to `PINNED_KEY_ID`; `--key-id <id>` picks another pinned key, and only a plain identifier (lowercase letters, digits and hyphens) is accepted. No option names a key file, so the command line cannot swap the trust root. A pinned key must be a regular file: a link there, to a release's own key or anywhere else, is refused. It prints one JSON line and exits 1 on any failure, with an `errorCode`: `PUBLIC_KEY_NOT_PINNED`, `KEY_ID_MISMATCH`, `KEY_ID_INVALID`, `PUBLIC_KEY_OVERRIDE_REFUSED`, `MANIFEST_DIGEST_MISMATCH`, `SIGNATURE_INVALID` and others. It never trusts a key shipped beside the release.

**Pinning a key.** Take its public half from whoever holds it: the `signals-release-public.pem` made at setup (above), or the trust-store owner's copy. Commit it as `marketplace/release-signing/<key id>.pub.pem`. The id the verifier expects is `PINNED_KEY_ID` in `scripts/verify-release-signature.mjs`; change both together when the key rotates.

Each release also publishes `release-manifest.pub.pem` and logs `Release signing public key <key id>: sha256 <hex> (SPKI DER)` in its "Sign release manifest" step. Compare the pinned file against both. They come from the same workflow run and the same secret, so they confirm the pin; they don't replace it. Anyone who could change the secret or the workflow controls both.

```bash
# The fingerprint of a pinned or published key, to compare with the workflow log line
openssl pkey -pubin -in marketplace/release-signing/<key id>.pub.pem -outform DER | shasum -a 256
```

**Manual tag (optional):** pushing `vX.Y.Z` still triggers the same `release` job when the tag matches `package.json` and the release does not already exist.

```bash
# Optional manual path (same outcome as merge when version already bumped)
git tag v0.1.10
git push origin v0.1.10
```

Gate logic: `scripts/ci/should-publish-marketplace-release.mjs` (`--main` or `--tag=vX.Y.Z`).

Marketplace store upload uses the publisher scripts below (install orchestration in the desktop app
remains tracked under RealtimeX #1614).

### Publish to marketplace (after GitHub release)

The GitHub release ships `dist/com.realtimex.signals-plugin.zip` with workspace provisioning
layout. The marketplace API validates a **skill + local-app** capability contract, so upload a
repacked bundle that keeps the same files and adds manifest overlays pointing at the six signed
`.tar.gz` assets on the GitHub release.

1. Download or build the release artifacts for version `X.Y.Z` (`com.realtimex.signals-plugin.zip`
   and `marketplace/release-manifest.json` from the tag, or local `dist/` + `marketplace/` after CI).
2. Repack:

```bash
npm run repack:marketplace-plugin
# or: node scripts/marketplace/repack-plugin-bundle.mjs \
#   --zip dist/com.realtimex.signals-plugin.zip \
#   --manifest marketplace/release-manifest.json
```

3. Upload with publisher credentials (RealtimeX Secrets login for
   `marketplace-info@realtimex.co`, or equivalent):

```bash
rtxexec \
  --env KC_USER=secret://marketplace-info-realtimex-co-9c17fb18#username \
  --env KC_PASS=secret://marketplace-info-realtimex-co-9c17fb18#password \
  -- node scripts/marketplace/publish-release.mjs --submit --approve --publish
```

Omit `--approve --publish` to leave the release in review. The script targets plugin id
`e1c6dd2e-4222-44fe-9e7d-55c6e9e14feb` (`com.realtimex.signals`) and API host
`https://marketplace-api-next.realtimex.ai` by default.

Source layout: `realtimex-plugin/` (manifest, templates, marketplace specs). Three skills are copied from `.claude/skills/` at package time: `realtimex-signals`, `signals-writing`, and `signals-publish`. Signals Writing ships one zero-dependency CJS helper; its development reference corpus under `docs-dev/refs` is never packaged. The `signals-publish` skill's `x-publish.cjs` delegates to the host **`agent-browser` CLI** (locked external skill); the plugin zip contains **no** `node_modules`. Source `SKILL.md` paths stay under `.claude/skills/`; packaging rewrites them to `skills/` in the zip.

### 0.2.4 Personality migration

- Plugin 0.2.3 keeps `signals-writing` 1.0.0 in the legacy-unbound compatibility lane. Upgrading to
  0.2.4 activates the Personality-aware 1.1.0 gate; unbound workspaces can create only labelled,
  targetless, unaudited sketches until a binding is approved.
- Workspace provisioning manages `AGENTS.md`. Redeploying 0.2.4 can remove an older binding's
  dynamic Personality index span and temporarily report `drifted` / `index_pointer_missing`.
  Recover by approving one new Personality projection. The new static pointer is unmanaged and
  prevents later proposals from adding another dynamic index block.
- Existing variants without Personality lineage stay `legacy_unbound` and retain their original
  audit hashes; the upgrade does not backfill or revoke them.

Plugin validation uses `scripts/vendor/validate-plugin.cjs` (override with `REALTIMEX_PLUGIN_VALIDATOR`). Packaging fails if the validator is missing.

## Local dev install (before #1614 automation)

1. **Plugin:** RTX Admin → Plugins → Upload `dist/com.realtimex.signals-plugin.zip`, enable, configure, **Deploy** workspace provision.
2. **Verify provision (QA):** `node scripts/qa/verify-signals-plugin-provision.mjs` (after Deploy). Set `STORAGE_DIR` to the RealtimeX storage root when checking deployed skill files. Deploy is UI-only today — not on `realtimex-pp-cli`.
   - Confirms installed plugin id/version matches repo `package.json`
   - When workspace is deployed, compares deployed `x-publish.cjs` sha256 to repo source
3. **Publish QA (no public post):** `x-publish.cjs --dry-run` after `signals-publish` browser session is on an `https://x.com` tab.
4. **Local app (dev fallback):** run a source checkout as a Signals Dev app on the RealTimeX Dev
   host with `node scripts/qa/qa-local-app.mjs up` (#541, AGENTS.md §10). Use
   `npm run test:standalone-artifact` for extracted-archive QA.
5. **Flows:** Import `flows/*.agent-flow.json` from the plugin zip via Admin → Agent Flows (until platform auto-import lands).
6. Start Signals from **Settings → Local Apps**, open provisioned workspace terminal agent.

## Production path (after #1614)

1. User purchases bundled marketplace SKU.
2. Platform verifies the publisher signature, selects the host target, verifies its digest, extracts that runtime, registers the local app, and links entitlement.
3. User enables plugin → deploy workspace → start Local App (post-purchase wizard).

## Publisher checklist

1. Bump `package.json` version (plugin `realtimex.plugin.json` version should match).
2. Let gated release CI build and boot every supported target.
3. Confirm CI merged `marketplace/release-manifest.json` with all six target keys.
4. Confirm `marketplace/release-manifest.sig.json` verifies with the pinned publisher key.
5. Run `npm run repack:marketplace-plugin`, then `publish-release.mjs` (see **Publish to marketplace**).
6. Confirm the public catalog lists the new version at
   `https://marketplace.realtimex.ai/plugins/com.realtimex.signals`.

## Permissions

Declared in `rtx-manifest.json` and `realtimex-plugin/marketplace/local-app.manifest.json`:

- `credentials.list`, `credentials.use`, `webhook.trigger`
- `llm.embed`, `llm.chat`
- `desktop.browser`, `desktop.runtime-sessions`

## Related docs

- [`realtimex-local-app.md`](./realtimex-local-app.md) — architecture
- [`local-app.md`](./local-app.md) — startup contract (embedded vs standalone dev)
- [`flows/README.md`](../flows/README.md) — Agent Flow import
