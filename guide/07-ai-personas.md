# AI Personas

**A short portrait of a contact, written from what Signals already knows about them.**

---

## What a Persona Is

A contact record tells you who someone is. A persona describes how to talk to them. An AI model reads the evidence Signals holds about a contact and writes:

- **Archetype and tone** — A short label for the kind of person this is, and how they write
- **Summary** — A line or two on what they do and care about
- **Interests** — The topics they return to
- **What converts them** — What is likely to win them over
- **Formats they engage with** — The kinds of posts they respond to
- **Confidence** — How sure the model is, as a percentage. Little evidence should give a low number.

A persona is a model's reading of the evidence, not a set of facts. Check it before you rely on it, above all when the confidence is low.

## Where Personas Are Used

- **Audience tab** — Open a contact and click **Audience**. The **Persona** card shows the persona and the button that creates or refreshes it.
- **Target Playbook** — On the same tab, once the contact has a persona. Choose a relationship goal, and the playbook uses the persona to suggest steps and copy. If the persona's confidence is below 45%, or it has no interests and there are no shared seen posts to go on, it shows **Thin evidence** instead of advice.
- **Wind Tunnel** — When your agent tests a launch variant on a simulated audience, each simulated contact gets that contact's persona, if there is one. A run keeps the persona it started with, even if you generate a new one later.
- **Semantic search** — If Signals has the `llm.embed` permission, the persona's text is indexed, so your agent can find contacts by what they care about.

## Generating a Persona

1. Open a contact and click the **Audience** tab.
2. In the **Persona** card, click **Generate persona**.
3. Wait for the result. The button shows a spinner while it runs.

There are two other ways to get one:

- **Ask your agent** — For example: "Generate a persona for this contact." It uses the `generate_persona` tool.
- **Contact profile pipeline** — In **Automation → Workflows**, this template creates missing personas in batches for contacts with enough evidence. It can go on until all contacts are done. It also fills in missing avatars and X profile data.

Interests also become niches: Signals links the contact to a niche for each one. Generating again can add links, and never removes any.

## Refreshing a Persona

By default, Signals doesn't refresh personas on its own. You decide when.

- **Regenerate** — Writes a new persona right away, even if nothing has changed.
- **Stale** badge and **Refresh persona** — Appear when the persona is more than 30 days old. The badge looks only at age. If you have added posts or changed the contact's job since, click **Regenerate** without waiting for it.
- **Through your agent** — If the evidence hasn't changed, `generate_persona` keeps the current persona, however old it is, and makes no model call. Ask the agent to force it if you want a new one anyway.

A new persona replaces the old one everywhere except in Wind Tunnel runs that already exist. If generation fails, the old persona stays.

Two options that are off by default can refresh personas for you: a scheduled refresh job, and a Contact profile pipeline set to include stale personas. They replace a shared persona when it is more than 30 days old or its evidence has changed.

## Choosing How Personas Are Generated

Open [Settings → AI & agents](/dashboard/settings?tab=agents) and find **Persona generation mode**. The choice applies to every way of generating a persona.

- **Structured workflow** — The default. Signals sends the evidence to the chat model set up in RealTimeX and checks the answer. If the answer has the wrong form, Signals asks once more. It needs the `llm.chat` permission.
- **Terminal agent** — Signals writes the evidence to a brief file in the RealTimeX workspace and gives the job to your default terminal agent. You can follow its work in the **Persona Generation** thread. The button waits up to five minutes. If the agent finishes later, its persona is still saved, unless you have started another one in the meantime. This mode needs the **Desktop Runtime Sessions** permission and a default terminal agent for the workspace.

Both modes need Signals to run as a RealTimeX Local App. If the mode is set by `SIGNALS_PERSONA_GENERATION_MODE` in the environment, you can't change it here.

## What a Persona Is Built From

Signals sends a fixed selection, not the whole contact:

- **Name, job and profile** — The contact's name, current title and company, and the location and bio from its platform accounts. A location or bio that was only given when the contact was created is shown on the contact but not sent.
- **Platform accounts** — Handles, bios, follower counts and similar figures of active accounts
- **Published posts** — Up to 20 of the latest posts linked to the contact, the first 500 characters of each. Emails and direct messages are left out.
- **Shared interactions** — Up to 20 of the latest interactions marked as shared, with their summaries
- **Current employer** — Its name, type, domain and description
- **Niches** — Those linked to the contact, except the links that persona generation added itself
- **Seen posts** — Up to 10 of the latest posts your agent saw and logged for this contact, up to 500 characters of each

