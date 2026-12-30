# Content and Publishing

**Build in public. Ship content that compounds. Let AI handle the grind.**

---

## The Content Loop

If you're building a startup, content is how the world finds out. X threads, LinkedIn posts, build-in-public updates — this is the engine that turns followers into customers and connections into collaborators. But the content loop has always been a grind: write, format for each platform, publish, track, repeat. For solo founders, it's the first thing that gets dropped when shipping takes priority.

Signals makes the content loop AI-native. Write once, adapt across platforms, publish through browser automation, and track everything in one library. The AI doesn't replace your voice — it handles the mechanical parts so you can focus on what you actually want to say.

## The Content Library

The Content page is your central hub for everything you've written, drafted, or published.

![Content library — browse and manage content across platforms](assets/content-library.png)
*The Content library: filter by type (All, Posts, Inbound, Drafts) and platform (X, LinkedIn, Gmail). Each item shows engagement status and timestamps.*

The library supports several views:

- **All** — Every content item across all platforms
- **Posts** — Published content
- **Inbound** — Content others have sent you (replies, mentions)
- **Drafts** — Work in progress, not yet published

Platform filters let you narrow down to X, LinkedIn, or Gmail content. Each item shows its type (Post), authorship (authored/inbound), status (draft/published), engagement data, and creation date. A dash in place of a number means that no reading of it is stored. The page of an item says when its numbers were read and names those that are older. If no time of reading is known, it says when they were saved or, next to newer ones, that no time is known. It normally shows the views when X sent them. If the item went out as several posts, the page has the numbers of each one, and the list names the platform its numbers are from.

## Composing Content

Click the **Compose** button to open the compose dialog — the central place for creating new content.

![Compose dialog — write and publish posts with platform controls](assets/compose-dialog.png)
*The Compose dialog: platform selector (X/LinkedIn), publish mode (Auto/Review), thread toggle, media upload, and character count.*

The compose dialog packs a lot into a clean interface:

### Platform Selector
Toggle between **X** and **LinkedIn** at the top. The character counter adjusts automatically — 280 for X, 3,000 for LinkedIn.

