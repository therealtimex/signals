---
name: signals-writing
description: >-
  Turn Signals launch evidence, audience context, approved workspace Personality, and writer voice into
  independently persisted, audited X, LinkedIn, and Facebook variants; present approval
  cards; materialize approved variants; hand approved content to signals-publish. Use when
  a Signals writing template run, a launch brief, or the user asks to draft, adapt,
  humanize, audit, or approve platform-native posts.
author: RealtimeX
license: Apache-2.0
version: "1.6.0"
coreVersion: 1
allowed-tools: Read Bash
---

# Signals Writing

Turn one evidence spine into distinct, voice-grounded platform variants while keeping claims,
approval, and the publish boundary inspectable in the thread.

## When to use / when not

Use this skill for Signals writing templates and requests to build a writer voice, extract a
message spine, draft or adapt platform-native posts, humanize, audit, approve, materialize, or
hand approved content to publishing.

Do not use it for Compose's one-body drafts, direct publishing work, audience-persona synthesis,
or unsupported-platform variants. Use `signals-publish` only after this skill has materialized an
approved content item and the user separately asks to publish.

## Start here

In the commands below, `<signals-skill>` is the folder of the `realtimex-signals` skill, next to this skill's own folder.

1. Run `bash <signals-skill>/scripts/run-signals-pp-cli.sh health`.
2. Export the brief's `SIGNALS_BASE_URL` and create `workflow-runs/<runId>/writing/`.
3. Read the brief's **Signals Writing execution contract**. Its config, redactions, targets, and
   capability rows are authoritative.
4. Read `IDENTITY.md`, `SOUL.md`, `VOICE.md`, and `BRAND.md` from the workspace root as whole
   files, including managed and unmanaged prose. They are the canonical live identity and voice.
5. Use files plus `bash <signals-skill>/scripts/run-signals-pp-cli.sh agent-tools invoke --agent --stdin < file` for payloads.

## Personality gate

Read `get_writing_context.personality` immediately before writing and select exactly one lane:

| Status | Lane |
|---|---|
| `bound` | Full lane. Copy the current `personality.binding.id` as `{ bindingId }` into every `upsert_variant`. |
| `source_stale` | Full lane with the persisted warning. Tell the user materialization requires fresh explicit approval of the warned audit. |
| `unbound` | Legacy-unbound sketches only: targetless and unaudited, visibly labelled `legacy_unbound`. Offer Settings → Personality or the projection flow to unlock the full lane. |
| `drifted` / `unavailable` / host capability not `available` | Refuse Personality-required writing, render the persisted stale-state card, and never edit files to repair drift. |

The binding status, proposal status, audit snapshot, target compatibility, and approval blockers
come only from persisted server records. Load `core/personality.md` for the card and recovery rules.

## Modes, progressive loads, and tools

| Mode | Load | Tools |
|---|---|---|
| `voice build` / `voice approve` | `core/voice.md` | `get_writing_context`, `query_content`, `get_content`, `list_voice_profiles`, `get_voice_profile`, `upsert_voice_profile`, `approve_voice_profile` |
| `spine` | `core/claims.md`, `core/lineage.md` | `get_writing_context`, `get_content`, `upsert_launch`, `approve_launch_evidence` |
| `draft` | `core/personality.md`, `core/claims.md`, `core/voice.md`, one platform overlay; `core/audit.md` and `core/judgement.md` only in a full lane | `upsert_variant` |
| `adapt` / `revise` / `humanize` | draft loads plus `core/adapt.md`; audit and judgement only in a full lane | `get_content`, `query_graph`, `upsert_variant` |
| `audit` | `core/personality.md`, `core/audit.md`, `core/judgement.md`, one platform overlay; `bound`/`source_stale` only | `upsert_variant` |
| `approve` / `export` / `publish` | `core/personality.md`, `core/approval.md`, `core/lineage.md`; full lane only | `get_content`, `query_graph`, `materialize_variant`, `revoke_variant_approval`, REST `send-to-agent` |
| `personality` | `core/personality.md` | `get_personality_binding`, `propose_personality_projection`, `approve_personality_projection`, `reject_personality_projection`, `retry_personality_projection`, `rollback_personality_projection`, `unbind_personality_projection`, `set_target_representation` |

Load only `.claude/skills/signals-writing/overlays/x.md`, `linkedin.md`, or `facebook.md` for the
requested supported surface. Use `.claude/skills/signals-writing/reference.md` for exact payloads.

