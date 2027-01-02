# Contacts and Enrichment

**Every relationship starts with knowing who you're talking to.**

---

## The Missing Piece

Paul Graham wrote that [AI is the missing piece in important, almost-completed puzzles](http://www.paulgraham.com/ace.html). Managing contacts across X and LinkedIn has been one of those puzzles for years. You know the pain: someone DMs you on X, you connect on LinkedIn, you exchange emails — and now that person exists in three places with no unified view. Traditional CRMs tried to solve this with manual data entry and expensive integrations. AI enrichment is the missing piece that finally makes it work.

Signals treats every person as a single record with multiple **identities** — their X handle, LinkedIn profile, email address — all linked to one contact. When an AI agent enriches a contact, it doesn't just add a field; it searches the web, scrapes profiles, and fills in the gaps automatically.

## The Contacts List

The Contacts page is your central directory. Every person in your CRM appears here, regardless of which platform they came from. Its default population—and the Contacts total on the dashboard—includes non-archived contact records, including your own self contact. Archived records are hidden until **Show Archived** is enabled, and internal platform-actor placeholders are always excluded. Candidate Quarantine is a separate review population; a candidate joins Contacts only after promotion creates a contact.

![Contacts list — your unified contact directory](assets/contacts-list.png)
*The Contacts list: search, filter by funnel stage, and see enrichment scores at a glance.*

Key features of the contacts list:

- **Search** — Find contacts by name, company, job title, account, the headline of an account, or email address. Capital letters and accents normally don't matter: "nguyen" also finds "Nguyễn"
- **Stage filter** — Filter by funnel stage (All Stages, Prospect, Engaged, Qualified, Opportunity, Customer, Advocate)
- **Any niche** — Show the contacts that belong to a niche. Niches and memberships marked as private don't show here.
- **Missing or not** — Show the contacts without an account, a current job, an email address, a fit score or tags, or those with neither a headline nor a bio. An address that is only the ID or handle of a Gmail account, or only predicted, doesn't count as an email address.
- **Any fit** — Show the contacts with fit tier A, B, C or Unknown, as your agent scored them. Unknown means scored, but the fit couldn't be told; contacts that were never scored are under **Missing: Fit score**.
- **Show Archived** toggle — Reveal contacts that agents have flagged for pruning (hidden by default)
- **Add Contact** — Manually create a contact or let agents discover them automatically
- **Enrichment scores** — Each contact shows a score from 0-100 indicating data completeness

On a phone or in a narrow window, the menus and **Show Archived** are behind **Filters**, which says how many filters are set. While they are closed, each filter shows as a chip that you can remove. The saved views stay above.

An email address or a job that is marked as private counts as there on this page. Your agent leaves private entries out unless it asks for them, so it can name more contacts without an email address or a current job than you see here.

### Understanding Enrichment Scores

Every contact has an enrichment score that reflects how much Signals knows about them. The score is computed on every write — creating a contact, updating fields, adding identities — so it's always current.

Scores break down intuitively:

| Score Range | Label | What It Means |
|-------------|-------|---------------|
| 0-20 | Sparse | Just a name and platform. Needs enrichment. |
| 21-50 | Basic | Has some fields filled in — company, headline, maybe an email. |
| 51-80 | Good | Multiple identities linked, most fields populated, tags applied. |
| 81-100 | Rich | Fully enriched — bio, location, website, multiple platforms, notes. |

The score isn't vanity. It drives agent behavior. The **Enrich Low-Score Contacts** agent specifically targets contacts with sparse or basic scores and fills in the gaps using web search and browser scraping. Signals tells the agents to search for people by name, company and the handles of public profiles, not by phone number or email address.

## Contact Detail

Click any contact to see their full profile.

When your agent rejected a company for this person, the Details tab normally has a card **Rejected companies** with the reason. **Link again** opens the contact form with the jobs that were removed. Check them and save, and the company is normally linked again.

![Contact detail — complete profile with identities and tasks](assets/contact-detail.png)
*Contact detail for Jason Calacanis: profile information, platform tags, and editable fields.*

These are its main tabs:

### Details Tab
The main profile view shows:
- **Contact Information** — Headline, bio, platform origin, and topic tags (investor, podcast, startups, tech-media)
- **Edit Contact** — Profile fields: name, company, title, headline, location, website, funnel stage, and free-form notes. Email, phone and messaging live under Identities & Channels.
- **Metadata** — Created date, last updated, enrichment score badge

### Identities & Channels Tab
Everything that identifies and reaches the contact, in two groups. The tab count adds both, so a
contact booked through a calendar invite with only a work email and a phone number shows
`Identities & Channels (2)`, not an empty record.

**Channels** are how you reach them: email addresses, phone numbers, and messaging handles (Zalo,
WhatsApp, Telegram, and others). Add, edit, or remove a channel here; label it Work, Personal, or
Other; mark it Verified; and use **Set as primary** to choose which email or phone the contact
header shows. Each type has one primary. Email, phone, WhatsApp, Telegram, and Zalo values link
straight to a mail, call, or chat.

**Platform identities** are the contact's accounts on social and content platforms. One person
might have:
- An X/Twitter identity (`@handle`)
- A LinkedIn identity (profile URL)
- A Gmail identity (email address)

Identities are how Signals maintains the golden record. When an agent discovers that a contact's X bio mentions their LinkedIn, it can link them automatically.

### Tasks Tab
Action items associated with this contact — follow-up reminders, outreach tasks, demo scheduling. Tasks have priority levels (high, medium, low) and due dates.

### Audience Tab
What the contact posts about, and the **Target Playbook**: the goal you have with them, and how to
reach it.

Choose a goal, then **Research this contact**. A RealTimeX agent reads what they published recently on
public pages, for about three minutes, and writes a runbook: which channel to use, what to do step by
step, and the sources with their dates and links. You can leave the page meanwhile. Opening the tab
never starts research by itself.

A runbook goes out of date after a few days, or when the contact changes. The playbook then says why
and offers **Refresh**. A dispatch doesn't need a runbook when Signals knows enough about the contact;
with thin evidence, a fresh runbook makes it possible. The playbook says before and after a dispatch
whether the run gets the runbook. One marked **Private** is shown only to you there.

When a source contradicts the profile, for example a new employer, the playbook lists the change with
its old and new value. Nothing is chosen for you: tick what is right, then **Apply** it once.

## The Explore Map

**Explore** in the sidebar draws the people who follow you, whom you follow or who are connected to you,
with the niches they belong to. It shows up to 200 people, those with the most recent link first, and
leaves archived contacts out. A click on a person opens their card; a niche's button above the map brings
its members out.

To make a launch for some of these people:

1. Press **Choose people**. A click or tap on a person now chooses them, and a second one takes them back.
   You can still move the map and zoom.
2. To choose several at once, press **Draw an area** and drag over them. Or press **List**: search by name
   or niche, tick people, or choose everyone the list shows. It has the people on the map, not all your contacts, and works with the keyboard alone.
3. The number over the map says how many people are chosen. **Clear** takes all of them back.
4. Press **New launch for … people**, type a name, and press **Create**. Nothing is saved before that.

You yourself can't be chosen. The choice stays while you look at the map, and is gone when you leave the
page. The launch's page lists the people, with links. A contact that was merged later counts as the one it
was merged into; archived and deleted ones don't count, and a simulation normally leaves them out. When there are
more than 100 people, a simulation of a shared launch takes 100 of them at random, unless it is started with other settings.

To launch for a whole niche instead, press the niche's button while nobody is chosen, and then
**New launch for** that niche. Such a launch can have members that the map doesn't show, too, and follows
the niche when people join or leave it. **About** that niche, next to it, opens the page of the niche.

## AI-Powered Enrichment (RTX)

Signals no longer runs in-process enrichment agents. Use **RealTimeX terminal agents** with the Agent Tools API:

1. `query_contacts` with `sort: "enrichmentScore"` and `order: "asc"` to find sparse profiles
2. RealTimeX Browser + **agent-browser** to read public profile evidence
3. `enrich_contact` to fill gaps in the CRM

See `docs/rtx-agent-browser-enrichment.md` and `docs/rtx-agent-orchestration.md`.

The **Automation → Workflows** agent gallery provides task briefs for RealTimeX terminal agents. Click **Run** to launch an agent on an RTX workspace thread; the agent executes via `realtimex-signals` and `POST /api/agent-tools/invoke`. Recurring schedules belong in **RealTimeX Agent Flows** — Signals `scheduled_jobs` do not execute agent templates locally.

## Smart Pruning

Not every contact deserves a spot in your CRM. The **Prune Inactive Contacts** agent evaluates your contact list and archives people who show no recent social activity, invalid profiles, or low engagement potential.

Archived contacts aren't deleted — they're flagged with metadata that records:
- **Who** archived them (which workflow run)
- **Why** (the agent's reasoning)
- **When** (timestamp)

You can restore archived contacts individually from their detail page or in bulk from the workflow run detail page. The "Show Archived" toggle on the contacts list reveals them when you need to review the agent's decisions. Archiving takes away a contact's links to other contacts, companies and niches, except private connections with people, such as one with you on LinkedIn. While it is archived, a sync or an import doesn't write its links again. After you restore it, the links to the employers in its stored jobs are back at once. The next X sync or import that includes the contact writes new links for following, and the next one from LinkedIn writes a new connection if the contact has none.

This is the AI equivalent of regularly cleaning your Rolodex, except the AI does the evaluation and you keep veto power.

Archiving also removes the stage, warmth and notes under Relationship on the contact's page, and restoring the contact doesn't bring them back.

## Deduplicating Contacts

Importing from several sources — an X archive, a LinkedIn CSV, a Gmail takeout, an agent research
run — tends to create more than one record for the same person. Worse, only the first record can
claim a given platform account, so the later ones are left with no identities at all and never
enrich properly.

The **Deduplicate & Merge Contacts** agent in **Automation → Prune** finds those records and
consolidates them. It matches on three levels:

- **Exact** — the same handle on the same platform, or the same email address when the names fit too.
  A Google contact has no handle of its own, only its address or name, so there the address decides.
  Two people can share an address, so with names such as Alice Hill and Bob Hill it is only a possible
  duplicate: it is listed with a confidence of 0.80 and the reason, and you decide about it alone.
  An address with more than 200 different names, such as a placeholder, is no sign of a duplicate.
  Entered first and last names, aliases and the names of merged contacts count there only when an
  address has more than 400 different combinations of names with them.
- **Name + company** — the same or a near-identical name at the same organization, which catches
  "Jim Fan" and "Jim Linxi Fan" at NVIDIA.
- **Graph overlap** — the same employer plus overlapping conversation threads, for cases where the
  names alone are not close enough to trust.

Identities, email and phone channels, employment history, interactions, tasks, and content move to
the surviving record, and anything the survivor was missing gets filled in from the duplicate. A job
at a company that your agent rejected for the other contact is normally left out, and the panel
normally names it. The duplicate is archived and stamped with the id of the record it was merged
into, so you can always see where it went. A merge never changes
who the survivor currently works for unless the incoming record carries a start date proving it
is the more recent job — the duplicate's employment is kept as history instead.

### Running it

**Run** opens a review panel rather than launching an agent. Detection and merging are both
deterministic, so there is nothing for a model to decide — the panel runs the same engine
directly, with no model cost and no terminal session to wait on. It lists each group with both
records side by side, marks the one it suggests keeping, and merges only when you press **Merge**
(or **Merge all**). Nothing is archived until you do. The search compares all contacts that
aren't archived. The panel says how many it compared and how many groups it found, and shows the first 50. Close it to stop a search.

The panel opens on **Tier 1 only**, where a shared email address or platform handle is the
evidence. With confidence 1.00 no judgment is needed. Below that, the contacts share an address but
can be two people: their names differ, or one of them fits several people there, such as a contact
without a name next to Alice Hill and Bob Hill. **Merge all** leaves these out. Press **Merge** on one only when you
know that it is one person. When one of its contacts was just merged in another group, scan again first.

Widen the scan to tier 2 or 3 when you want the fuzzier candidates, but read those groups before
merging — two people at the same company with similar names are
exactly what tier 2 is designed to surface, and occasionally they really are two people.

Merges are recorded the way agent runs are: they appear in **Runs** as a prune run with one step
per group, and they post a summary into the agent's thread alongside its agent runs.

### Keeping it clean automatically

Deduplication works best as two habits rather than one big cleanup:

1. **Dedupe at the source.** Imports already resolve platform claims before inserting, so a
   contact you have seen before is updated rather than duplicated. For a CSV or JSON file, ask your
   terminal agent to import it with dedupe.
2. **Sweep once in a while.** Open the panel, scan on **Tier 1 only** and press **Merge all**. It
   merges only the groups with confidence 1.00; read the others one by one, because merging cannot be
   undone. An installed Signals doesn't run this cleanup by itself.

For companies, the **Deduplicate & Merge Companies** agent finds duplicates in a conversation and merges those that you confirm. When it lists two companies
that are different ones, tell it so: it marks the two, and they normally aren't suggested again.

## Events

**Events** in the sidebar lists the conferences, hackathons and meetups your agent has recorded, newest first. Filter by **Upcoming**, **Live**, **Past** or **Date not set**, search by name or venue, and switch on **Include private** to show private events. Each row shows when the event happens (in the event's own timezone), its venue, its organizers and how many people registered, attended, spoke or judged.

An event's page shows its details and link, the organizations that organized or sponsored it, and the people grouped by role, each linked to their page. A contact who attended or spoke at events has an **Events** card on the Details tab with their roles there.

Events come in through your terminal agent: it creates them with `upsert_event` and links people and companies with their roles. To link a whole guest list, give your agent the CSV file and say which event it is for and what the people did there: registered, attended, spoke or judged. Without a role they are linked as registered. One import takes one role, so use a file per role.

## Companies

**Companies** in the sidebar lists your companies, funds and teams, also the ones without linked people. Above the list you can choose, with tags and niches only once there are any:

- **Tags** — companies that have every tag you tick
- **Without tags** — companies that have none of the tags you tick, for example the ones that aren't tagged as contacted yet
- **Any niche** — companies that belong to a niche, or where a member of it has a current job stored in Signals. With a niche chosen, you can list only one of the two; a company can be in both.
- **Any domain** — choose **Missing: Domain** for the companies without a primary web domain, also when they have a mail domain alias

The filters work together with the search and with each other. A tag you chose also shows as a chip below: remove it there or in its menu. Take off any other filter in its menu, or all filters and the search with **Clear filters**. A niche that the menu doesn't offer shows as a chip, too. For one marked as private, so does the choice between its members and employers. On a phone or in a narrow window, the menus, **Show archived** and **Clear filters** are behind **Filters**, which says how many filters are set; while they are closed, each filter shows as a chip that you can remove. Entries marked as private don't show here, and a private membership or job doesn't count.

When a company was created by mistake, open its page and press **Archive**. It leaves this list and keeps its history. If people are linked to it, Signals names them; remove them first. A later import or sync that still names the company can link a person again whom you removed here, and the company then comes back. Correct the entry in your contacts first, or let your agent remove the person with a reason. **Show archived** above the list, in a narrow window behind **Filters**, shows the archived companies, too. **Restore** on the page of a company brings it back, and it normally also comes back when somebody is linked to it.

## The Page of a Niche

The page of a niche shows in numbers who belongs to it and what is missing. You get there from **Companies**, when you choose a niche and press **About this niche**, from the Explore map, and from **Niches** under **Audience** on a contact's page, which leaves out a niche with the same name as one of the person's interests.

- **People, What is missing, Companies and Accounts** — press a line with an arrow to see the people or companies it counts.
- **Tags and Evidence** — how many people have each tag, and how many statements about the people, such as their job titles, have a web page as evidence. Private statements are left out there.
- **Where the memberships come from** — the source that is stored with each membership, for example an import.

Archived contacts don't count, and neither do niches, memberships and companies marked as private. Under **What is missing**, a private address or job counts as there, because this page is for you; under **Companies** and **Evidence**, a private job doesn't count. An agent that asks for the same numbers without private entries can therefore count more people without an email address or a current job. An address that is only the ID or handle of a Gmail account, or only predicted, doesn't count as an email address, on this page as in the agent's numbers.

## Multi-Platform Golden Record

The real power of Signals's contact system is the unified view. A founder you follow on X, connected with on LinkedIn, and emailed through Gmail shows up as **one contact** with three identities. Agents can enrich from any platform and the score reflects the combined data.

This matters because relationships don't live on one platform. The person who engages with your X thread might be the same person your LinkedIn connection introduced you to. Signals keeps that context intact.

## What's Next

You've got contacts in the system and agents enriching them. Now it's time to turn those relationships into content.

**Next: [Content and Publishing](03-content-and-publishing.md)** — Draft posts in Signals and publish to X and LinkedIn; use RealTimeX agents for AI-assisted drafting via agent-tools and RTX flows.

**Also see: [AI Agents and Automation](04-ai-agents-and-automation.md)** — RTX orchestration, agent-tools, and scheduling migration.
