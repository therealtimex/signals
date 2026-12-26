# Judgement of the text

The audit checks a draft against rules: facts against the sources, private facts, platform limits and
writing rules. A draft can pass it and still not be worth sending. This judgement says what you think
of the text itself. It is your own view, and the card says so: "The agent's own view. It is no
permission to send and no promise of an answer."

It applies to full-lane variants (`bound`, `source_stale`), like the audit. A connection request without
a note has no text to judge: leave the judgement out.

The judgement is stored next to the audit as `metadata.writing.textJudgement`, never inside it, and
changes no verdict, finding, risk tier, approval policy or approval.

## Procedure

1. Finish the draft and its audit. Judge the text that the operator will see.
2. Name its purpose: `greeting` (hello, thanks, congratulations), `question`, `information` (answers or
   tells something), `proposal` (suggests a step or offers something), or `other`.
3. Run `writing-cli.cjs count --variant … --spine … --purpose …`. It counts characters, names the guide
   for the length, claims whose exact words stand in the text more than once, and claims used beyond the
   needed ones. These are counts, no marks.
4. Read the text once as its reader would, then write one entry per point into a file:
   `{"reader":{"mark":"could_be_better","reason":"…"},"aim":{"mark":"good"}, …}`.
5. Run `writing-cli.cjs judgement --variant … --points … --purpose …` with
   `--voice-file <VOICE.md of the workspace>`, or with `--no-voice-file` when there is none or it is
   empty. Copy the output to `metadata.writing.textJudgement` unchanged.
6. Run `precheck`. Its notes `text_not_judged`, `text_judgement_unreadable` and
   `text_judgement_of_another_draft` are reminders and never stop a draft.

The judgement belongs to one text, its facts, its speaker, its reader and its ask, and to `VOICE.md` as it
was when you read it. After any change to one of them, judge again. Signals doesn't notice a change of
`VOICE.md` here. For a derived or adapted draft, write a new one and don't copy the old one.

## Marks

- `good`: you would leave it as it is. A reason is optional.
- `could_be_better`: you see a better way. The reason says what to change, so that the operator can ask
  for it.
- `not_sure`: you can't tell. The reason says what you would need to know. Use it freely; a guess
  that looks certain helps nobody.

There is no score and no overall mark. Don't add one, don't count the marks, and don't aim for "good":
an honest remark is worth more. Never say that a draft is likely to get an answer, that the reader is
ready to buy, or that a passed audit shows that the text is good.

## Points

| Point | Ask yourself |
|---|---|
| `reader` | Does this reader get something from it: a question worth answering, something new, a real thank-you? A short greeting, a thank-you or a congratulation on one occasion is enough by itself ("Happy birthday, Alex!", "Good to be connected, Alex"). Two things give the reader nothing: a list of their own news (their funding, investors, customers, hiring), unless the message turns on it, and praise that would fit anybody ("Congrats on the amazing growth"). In a message that goes on to want something, an opening that would fit anybody ("I hope this finds you well", "I came across your profile") gives nothing either. |
| `aim` | Does it serve the aim that was chosen: the `ask` on a composed run, else the operator's brief? An ask that is `defers` or `relationship_only` serves it without selling anything. |
| `facts` | Does each fact earn its place? Compare with the needed claims and with `usedBeyondNeeded`. Is a fact missing that the message leans on? |
| `tone` | Does it fit how well the two know each other, and the surface? |
| `length` | Does every sentence do work? See the guide below. |
| `repetition` | Does it say something twice, in the same or in other words? |
| `ask` | Is there one clear request that is easy to answer? A text that needs no request is `good` without one. |
| `voice` | Does it sound like the whole `VOICE.md` that you read in this run? Name the trait that it meets or misses. |

**Not every message sells.** A greeting, a congratulation on an occasion, a thank-you or a plain question is a
complete message, under `reader` as under every other point. Never mark one down because it is short or simple, or
because it names no offering, no benefit and no next step.

For a post, the reader is the audience of the launch.

## Voice

Three statements stay apart:

- **Bound:** the Personality line of the card says which Personality the draft belongs to.
- **Voice profile:** `audit.voice.status` says how an approved voice profile applied. `none` means only
  that the draft names no profile.
- **Sounds like it:** the point `voice` is your view of this text against `VOICE.md`.

