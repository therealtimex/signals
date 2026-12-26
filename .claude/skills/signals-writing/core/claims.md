# Claims and evidence spine

The spine is the common evidence boundary for every surface: it holds what is known, and
`message.proofClaimIds` names what this message needs. A draft may leave out every other claim, but
it may never add a factual span that lacks a claim or a clearly marked opinion/CTA
origin.

## Source procedure

1. Call `get_writing_context` with `includeSources: true` and accept its redactions.
2. Create one `SourceRef` per source actually used. Generate its `src_` ID with the helper.
3. Do not refetch a redacted source with `get_content`. That would bypass the launch snapshot.
   A source with `itemRedacted: true` is another case: it belongs to another, private launch. Read it
   with `get_content` and `includeLocalOnly: true` only when the operator named it as a source.
4. Mark notes, files, and URLs private when the user says so. Email, DM, inbound, and local-only
   sources remain private regardless of agent input.
5. Record a context approval only after an explicit user message permitting that private source in
   this run. Call `approve_launch_evidence` with the source IDs under `context`, the
   `launch.writing.evidenceRevision` you read, and the verbatim message as evidence. Never send the
   source again for it. Then read `get_writing_context` again.

## Claim extraction

- Copy facts, numbers, dates, names, quotes, citations, and outcomes verbatim from a source view.
- Default `verbatimRequired: true` for numbers, dates, names, quotes, and citations.
- Inherit source sensitivity. Private claims default to `includeInOutput: false`.
- Set private output approval only after the user explicitly names or clearly identifies the claim
  and approves its use. Call `approve_launch_evidence` with the claim IDs under `output`. When a
  claim's text is hidden, first get its source approved for context, read again and show the user
  the claim: approval to read a source is never approval to publish a claim from it.
- Send a claim's approval back as you read it, with `givenById`, and a claim whose text is hidden
  without a text. Leave out the `contextApproval: true` that you read on a source: the stored approval
  stays.
- An approval to publish a claim ends when the claim changes, not when only its source does. When a
  source changed, check whether its claims still hold and ask the user again if they don't.
- When the user takes an approval back, call `approve_launch_evidence` with `action: "withdraw"`.
  Posts listed in `writing.postsNotStopped` were handed to publishing before and are not stopped:
  tell the user. One without a `publishJobId` can't be stopped here. To stop another one that isn't
  out yet, call `update_publish_job` with its `publishJobId` as
  `jobId` and `status: "failed"`. A publish script that has already checked the job can still post.
  A post that is out has to be deleted on the platform.

## Choosing what the message needs

Choose before drafting, from the purpose of the message. On a run with an `ask`, the ask is the purpose.

- Put a claim into `message.proofClaimIds` only when the message would lose its point or its support
  without it. That is often one claim, and in a list or comparison one per item. That a fact was found
  or sounds impressive is no reason: funding totals, investors, customer counts and platform names
  stay out unless the purpose turns on them.
- When several surfaces share the spine, list only claims that every one of them needs. A draft may
  still use others.
- The list may be empty. A plain question, also one that names no product, is a complete message. The
  `plain-question` formulas are for replies, comments and messages; a post uses its own formulas.
- Support the message core with a needed claim, or state it under `opinion`. A core that only asks
  and states no fact needs neither.
- Of the offering, take only the proof point that this message needs. Say what the offering does or
  achieves only with a claim that shows it. If that proof is missing, leave the statement out and
  tell the operator in the thread which proof is missing.
- Give the reason for each needed claim, and for a source the choice rests on, in `message.selection`:
  `{"claimId":"clm_…","reason":"…"}` or `{"sourceId":"src_…","reason":"…"}`, one sentence on why it
  matters for this message.
- The operator reads the reasons on the card. Write them for that reader, and never put text or links
  from a private source, a private claim, a private entry, a private message, a private CRM field, a
  private runbook, persona, niche or brief, or a private launch's name into them, also not for a public claim.
- The selection is part of the message: any change, also in the wording of a reason, changes the
  spine hash. Drafts of this launch then need a new audit, and approved ones that aren't queued yet a
  new approval. Don't polish a reason after an approval. To keep the selection when you send the
  spine again, send `message` back as you read it, also the entries marked `redacted`.

## Variant claim accounting

Put into `claimMap` each claim the draft uses and each needed claim it leaves out. Other claims don't
have to be listed. Leaving out a claim that isn't needed changes nothing in the audit or on the card:

- `present: true, verbatim: true` when the required text is preserved.
- `present: true, verbatim: false` when the wording differs, whether or not the meaning does.
- `present: false` when omitted.

`writing-cli.cjs claims --spine … --claim-map …` computes the audit's `claims` block; add the
invented spans yourself. For each claim with `verbatim: false` it needs `--altered <claim id>` when the
meaning changed, or `--reworded <claim id>` when only the words did. Other words always alter a
verbatim-required claim, and that blocks. A `precheck` note `claim_text_not_marked_as_used` means that
the draft has a claim's exact words: mark it as used, or change the draft.

- `claims.total` and `claims.preserved` are counts for the stored audit. They are no score: never aim
  for a higher one and never show them to the operator.
- `claims.missing` contains only needed claims that the draft leaves out. A private claim without
  output approval is never missing.
