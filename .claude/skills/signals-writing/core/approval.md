# Approval, materialization, export, and publish handoff

Approval is a durable user decision tied to the current audit. Materialization copies exactly one
approved platform variant into one content item; publishing is a later explicit instruction.
This module applies only to the `bound` and `source_stale` full lanes. A `legacy_unbound` sketch
has no approval card, materialization, export, or publish path.

## Render the persisted card

Use the `upsert_variant` response plus context, never a model-side risk estimate:

```text
Variant  <label>  ·  <platform/surface>  ·  target @handle (kind)  ·  formula <formulaId>
Body     <full text, unit-numbered for threads; "No note" for a LinkedIn connection request with an empty note>
Repost of  <author>  ·  "<opening>"|no text  ·  <address>  ·  author and first words are as the agent read them: open the post to check it
Limits   <chars per unit> / <limit>  ·  hashtags n  ·  links n  ·  media n
Facts    needed: "<text>" — <reason>[; …]|none, this message needs no fact  ·  also used: "<text>"[; …]|none  ·  seller proof: "<text>"[ (said to be from the offering, not found there)]|none used
Claims   altered: <ids or none>  ·  missing: <ids or none>  ·  invented: <spans or none>
Voice    <profile label v<version>|no voice profile used>  ·  precedence <voice_first|rules_first>  ·  drift <score>  ·  protected quirks kept: yes
Personality  <variants[].personality.bindingId>  ·  <variants[].personalityState>  ·  self <variants[].personality.identity.selfContactId> (org <variants[].personality.identity.representedOrgId|none>)  ·  target represents <variants[].personality.target.represents.kind|none>
Objective  <kind>  ·  <source>  ·  <saved brief <path>|brief written for this run>  ·  offering <name> (@PRODUCTS.md#<slug>)|none  ·  outcome: <outcome>  ·  platform metric: <writingGoal>
Fit      <fit|not stated>  ·  unknowns: <1. … 2. …|none listed>
Ask      <relation badge> — <statement>  ·  customer pain: <none assumed|asked, not assumed — "<text>"|from a source — "<first claim text>"[ and <n> more]|from a private source — "<first claim text>"[ and <n> more]|from <n> cited source(s)>
Next     <next step|not stated>  ·  success: <success|not defined>
Objective limits  <short limitation labels|none>
Sources  changed since this run started: <changed paths> — drafts still use the snapshot[ · <n> approval(s) revoked] | couldn't be checked
Audit    <verdict>  ·  blockers <n>  ·  warnings <n>  (list each finding code + one line)  ·  checked: facts against the sources, private facts, platform limits and writing rules; not checked: whether the text is worth sending
Text     The agent's own view. It is no permission to send and no promise of an answer.  ·  <point>: <good|could be better|not sure>[ — <reason>][; …]|not judged|<why the remarks aren't shown>
Length   <n> characters[  ·  guide for <a greeting|a question|information|a proposal|a connection note>: about <n>][  ·  more than once: "<text>"]
Risk     <tier>  ·  policy <explicit|auto_low_risk>
Publish  <direct|beta|draft_only|export_only>  — draft_only: this platform has no publish adapter; export only
Next     approve <variantId> | revise <instruction> | reject
```

After `upsert_variant`, re-read `get_writing_context` and select `variants[]` by the returned ID.
Map the Personality line exactly from that entry's `personality.bindingId`, `personalityState`,
`personality.identity.selfContactId`, `personality.identity.representedOrgId`, and nullable
`personality.target.represents.kind`; do not substitute names inferred from workspace files. Map
target handle/kind from the context `targets[]` entry, hard limits and the Claims line from persisted `audit`, voice
label/version from the resolved profile (`audit.voice.status: none` means only that no profile was used), risk/policy from `approval`, and publish text from
`capability.publish`.

### Facts line

`F` is the selected variant's `variants[].facts`. Signals computes it from the spine and the draft:

| Card value | Field | Rendering |
|---|---|---|
| needed | `F.needed[].text`, `F.needed[].reason`, `F.needed[].use` | each fact with its reason, or "no reason recorded"; "the reason isn't shown here" when the entry for this claim in `launch.writing.spine.message.selection` is `redacted`; add "(left out)" for `left_out` and "(private, not approved for output)" for `not_approved` |
| also used | `F.alsoUsed[].text` | facts that the draft uses beyond the needed ones; no praise and no warning |
| seller proof | `F.sellerProof[].text`, `F.sellerProof[].inOffering` | used facts whose locator names the offering; add "(said to be from the offering, not found there)" when `inOffering` is false. That is no error: the excerpt can be cut, or the claim reworded |
| no note | `F.noNote` | when true, write only `Facts    no note` for the line |

