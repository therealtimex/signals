# Analytics and Goals

**Activity is not outcome. Measure what matters.**

---

## Beyond Vanity Metrics

Running agents is activity. Generating leads, publishing content, and building relationships are outcomes. Most CRMs blur this distinction — they show you dashboards full of activity metrics (emails sent, calls logged, workflows run) without connecting them to business results.

Sam Blond, former CRO of Brex, has [argued](https://www.saastr.com/5-interesting-learnings-brex/) that today's top CRM players were built in another era — before AI, before solo founders, before the metrics that matter changed. Signals's analytics and goals system is designed for the way builders actually work: set a target, link the workflows that drive it, and record measured progress.

## The Analytics Dashboard

Navigate to **Analytics** in the sidebar to see your CRM's performance data.

![Analytics dashboard — five tabs of CRM intelligence](assets/analytics-dashboard.png)
*The Analytics dashboard: Contact Growth chart with date range selector. Five tabs cover Overview, Agents, Engagement, Content, and Sync Health.*

The dashboard is organized into five tabs, each answering a different question:

### Overview Tab
**"How is my CRM growing?"**

- **Contact Growth** — Area chart showing the new contacts of each day up to today, in your time zone. Days without a new contact count as zero. **All time** starts at your first contact and is shown by month once it covers more than 366 days. The tooltip shows exact counts.
- **Enrichment Score Distribution** — Bar chart showing how many contacts fall into each score range (Sparse, Basic, Good, Rich). A healthy CRM shifts rightward over time as agents enrich data.
- **Platform Mix** — Donut chart showing contacts by source platform (X, LinkedIn, Gmail). Helps you understand which platform drives the most relationships.

### Agents Tab
**"How are my agents performing?"**

- **Run history** — Timeline of agent executions with success/failure rates
- **Cost breakdown** — Token usage and API costs per agent type
- **Processing stats** — Contacts processed, enriched, archived across all runs

### Engagement Tab
**"How are my contacts interacting?"**

- **Funnel stage distribution** — How contacts move through Prospect → Engaged → Qualified → Opportunity → Customer → Advocate
- **Stage transitions** — Movement between stages over time
- **Top engaged contacts** — Ranked list of most active relationships

### Content Tab
**"How is my content performing?"**

- **Publishing volume** — Posts created and published over time
- **Top posts** — For each platform, the posts with the most engagement (likes, replies, retweets and so on). Views have their own column and only decide the order of posts with equal engagement. A post counts when Signals read its numbers within the selected range, whenever it was published
- **Averages** — For each platform, the average numbers per post. Each post counts once, with the newest numbers Signals read within the selected range, however often it was synced. A line above the posts says when Signals last read any numbers
- **Platform distribution** — Content split across X vs LinkedIn
- **Draft-to-publish ratio** — How many drafts actually ship

### Sync Health Tab
**"Is my data pipeline healthy?"**

- **Last sync times** — When each platform connection last synced
- **Sync errors** — Failed syncs with error details
- **Data freshness** — How current your contact data is

### Date Range Selector

All analytics support a time range filter in the top right: Last 7 days, Last 30 days, Last 90 days, or All time. This lets you zoom in on recent activity or see long-term trends.

## Reading Your Analytics

Here's how to interpret the analytics as a solo founder:

**Contact Growth accelerating** — Your Search agents are finding good prospects. The slope matters more than the absolute number. A steeper curve means your discovery is working.

**Enrichment scores shifting right** — Your Enrich agents are filling data gaps. If most contacts are still "Sparse," you need more enrichment runs. If they're "Good" or "Rich," your data quality is solid.

**Platform mix imbalanced** — If 90% of contacts come from one platform, you might be missing relationships on others. Consider running cross-platform search agents.

**Agent costs climbing** — Check the Agents tab. Each run shows token usage. If a single agent type dominates your costs, you might be over-running it. Scheduling helps spread runs evenly.

## Goal-Driven Demand Generation

Analytics tell you where you are. Goals tell you where you're going. Navigate to **Goals** in the sidebar.

![Goals list — track demand generation targets](assets/goals-list.png)
*The Goals dashboard: create targets with type, deadline, and progress tracking. Filter by status (All, Active, Achieved, Paused, Missed).*

### Creating a Goal

Click **Create Goal** and define:

- **Title** — What you're trying to achieve ("Generate 100 new leads", "Publish 50 LinkedIn posts")
- **Type** — Lead Generation, Content Publishing, Engagement, or Custom
- **Target value** — The number you're aiming for
- **Deadline** — When you want to hit it
- **Status** — Active, Paused, Achieved, or Missed

Goals appear as cards showing:
- **Progress bar** — Visual indicator of current vs. target (e.g., 40/100 contacts, 40%)
- **Type badge** — Color-coded category
- **Time remaining** — Days until deadline

### Status Tabs

Filter goals by status:
- **All** — Every goal regardless of status
- **Active** — Currently being worked toward
- **Achieved** — Targets met
- **Paused** — Temporarily suspended
- **Missed** — Deadline passed without hitting the target

## Goal Detail and Progress

Click into any goal to see its detail page.

![Goal detail — progress tracking with linked workflows](assets/goal-detail.png)
*Goal detail for "Generate 100 new leads": 40/100 contacts at 40%, progress chart over time, and linked workflow section.*

The detail page has these sections:

### Progress Tracker
- **Current value** — How much you've achieved so far
- **Progress bar** — Visual percentage
- **Manual adjustment** — Enter the change (the increment) in the number field, then click **Add Progress**. When another total than the one shown is stored by then, nothing is added at first: the page says what is stored now, and a second click normally adds to that

### Members
The companies and people that the goal works with, such as the shortlist of partner firms for a tender. Each has a link to its page and, when they are set, its role and status; above the lists, the page counts the members by status when at least one has a status, and by role when at least one has a role, the ten most frequent of each. The page shows the first 100 companies and the first 100 people. When the company, or a link that makes it or the person a member, is private, the member is marked **Private**: it is listed here with its role and status, too, and an agent sees what is private only when it asks for private data. If a member has more than one link, the page shows the first role and the first status on them, private links included, so it can show another one than your agent tells you. The dashboard has no control to change members: ask your agent, and it calls `upsert_goal` with `members` or `removeMembers`. Members don't count as progress and don't achieve the goal.

### Progress Over Time
The chart shows saved progress snapshots from the last 30 days. **Add Progress** adds the entered increment to the current value; `upsert_goal.currentValue` replaces it with the new absolute total. Neither creates snapshots, so the chart can remain empty or show older values after an adjustment. Use the current value and progress bar above it to check the latest recorded total.

### Linked Workflows
Click **Link Workflow** to record which templates support this goal. After a run, review its outcomes: enter the change (the increment) with **Add Progress**, or write the new absolute total with `upsert_goal.currentValue`. For example, from 40 leads to 45, enter 5 with **Add Progress** or set `currentValue` to 45. Reaching the target keeps an active goal active. Ask your agent to mark the goal achieved with `upsert_goal`.

### Editing and Managing Goals

The detail page toolbar includes:
- **Edit** — Modify title, target, deadline, or type. Only the fields that you change are saved; when one of them was changed elsewhere meanwhile, the form normally asks before it replaces it
- **Pause** — Temporarily suspend tracking
- **Delete** — Remove the goal entirely

### Linked Contacts
A goal can also name the people it is about. The page lists the first 100 of them under **People this goal is about**, apart from the members. The dashboard has no control for this: ask your agent to link them, and it calls `upsert_goal` with `contactIds`. When an active goal names exactly one person whose relationship goal is to connect on LinkedIn, it is marked achieved as soon as that connection is accepted or, with a configured owner, imported, and its value is raised to the target. The connection has to be recorded after the person is linked: linking someone whose connection Signals has already recorded doesn't mark the goal achieved, so ask your agent to mark it achieved with `upsert_goal`. A goal that names two or more people, or that is paused, missed or already achieved, never changes this way.

## The Goal Workflow in Practice

Here's how a founder would use goals and analytics together:

1. **Set a goal** — "Generate 100 new leads by end of month" (Lead Generation type)
2. **Link workflows** — Attach RTX Agent Flows or migrated search templates
3. **Run agents in RTX** — Weekly prospecting via terminal agents + agent-tools
4. **Monitor analytics** — Check the Overview tab for contact growth, Agents tab for run history
5. **Check goal progress** — Enter the newly counted leads with **Add Progress**, or write the updated absolute total with `upsert_goal.currentValue`
6. **Adjust** — If you're behind pace, increase RTX agent frequency or add more flows. If you're ahead, redirect effort to enrichment or content.

The goal becomes the organizing principle. Instead of randomly running agents, every run serves a measurable target.

## What's Next

You've set up analytics to understand your CRM and goals to direct it. Use RealTimeX terminal agents with `/api/agent-tools` for conversational CRM queries and workflow triggers.

**Next: [AI Personas](07-ai-personas.md)** — A short portrait of a contact, written from what Signals knows about them.

**See also:** [AI Agents and Automation](04-ai-agents-and-automation.md) — RTX orchestration and agent-tools integration.