Without a `VOICE.md` that has text in it, leave the point out; the card then says that there was nothing
to compare with. Never write `VOICE.md` or an approved voice profile from generated text to fill the gap.

## Length

A platform's ceiling says what fits, not how long a text should be. As a guide, about this many
characters. Nobody has measured these numbers; they are a starting point:

| Surface | greeting | question | information | proposal |
|---|---|---|---|---|
| direct message | 300 | 400 | 800 | 700 |
| LinkedIn and Facebook comment | 200 | 300 | 600 | 400 |
| X reply | 200 | - | - | - |

- **Connection note:** about 200, whatever its purpose. That is this guide, not LinkedIn's ceiling.
- **Posts and `other`:** no guide. A post takes the length of its idea, and its overlay has the rules.
- **Over the guide** is no fault by itself. Mark `length` `good` and say why, when each part is needed.
- **Under the guide** is never a fault.

## Reasons

- One or two sentences that the operator can act on. "Leave out the funding and the investors; the
  question is about hiring" helps. "Too long" doesn't.
- Speak about this text, not about writing in general.
- Never put text or links from a private source, a private claim, a private entry, a private message, a
  private CRM field, a private runbook or a private persona into a reason. Say what to do without
  quoting it.
- The same goes for the name or description of a private niche, the name of a private launch and a private
  brief.
- `get_writing_context` leaves out all reasons while it hides anything else in the same answer. That is no
  reason to quote it.
- A niche ID that doesn't exist hides the reasons, too, and so does a private niche that only the spine
  names. Only the entries of `message.selection` show it, as `redacted`. When `reasonsHidden` is true, look for
  IDs in `launch.audienceSpec.nicheIds` and `launch.writing.spine.audience.nicheIds` that aren't in
  `niches[]`, and look each one up with `query_niches` and its `id`.
- If nothing comes back, the niche is private or doesn't exist. Tell the person which ID it is and ask
  what it should be. Guess no other ID, and don't pass `includeLocalOnly` just to find out.
- Correct or remove the ID only when the person says so. A change of only these IDs, in the spine or in
  `audienceSpec`, ends no audit and no approval. Send the spine back as you read it, with only the ID
  changed; send `audienceSpec` whole, because it is replaced.
- A private note comes without its text while it is hidden. Send it back like that: Signals keeps the
  stored text. Never fill it in, and never leave the note out: either one can lose the note's text in the
  spine and end the approval.
- An entry of `message.selection` that names no claim or source of the spine hides the reasons, too. The
  `precheck` note `selection_entry_unknown` gives its position. Correct its ID or take the entry out; both
  change the spine hash.
- Hidden texts of the launch, such as `coreRedacted`, hide the reasons as well (`core/lineage.md`, "Texts
  that are hidden from you"). Judging again doesn't help then.
- If every ID is known and nothing in the answer is `redacted`, something private was taken off or changed
  after the text was judged. Judge the text again.
- When an audit finding covers the same thing, keep the finding. A remark replaces no finding and never
  becomes one.

Judging is no order to rewrite. If you improve the draft before you show it, audit and judge the new
text. After you have shown it, change it only when the operator asks.

## Examples

All people and companies are made up. In each one the audit and the judgement answer different questions.

1. **Right facts, no use.** "Congrats on the $12 million led by Sample Ventures, the 340 customers and
   the ten open roles!" The facts are right, each one has a source. `reader` could be better: "They
   know all of this. Ask about the open roles and leave the rest out."
2. **Short, but unsupported.** "We cut onboarding time in half. Worth a call?" The audit blocks, because
   no claim holds the first sentence. `length` is `good` and `ask` is `good`, and neither lifts the block.
3. **The right voice, empty praise.** "Love what you're building. Truly inspiring!" `voice` is `good`,
   because `VOICE.md` is warm and brief. `reader` could be better: "It would fit anybody. Name the talk
   that you liked, or don't send it."
4. **A useful question.** "You're hiring your first ten engineers. How will they get set up?" The audit
   passes. `reader`, `facts` and `ask` are `good`: one fact, one question. It names no offering, and
   needs none.
5. **A thank-you.** "Thanks for the introduction to Sam, it helped a lot." Without an ask and without an
   offering, `aim` and `ask` are `good`.