A `text` of null is "a private fact"; Signals then doesn't compare it with the offering. When `F` is
null or absent, write "not available: the spine changed after this draft, or this Signals version
doesn't report it"; for a private launch, first read it with `includeLocalOnly: true`. Never show how
many facts of the spine a draft uses or leaves out.

### Repost of line (`linkedin/quote` only)

Take it from `variants[].repostOf`: `author`, `opening`, `url`. Say "no text" when `opening` is empty. When
`variants[].repostOfRedacted` is true, its source is usually private: ask the person to approve that source with
`approve_launch_evidence` and read again. If the source is no longer private, read the post again and store
the draft with a new `repostOf`. Don't ask for an approval of the repost before the card shows whose post it is.
Sending it works as in "Publish handoff": Signals takes the reposted post from the approved item. When Signals answers
`repost_may_be_out`, an earlier try may have posted it: ask the person to look at the profile's activity on LinkedIn first.
If the repost isn't there, store the text as a new variant, not as a change of this one, and ask for a new approval.

### Audit, Text and Length lines

The Audit line says what was checked, also when the verdict is `pass`. The Text line is another
statement and never changes the verdict, the risk or what you ask the operator to approve. `T` is the
selected variant's `variants[].textJudgement`; `core/judgement.md` explains the points.

| Card value | Field | Rendering |
|---|---|---|
| state | `T.status` | `judged` → the sentence of the card and the points; `not_judged` → not judged; `other_version` → the agent's judgement was made for another version of this draft, so its remarks aren't shown; `unreadable` → the judgement can't be read; `no_text` → leave out both lines |
| points | `T.points[].point`, `T.points[].mark`, `T.points[].reason` | in the order given: use for the reader, fit with the aim, choice of facts, tone, length, repetition, clear ask, sounds like VOICE.md; "no reason recorded" when a point that isn't good has none |
| voice | `T.voiceFile` | `read` → after the mark: "compared with the file as it was then"; `none` → "sounds like VOICE.md: not judged, because the agent had no VOICE.md with text in it" |
| hidden reasons | `T.reasonsHidden` | when true, show the marks. If you have made this judgement yourself in this run, take the reasons from the points file that you wrote for it; else write "the reasons aren't shown here" once, never that there are none |
| length | `T.counted.characters`, `T.counted.lengthGuide` | name the guide as a guide, never as a limit; without one, only the count |
| more than once | `T.counted.repeated[].text` | facts whose exact words stand in the text more than once |

When `T` is null or absent, write "not available" for the Text line and leave out Length; for a
private launch, first read it with `includeLocalOnly: true`. Never sum the marks up, never call a draft
ready because of them, and never say that they make an answer likely.

### Objective lines (composed runs)

`O` is `launch.writing.composition.objective`; the ask is the selected variant's
`variants[].intent.ask`. Use the run page's words, never your own summary:

| Card value | Persisted field | Rendering |
|---|---|---|
| kind | `O.kind` | `commercial` → Business outcome; `relationship_only` → Relationship only |
| source | `O.source` | `run_config` → set when the run started; `template_config` → from the template's default; `default` → no objective was given |
| brief | `O.brief.source.kind`, `O.brief.source.path` | saved brief `<path>`, or brief written for this run |
| offering | `O.offering.name`, `O.offering.slug` | `<name> (@PRODUCTS.md#<slug>)`, or none |
| outcome / fit / unknowns | `O.parsed.outcome`, `O.parsed.fit`, `O.parsed.unknowns` | unknowns numbered from 1 |
| next / success | `O.parsed.nextStep`, `O.parsed.success` | not stated / not defined when null |
| platform metric | `variants[].intent.goal.writingGoal` | never merged with the outcome |
| relation badge | `variants[].intent.ask.relation`, `variants[].intent.ask.testsUncertainty` | Advances outcome · Tests unknown n · Defers outcome (add "why: `variants[].intent.ask.deferReason`") · Relationship only |
| statement | `variants[].intent.ask.statement` | verbatim |
| customer pain | `variants[].intent.ask.customerPain.status`, `variants[].intent.ask.customerPain.text`, `variants[].intent.ask.customerPain.claimIds` → `launch.writing.spine.claims[].id`, `launch.writing.spine.claims[].text`, `launch.writing.spine.claims[].sensitivity` | none assumed · asked, not assumed — "text" · for `evidenced`, look each claim id up in the spine: from a source — "first claim's text" (from a private source — … when that claim's sensitivity is `private`), plus " and n more" for the other claims; when no cited claim has text (redacted or gone), from n cited source(s). **Never show claim ids**: the operator judges the evidence, not its id |
| objective limits | `O.limitations` | no offering · offering not found · more than one offering · no proof points · file not found · fit not stated · success not defined |
| sources | `launch.writing.objectiveSource.status`, `launch.writing.objectiveSource.changedPaths`, `variants[].revokedReason` | only when stale or unavailable; add "· n approval(s) revoked" only when n ≥ 1 variants on the launch have `variants[].revokedReason` `objective_source_stale` |

A `revoked` approval with reason `objective_source_stale` means a saved brief or mentioned file
changed after the run started. The snapshot is still the run's objective; render a fresh card and
ask for a fresh approval.

## Approval policy

- `explicit`: call `materialize_variant` only after a user message names or unambiguously selects
  the variant and says approve. Send `approval.by: "user"` and thread-message evidence.
- `auto_low_risk`: Signals may mark a low-risk passing/warning variant approved by policy. Omit a
  user approval payload when materializing that persisted policy approval.
- Always require the user for high risk: blocked audit, private inclusion, named-party quote/name,
  or page/organization target. Medium/high never inherit low-risk policy.
- Approval of a voice profile does not approve a variant. Approval of one surface does not approve
  another. Simulation scores and text judgements never approve anything.

Thread evidence is:

```json
{"kind":"thread_message","workspaceSlug":"<RTX workspace>","threadSlug":"<RTX thread>","note":"<user approval message verbatim>"}
```

## Materialize and revise

Call `materialize_variant` with the approved variant ID. Report `contentItemId`, whether it was
created/updated/adopted, the persisted capability, and `nextAction`.

Handle errors by contract:

- `AUDIT_STALE`: rerun audit after reading current spine/units, present a new card, and reapprove.
  For a `personality_*` or `target_identity_mismatch` reason, re-read context, render the persisted
  stale-state card, and follow `core/personality.md`; the server already revoked approval.
- `AUDIT_BLOCKED`: fix claim/hard blockers; do not ask for approval yet.
- `APPROVAL_REQUIRED`: wait for real evidence. After a `source_stale` audit, explain that the exact
  warned audit needs fresh explicit approval.
- `TARGET_REQUIRED`: select an active matching target from writing context.
- `CAPABILITY_UNSUPPORTED`: state export-only/draft-only honestly.
- `CONFLICT`: preserve the publish-lane item and create a derived alternative if revision is wanted.
- `WRITING_ARTIFACT_STALE`: a Personality reason is terminal for the item until re-audit and fresh
  approval complete.

On `reject` or `withdraw`, call `revoke_variant_approval` with reason `user` and the user's note.
If Signals reports a publish-lane conflict, explain that the immutable queued/published artifact
cannot be revoked by editing its source variant.

## Publish handoff

Only after a separate explicit publish instruction, POST the materialized item and target to
`$SIGNALS_BASE_URL/api/content/send-to-agent`. Do not run browser publisher scripts here and do not
send `text` or `threadTexts`; Signals derives ordered units from the persisted item.

```json
{"contentItemId":"<content item>","targets":[{"targetId":"<target>"}]}
```

Report the 202 response's job ID and RealTimeX publish workspace/thread. LinkedIn beta means
materialized plus handed off; the publish thread owns verify-only/dedicated-session behavior.

## Export boundary

For a materialized item whose next action is export, print ordered units in a fenced markdown block
labeled with platform/surface and content item ID. For a LinkedIn connection request with an empty
note, print `LinkedIn connection request: send without a note` in place of the empty block and label
that instruction with the platform/surface and content item ID. For an unsupported surface requested
explicitly as a sketch, create a standalone draft under the capability row, apply the same claim rules, and
state that it has no writing audit, approval card, or publish path.

After any correction or revocation, render a fresh persisted card. Require a fresh approval
message when policy is explicit or the server reports medium/high risk; old evidence never
transfers to changed units, targets, voice, spine, or audit.

## Standalone X replies

For `x/reply`, include one X status URL as a source in the launch spine and select the acting target. Audit the exact reply and materialize it with explicit user approval. Sending requires a separate user decision on this source, profile and text. Follow the X reply contract in signals-publish/reference.md with the materialized content item ID. Replies use the engagement adapter. Never dispatch a nurture proposal or another assist-only artifact.