### Publish Mode
Two modes, inspired by what Andrej Karpathy calls the [autonomy slider](https://karpathy.ai/) — the idea that AI should range from full human control to full autonomy, and you pick the level:

- **Auto** — Headless browser publishing. The agent opens a browser, types your content, attaches media, and publishes. You don't see it happen.
- **Review** — Headed browser mode. The browser opens visibly, fills in your content, and pauses before the final click. You review and confirm.

This is the "Iron Man suit" model of AI assistance. Auto mode is for routine posts you've already reviewed in the compose dialog. Review mode is for high-stakes content where you want to see exactly what's going out.

### Thread Support
Toggle **Thread** mode to compose multi-part X threads. Each segment gets its own text area with an individual character count. Threads are published sequentially through browser automation — the agent posts each part as a reply to the previous one.

### Media Upload
Drag and drop images (JPEG, PNG, GIF, WebP up to 5 MB) into the upload zone. The media system tracks platform-specific constraints — X allows 4 images per tweet, LinkedIn has different dimension requirements. Media thumbnails preview below the upload zone, and you can remove individual attachments before publishing.

### Action Buttons
- **Cancel** — Discard the compose session
- **Save Draft** — Save to your content library without publishing
- **API Publish** — Publish via platform APIs (requires X API Basic tier at $200/month)
- **Publish** — Browser-based publishing (free, works with any account)

## Writing with your terminal agent

Start from a Launch and run the **Platform-native writing** template. The RealTimeX terminal agent
reads the workspace Personality files first, then uses the approved binding, voice evidence, and a
source-backed evidence spine to create independent X,
LinkedIn, and Facebook variants. Each variant is measured, audited, and shown as an approval card
with the facts it needs and uses, voice drift, risk, and publishing capability.

The card makes two separate statements. The **audit** checks facts against the sources, private facts,
platform limits and writing rules. It doesn't say whether the text is worth sending. Under **Text** you
read the agent's own view: whether the reader gets something from it, whether it fits the aim, its
tone, length and voice, and where the agent isn't sure. That view is no permission to send and no
promise of an answer. Older drafts show "not judged". After a change to the text, the earlier remarks
are no longer shown.

If no approved voice exists, the agent asks for at least three real, self-authored samples, shows
the derived profile, and waits for your approval. It then extracts source claims once and drafts
each platform directly from that shared spine—not by trimming one network's post into another.

Review the full cards and respond with `approve <variantId>`, `revise <instruction>`, or `reject`.
Approval materializes one inspectable content item. Publishing remains separate: only after you
say to publish should the item be sent to the publish agent.

| Surface | Writing | Publishing |
|---|---|---|
| X post and thread | Draft, audit, approve | Direct |
| LinkedIn post | Draft, audit, approve | Beta |
| LinkedIn repost with your own words | Draft, audit, approve | Beta |
| Facebook post | Draft, audit, approve | Direct |
| Other surfaces | No writing variant; explicit sketch only | Draft/export only |

For a **LinkedIn repost with your own words**, give the agent the address of the post. The approval card,
the draft's page and the approved item show whose post it is, its first words and a link to it. The
agent read the author and the first words from the post, so open the link before you approve. Your
approval counts for exactly the text and the post that the draft has when Signals stores the approval:
a draft with another text or another post needs a new one. Signals takes the address of the post itself, not a short link (`lnkd.in`). A repost without
words of your own isn't supported.

When you say to publish it, an agent reposts it with the LinkedIn profile you chose. That profile must be
signed in in its RealTimeX Browser session, and LinkedIn must be in English. The publish script stops
before posting when the page doesn't show the approved author and first words. Sometimes LinkedIn gives
no proof that the repost is out. The content list then normally says "Not confirmed" and has no "Retry": look at
the activity of your profile. If the repost is
there, give the agent its link. If not, ask for a new draft of it and approve that.

The evidence spine prevents unsupported facts, numbers, dates, names, quotes, and citations from
slipping into a rewrite. A changed spine, body, target, voice, or audit invalidates old approval
and returns the item for review.

## Browser-Based Publishing

This is where Signals breaks from every other content tool. Instead of requiring expensive API access ($200/month for X API Basic, no LinkedIn write API at all), Signals publishes through actual browser automation.

Here's what happens when you click **Publish**:

1. **Session check** — Verifies your browser session is active (configured in Settings)
2. **Browser launch** — Opens Chromium (headless in Auto mode, visible in Review mode)
3. **Navigation** — Goes to the platform's compose interface
4. **Content entry** — Types your text character-by-character (to trigger platform-specific JS handlers)
5. **Media attachment** — Uploads images through the platform's file input
6. **Publication** — Clicks the post/share button
7. **Verification** — Confirms the post went live by checking for the published URL
8. **Screenshot** — Captures a screenshot of the published post for your records

For X threads, the agent posts each segment as a reply chain. For LinkedIn, it interacts with the Quill rich text editor and share box.

Review mode pauses before step 6, opening the browser window so you can see exactly what's about to be published. This is the trust-building step — you verify the content, media, and formatting look right before the final click.

## Content Detail

Click any content item in the library to see its detail view.

![Content detail — individual content item with metadata](assets/content-detail.png)
*Content detail: type tags (Post, authored, outbound, draft), full text, and timestamp.*

The detail view shows:
- **Type badges** — Post type, authorship, direction (outbound/inbound), and status (draft/published)
- **Full text** — The complete content without truncation
- **Timestamp** — When it was created or published
- **Edit** — Modify the content, change status, or re-publish
- **Post check** — For X posts published from Signals

### Checking a published X post

Press **Check post now** on the page of an X post you published from Signals. Signals reads that one post and tells you whether X shows it, whether the text, the kind and number of attached files and the links are what you sent, where the links go, and the numbers X shows today. When you publish through an agent, it can run the same check right after publishing.

Each line says **Right**, **Not right** or **Not checked** with the reason. The check doesn't play videos, doesn't compare what a picture shows and doesn't open links. It doesn't read the other posts of a thread, and it doesn't judge the files of a thread, because Signals doesn't know which file belongs to which post. An address written with http:// or https:// that X shows as plain text instead of a link counts as **Not checked**. An address written without them counts as a link only when X makes one of it. The check never changes anything on X.

If the X account that published the post is connected through the API, under the same user name, and its sign-in can be used, the check goes through the API. Otherwise, when Signals runs in RealTimeX and knows which account published the post, it opens the post in the RealTimeX Browser session that it publishes with, in a tab of its own that it normally leaves blank afterwards. That account must be signed in to X there, and nobody else may be using the session. The browser can come to the front when Signals opens the tab. In the browser, fewer things can be told for sure: a missing picture or link, and a text that differs where X may have translated it, count as **Not checked**, and Signals reads a number only when X's page is in English and shows it whole, not as "1.2K". Signals adds the numbers to the post only when the page shows all of them except the quotes; otherwise they are only in the check's result. The result says how the post was read.

## The Content Workflow in Practice

Here's how a typical content session looks for a solo founder:

1. **Ideate** — Use a RealTimeX terminal agent or your own notes to brainstorm themes
2. **Draft** — Write in Compose (or paste agent output) and refine in the editor
3. **Edit** — Add your personal voice and specific details
4. **Adapt** — Manually tailor tone/length per platform, or ask an RTX agent to rewrite for the second platform
5. **Publish** — Hit Publish in Review mode for the first few times, switch to Auto once you trust the flow
6. **Track** — Check your content library to see engagement data flowing in

The loop — from idea to published on both platforms — stays fast when creative work runs in RTX and publishing stays in Signals.

## What's Next

Content creation is one side of the coin. The other is automation — agents that create content, engage with your audience, and handle outreach on autopilot.

**Next: [AI Agents and Automation](04-ai-agents-and-automation.md)** — Deploy agents for search, enrichment, content creation, and engagement.

**Also see: [Analytics and Goals](05-analytics-and-goals.md)** — Track content performance and set publishing goals.