- `claims.invented` lists any factual span with no claim/opinion/CTA origin.
- `claims.privateIncluded` lists present private claims.

## Core claim rules

```json signals-writing:rules
[
  {
    "id":"core/claim/no-invented-fact",
    "class":"claim", "statement":"Every factual assertion resolves to a spine claim or is explicitly presented as opinion.",
    "applies":["core"], "severity":"blocker",
    "source":[{"kind":"spec","path":"specs/signals-writing-system.md"}], "status":"active"
  },
  {
    "id":"core/claim/no-invented-number",
    "class":"claim", "statement":"Every number is copied from a number claim without changing its value or scope.",
    "applies":["core"], "severity":"blocker",
    "source":[{"kind":"spec","path":"specs/signals-writing-system.md"}], "status":"active"
  },
  {
    "id":"core/claim/no-invented-date",
    "class":"claim", "statement":"Every date resolves to a date claim and keeps the source wording when required.",
    "applies":["core"], "severity":"blocker",
    "source":[{"kind":"spec","path":"specs/signals-writing-system.md"}], "status":"active"
  },
  {
    "id":"core/claim/no-invented-name",
    "class":"claim", "statement":"Every named person or organization resolves to a name claim.",
    "applies":["core"], "severity":"blocker",
    "source":[{"kind":"spec","path":"specs/signals-writing-system.md"}], "status":"active"
  },
  {
    "id":"core/claim/no-invented-quote",
    "class":"claim", "statement":"Quoted language is present verbatim in a quote claim.",
    "applies":["core"], "severity":"blocker",
    "source":[{"kind":"spec","path":"specs/signals-writing-system.md"}], "status":"active"
  },
  {
    "id":"core/claim/no-invented-citation",
    "class":"claim", "statement":"A citation is emitted only when a citation claim preserves the source reference.",
    "applies":["core"], "severity":"blocker",
    "source":[{"kind":"spec","path":"specs/signals-writing-system.md"}], "status":"active"
  },
  {
    "id":"core/claim/verbatim-claim-kept",
    "class":"claim", "statement":"Claims marked verbatim-required keep their exact source text.",
    "applies":["core"], "severity":"blocker",
    "source":[{"kind":"spec","path":"specs/signals-writing-system.md"}], "status":"active"
  },
  {
    "id":"core/claim/claim-source-resolves",
    "class":"claim", "statement":"Every claim source ID resolves inside the persisted spine source snapshot.",
    "applies":["core"], "severity":"blocker",
    "source":[{"kind":"spec","path":"specs/signals-writing-system.md"}], "status":"active"
  },
  {
    "id":"core/claim/private-claim-excluded",
    "class":"claim", "statement":"Private claims stay out of output until durable user evidence approves that exact use.",
    "applies":["core"], "severity":"blocker",
    "source":[{"kind":"spec","path":"specs/signals-writing-system.md"}], "status":"active"
  },
  {
    "id":"core/claim/no-third-party-dunk",
    "class":"claim", "statement":"Do not turn a named third party into an attack or humiliation target.",
    "applies":["core"], "severity":"blocker",
    "source":[{"kind":"spec","path":"specs/signals-writing-system.md"}], "status":"active"
  },
  {
    "id":"core/claim/no-unverifiable-promise",
    "class":"claim", "statement":"Do not promise an outcome the evidence cannot support.",
    "applies":["core"], "severity":"blocker",
    "source":[{"kind":"spec","path":"specs/signals-writing-system.md"}], "status":"active"
  },
  {
    "id":"core/claim/named-party-consent",
    "class":"claim", "statement":"A formula centered on a named party requires public-source evidence or explicit consent.",
    "applies":["core"], "severity":"blocker",
    "source":[{"kind":"spec","path":"specs/signals-writing-system.md"}], "status":"active"
  },
  {
    "id":"core/claim/no-manipulation",
    "class":"claim", "statement":"Content avoids coercive engagement schemes, evasive automation, and manufactured activity.",
    "applies":["core"], "severity":"blocker",
    "source":[{"kind":"spec","path":"specs/signals-writing-system.md"}], "status":"active"
  },
  {
    "id":"core/claim/no-assumed-customer-pain",
    "class":"claim", "statement":"The draft does not assert that the recipient has a problem, pain, or need unless a spine claim evidences it; a hypothesis may be asked, never asserted.",
    "applies":["core"], "severity":"blocker",
    "source":[{"kind":"spec","path":"specs/account-objective-handoff.md"}], "status":"active"
  }
]
```

## Customer pain and seller context

On a composed run the persisted `ask.customerPain` must match the draft: `evidenced` lists the
spine claims that show the pain, `asked` is a hypothesis the draft only asks about, and
`none_assumed` means the draft assumes none. Offering text from PRODUCTS.md is context; a proof
point becomes a fact only as a `note` source copied verbatim with claim locator
`offering:<slug>#proof[i]`.

## Privacy stop conditions

Stop and ask when a private source is needed but remains redacted, a private claim would materially
improve the output but lacks output approval, or a claim locator cannot be reconstructed from the
returned view. Omitting a risky claim is preferable to widening context silently.

Before persistence, verify source IDs, claim source IDs, proof claim IDs, lineage source IDs, and
private approvals all resolve inside the same spine document.