## Run contract

1. **Bootstrap** — read `launchId`, goal, surfaces, sources, instructions, voice selection,
   precedence, mode, and adaptation source from the brief.
2. **Context** — call `get_writing_context` with sources included. Treat redactions and
   capabilities as final; create a launch first only when the brief has none. When `launch` itself
   has `redacted: true`, the run works on a private launch: read it again with
   `includeLocalOnly: true`, pass that on each later `get_writing_context` and `get_content` call
   for this launch, and keep what it shows inside this launch. For a niche of a shared launch with
   `redacted: true`, go on without its name or ask the person; pass `includeLocalOnly` only if they
   want it used. In `nicheIds` use only IDs from `query_niches` or the launch, never a name or a guess.
3. **Personality** — read the four workspace files, apply the gate above, and record only the
   current `bindingId` for bound-lane submissions.
4. **Voice** — with an active binding, `VOICE.md` is live voice and the approved profile is
   evidence/attribution. Resolve ambiguity with the user; build from three admissible self-authored
   samples when none exists; stop on a missing pin.
5. **Spine** — extract verbatim claims only from public or durably approved source views. Then choose
   the few claims this message needs, with a reason for each (`core/claims.md`, "Choosing what the
   message needs"). Persist a complete launch-writing document and read the server-derived spine
   hash back. When the launch already has a message whose texts are hidden from you, leave them as they
   are and draft without them (`core/lineage.md`, "Texts that are hidden from you").
6. **Draft per surface** — start each surface from the same spine, not another surface's body.
   Select a versioned formula and preserve approved voice evidence under the chosen precedence.
   A draft is not better for using more of the spine.
7. **Persist by lane** — for `bound`/`source_stale`, run `measure` and `claims`, create the structured
   audit, run `verdict`, judge the text (`core/judgement.md`), run `precheck`, fix every problem, and call `upsert_variant` with the current
   `bindingId`. For `unbound`, run `measure`, omit `targetId` and `personality`, send `audit: null`,
   set the persisted variant `label` suffix to `legacy_unbound sketch`, call `upsert_variant`,
   then confirm its context `personalityState` is `legacy_unbound`. Do not audit or precheck that
   sketch, and do not continue it to approval, materialization, export, or publish.
8. **Optional Wind Tunnel** — use the `realtimex-signals` simulation playbook. Simulation never
   changes the approval gate.
9. **Approval cards (full lane only)** — after persistence, re-read `get_writing_context`, select
   the returned variant by ID, render the persisted card, then wait for an explicit
   `approve <variantId>`, `revise <instruction>`, or `reject`.
10. **Close** — call `complete_workflow_run` with variant IDs, content item IDs, blockers, and
   missing surfaces. Publishing remains a separate explicit instruction.

## Account objective (composed runs)

A workflow-composed run carries the operator's account objective, stamped by Signals at dispatch
on `get_writing_context.launch.writing.composition.objective`. It is operator intent: copy its
`{ objectiveId, hash }` into every intent's `objective`, render it on the card, and never edit it.
Before drafting for a contact, write and post the `ask` (statement, relation, customer pain); a
relation of `tests` names the 1-based Unknowns item it resolves, and `defers` gives a reason.
The business outcome is never the platform metric (`writingGoal`). Its limitations bind every
draft, and offering text becomes a fact only through a spine `note` claim with locator
`offering:<slug>#proof[i]`. `precheck` with `--launch` mirrors the server's objective and ask checks.

## Contract ownership

| Agent supplies | Signals derives or owns |
|---|---|
| Spine/source/claim IDs | Source hashes and forced sensitivity |
| Verbatim source text and claims | Spine hash |
| Distinct units, formula, overlay/core versions | Audit ID and input hash |
| Findings and claim observations | Hard-count and verdict validation |
| Text judgement: marks and reasons | Character count, length guide, facts that stand twice, whether it belongs to the draft |
| Voice content and real sample provenance | Voice version/hash/lifecycle |
| `personality.bindingId` only | Personality hashes, workspace, identity, target snapshot, audit Personality, and source-stale warning |
| Deterministic request hash and generation context | Variant lifecycle and capability snapshot |
| User evidence copied from the thread | Approval state, risk, materialization, lineage edges |

Never set `sha256`, `hash`, `inputHash`, `audit.id`, or `audit.variantId`. Generate only
`spn_`, `clm_`, `src_`, `vs_`, and `vp_` IDs with `scripts/writing-cli.cjs id`; the server allocates
`aud_` IDs.

## Approval card

Render every value from the persisted response and context:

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

The Facts line comes from `variants[].facts`, the Text and Length lines from `variants[].textJudgement`;
map them with the tables in `core/approval.md`. The audit and the text judgement are two statements:
neither one stands for the other, and only the audit counts for risk and approval.
The Repost of line appears only for `linkedin/quote`. The Personality placeholders above are exact paths on the selected persisted
`get_writing_context.variants[]` entry; do not substitute names inferred from workspace files.
The Objective, Fit, Ask, Next, Objective limits, and Sources lines appear on composed runs; map
them with the table in `core/approval.md`. A launch from before run objectives renders
`Objective  none (this run started before run objectives)` and no Ask line. Render Sources only
when `launch.writing.objectiveSource.status` is `stale` or `unavailable`.

Only approval messages that name the profile/variant and say approve become thread-message
evidence. Copy the user's approval message verbatim into the evidence note.

## Capability honesty

| Surface | Draft/audit | Publish |
|---|---|---|
| `x/post`, `x/thread` | supported | direct |
| `linkedin/post` | supported | beta |
| `linkedin/quote`: a repost with own words | supported | draft_only |
| `facebook/post` | supported | direct |
| `x/reply` | supported | draft_only for publishing, explicit standalone engagement via `x-reply.cjs` |
| `x/direct_message` | supported | draft_only |
| `linkedin/comment`, `linkedin/direct_message` | supported | draft_only |
| `facebook/comment`, `facebook/direct_message` | supported | draft_only |
| all other surfaces | no writing overlay | draft/export boundary from context |

For a standalone X reply follow core/approval.md. Supply the approved materialized contentItemId
to x-reply.cjs. Composed X replies stay assist-only. A `linkedin/quote` draft needs its reposted post (`overlays/linkedin.md`)
and the person's own approval; Signals can't post it yet. All other `draft_only` rows are assist-only surfaces: full spine, voice, audit, approval card, and
materialization, but no publish adapter and no send. Never submit one to a publish job, and never
describe it as publishable. A composed workflow reaches them through the writing-intent contract
(`docs/composable-writing-intent.md`), which pins explicit approval — `auto_low_risk` does not
apply to a proposal.

Surfaces outside the table get no writing variant. On an explicit export-only request, use a
standalone content draft with the same claim rules, no writing audit, no approval card, and no
publish.

## Never do

1. Never call a removed in-process tool (`save_draft`, `report_progress`, `search_web`) or a
   `lib.*` wrapper; agent tools are the only write path.
2. Never write a content item directly for a variant; use `materialize_variant`.
3. Never introduce a fact, number, date, name, quote, or citation absent from the spine.
4. Never use an unapproved voice profile or build one from generated or third-party writing.
5. Never scrub a protected quirk under `voice_first`; record the skipped rule.
6. Never imply publish support when capability is not `direct` or `beta`.
7. Never use manipulation, engagement bait, artificial delays, or detector gaming.
8. Never approve for the user under `explicit`; `auto_low_risk` never covers medium/high risk.
9. Never publish without a separate explicit instruction; hand off through `send-to-agent`.
10. Never compute hashes or counts by hand; use `scripts/writing-cli.cjs` and server responses.
11. Never send partial `metadata.writing` arrays to `upsert_launch`; arrays replace on merge.
    Record approvals of sources and claims by ID with `approve_launch_evidence`.
12. Never create, edit, patch, or delete `IDENTITY.md`, `SOUL.md`, `VOICE.md`, `BRAND.md`, or
    `AGENTS.md`; use `propose_personality_projection` and user approval for Personality changes.
13. Never manufacture Personality snapshots, hashes, workspace, identity, or target fields;
    submit only the active `bindingId`.
14. Never author or copy `core/voice/personality-source-stale`; the server inserts it.
15. Never declare another skill version to bypass the Personality gate or present a
    legacy-unbound sketch as Personality-bound.
16. Never guess a text of the launch that is hidden from you, and never replace it unless the user
    agreed after you said that the stored text will be gone.

## Related

- `.claude/skills/realtimex-signals/SKILL.md` — tool and simulation operations
- `.claude/skills/signals-publish/SKILL.md` — deterministic execution after handoff
- `docs/agent-tools.md` — server-owned field contract
- `specs/signals-writing-system.md` — normative architecture