If this is too much for one request, Signals leaves out the oldest entries: published posts first, then interactions, then seen posts.

At least one of these must be there: an active platform account, a published post, a seen post, or three shared interactions.

## When a Persona Can't Be Generated

The message appears in the **Persona** card. These are the common ones:

| Message | What to do |
|---------|------------|
| **Insufficient evidence to generate a persona** | Add a platform account to the contact, or ask your agent to log a post it has seen from them. |
| **Chat requires Signals running as a RealtimeX Local App** | You are running Signals on its own. Start it from RealTimeX. |
| **Chat permission not granted** | Approve `llm.chat` for Signals in RealTimeX under **Settings → Local Apps**. |
| **RealtimeX chat provider is unavailable** | Check the model settings in RealTimeX, then try again. |
| **Persona synthesis output failed validation** | The model's answer had the wrong form, and so did its second try. Try again. If it keeps happening, choose another model in RealTimeX. |
| **No default terminal agent for the Signals workspace** | Set one in the RealTimeX workspace settings, or switch to **Structured workflow**. |
| **Grant 'Desktop Runtime Sessions' to Signals** | Approve it in RealTimeX under **Settings → Local Apps**. |
| **RealTimeX desktop isn't running** | Start RealTimeX, then try again. |
| **The agent did not return a persona within 5 minutes** | Open the **Persona Generation** thread to see what the agent is doing, or try again. |

## Privacy

### What is never sent

These never go into the evidence for a persona:

- The contact's email address and phone number fields
- The text of emails and direct messages stored in Signals
- Tags, funnel stage and scores
- Interactions marked as private, except seen posts
- Employers, companies and niches marked as private

An import can also store an email address or a phone number as the contact's name, or as an account's handle or display name. Signals filters these three places:

- **Email addresses** that it recognizes are taken out. Some unusual ones are not recognized and can still reach the model, for example an address with a quoted part that starts with a space and contains an @.
- **Phone numbers** of 7 to 15 digits are left out when the number is the contact's whole name, or the handle or display name of a WhatsApp account, and is written with only digits, spaces, dots, dashes, brackets and +, with or without tel: in front. On other platforms, digits alone can be an account id, so such a number is left out only if it starts with + or tel:. A number written another way, for example with a slash or an extension, can still reach the model, and so can a number inside a longer name.

Other text is sent as it is written. An email address or a phone number in a job title, a company name, someone's bio or a post goes along with that text, and so does the summary of a shared interaction, also when it describes an email or a direct message.

### Private seen posts make the persona private

A post your agent logs is private unless the agent marks it as shared. A private post may still be used as evidence. If one is, the persona built from it is private too.

A private persona stays out of sight:

- The **Persona** card shows a **Private persona** badge and a short note, but none of the persona's text and no button.
- The Target Playbook, and a run you start from it, don't use the persona.
- Wind Tunnel runs simulate the contact without a persona.
- It isn't indexed for semantic search, and the niche links it adds are private.

Your agent can still work with it. It can read a private persona when it asks for private data explicitly. The same goes for a run it starts for a relationship goal: the private persona is part of that run's instructions only if your agent asks for private data.

### Getting a shared persona

- **To have a shared persona from the start,** ask your agent to log the post as shared. Do this only if you are happy for its content to show up in the persona. The scope is set the first time: logging the same post again doesn't change it.
- **To replace a private persona,** ask your agent to generate a new one. It is shared once none of the seen posts it uses is private, for example because ten newer shared ones have been logged.
- **If you had a persona set to private by hand,** generation never replaces it. Your agent has to change its scope first.

### Where the evidence goes

Contacts and personas are stored on your machine. To write a persona, Signals sends the evidence, private seen posts included, through RealTimeX to the model or terminal agent you chose. Whether it leaves your machine depends on that model or agent. The text of a shared persona is also sent to the embedding model set up in RealTimeX, to index it for search.

## What's Next

Generate a persona for a contact you know well and compare it with your own view. If it misses something, give Signals more to read: connect another account, or have your agent log posts it has seen.

**See also:** [Contacts and Enrichment](02-contacts-and-enrichment.md) — better profiles make better personas. [AI Agents and Automation](04-ai-agents-and-automation.md) — running the Contact profile pipeline.
