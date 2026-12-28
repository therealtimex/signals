# Signals Writing payload reference

Send agent-tool calls with `bash <signals-skill>/scripts/run-signals-pp-cli.sh agent-tools invoke
--agent --stdin < file`, where `<signals-skill>` is the folder of the `realtimex-signals` skill, next
to this skill's own folder. It runs the CLI bundled with Signals, else the npm package health names. These tagged examples are validation fixtures; replace IDs and text with the
current run's server/context values.

## Call sequence by mode

Every mode reads `IDENTITY.md`, `SOUL.md`, `VOICE.md`, and `BRAND.md` first, then reads
`get_writing_context.personality`. `bound`/`source_stale` work copies only the current `bindingId`;
audit input never includes Personality. `unbound` uses the separate terminal sketch sequence below.

- **voice build:** `get_writing_context` → `query_content`/`get_content` only for admissible
  self-authored samples → `upsert_voice_profile` → present profile → wait →
  `approve_voice_profile` with the user's thread evidence.
- **spine:** `get_writing_context` → `get_content` only for explicit unredacted sources → write a
  complete launch-writing file with the needed claims and their reasons → `upsert_launch` → read the
  server-derived spine hash.
- **full-lane draft (`bound`/`source_stale`):** run `writing-cli.cjs id` as needed → draft from the
  spine under one overlay → `measure` → `claims` → create audit → `verdict` →
  `count` → judge the text → `judgement` → `precheck` → `upsert_variant`.
- **legacy-unbound draft:** draft from the spine under one overlay → `measure` → omit `targetId` and
  `personality` → send `audit: null` → set top-level `label` suffix to
  `legacy_unbound sketch` → `upsert_variant` → re-read context and confirm
  `variants[].personalityState` is `legacy_unbound` → stop. Do not run verdict/precheck, approval,
  materialization, export, or publish.
- **composed run (workflow writing intent):** read
  `get_writing_context.launch.writing.composition.objective` → write and post the `ask` before
  drafting → draft and audit as in the full lane → attach the intent with the stamped
  `objective` reference and the `ask` → `precheck --launch <launch writing file>` (it reads
  `composition.objective`) → `upsert_variant`. A revision keeps the same `objective` reference.
- **adapt/revise/humanize:** read the current variant plus spine → preserve or add lineage. In a
  full lane, repeat measure/audit/judgement/precheck; for a legacy-unbound sketch, preserve the exact
  targetless/unaudited shape above. Update the same variant unless a derived alternative is explicit.
- **audit (full lane only):** read current units, spine, voice, and pinned rule versions → recompute
  the complete audit → `verdict` → judge the text → `precheck` → `upsert_variant` with unchanged units.
- **approve/export (full lane only):** render the persisted approval card → wait →
  `materialize_variant`; use `revoke_variant_approval` when approval is withdrawn. Export only from
  the returned content item.
- **personality:** `get_personality_binding` → `propose_personality_projection` → render the
  persisted proposal and wait → `approve_personality_projection` or
  `reject_personality_projection` with the user's thread evidence. Retry, rollback, and unbind use
  their dedicated proposal tools and the same approval boundary.
- **publish:** only after a separate explicit instruction, POST the materialized item and target to
  `/api/content/send-to-agent`; the publish workspace owns the job and browser lifecycle.

Each agent-tool payload file uses `{"tool":"<name>","input":{...}}` and is sent with
`bash <signals-skill>/scripts/run-signals-pp-cli.sh agent-tools invoke --agent --stdin < file`. A retry preserves IDs and the
request hash while correcting only the server-reported reason.

## Launch writing patch

```json signals-writing:example:launch-writing-patch
{"schemaVersion":1,"goal":"awareness","surfaces":[{"platform":"x","surface":"x/post","targetId":"target_x_demo"}],"sources":[{"id":"src_demo001","kind":"note","text":"Aster reduced review time from 10 minutes to 6 minutes.","enteredAt":1750000000,"sensitivity":{"level":"public","reason":"public_default"}}],"spine":{"schemaVersion":1,"id":"spn_demo001","launchId":"launch_demo","goal":"awareness","audience":{"nicheIds":[]},"sources":[{"id":"src_demo001","kind":"note","text":"Aster reduced review time from 10 minutes to 6 minutes.","enteredAt":1750000000,"sensitivity":{"level":"public","reason":"public_default"}}],"claims":[{"id":"clm_demo001","kind":"number","text":"10 minutes to 6 minutes","sourceId":"src_demo001","verbatimRequired":true,"sensitivity":"public","includeInOutput":true}],"message":{"core":"Aster reduced review time.","supporting":[],"proofClaimIds":["clm_demo001"],"selection":[{"claimId":"clm_demo001","reason":"The post is about this change, so the numbers are its point."}]},"extractedBy":{"workflowRunId":"run_demo","at":1750000000}},"voiceProfile":null,"voicePrecedence":"voice_first","approvalPolicy":"explicit","runs":[{"workflowRunId":"run_demo","mode":"draft","startedAt":1750000000,"rtxThreadSlug":"thread_demo"}]}
```

## Evidence spine (read-back shape includes server hash)

```json signals-writing:example:spine
{"schemaVersion":1,"id":"spn_demo001","launchId":"launch_demo","goal":"awareness","audience":{"nicheIds":[]},"sources":[{"id":"src_demo001","kind":"note","text":"Aster reduced review time from 10 minutes to 6 minutes.","enteredAt":1750000000,"sensitivity":{"level":"public","reason":"public_default"}}],"claims":[{"id":"clm_demo001","kind":"number","text":"10 minutes to 6 minutes","sourceId":"src_demo001","verbatimRequired":true,"sensitivity":"public","includeInOutput":true}],"message":{"core":"Aster reduced review time.","supporting":[],"proofClaimIds":["clm_demo001"],"selection":[{"claimId":"clm_demo001","reason":"The post is about this change, so the numbers are its point."}],"cta":{"intent":"none"}},"extractedBy":{"workflowRunId":"run_demo","at":1750000000},"hash":"spine_hash_demo"}
```

## Variant writing input

```json signals-writing:example:variant-input
{"schemaVersion":1,"platform":"x","surface":"x/post","targetId":"target_x_demo","goal":"awareness","formulaId":"x/post/data-point@1","overlay":{"id":"overlay:x","version":1},"core":{"version":1},"voiceProfile":null,"voicePrecedence":"voice_first","spine":{"id":"spn_demo001","hash":"spine_hash_demo"},"units":{"texts":["Aster reduced review time from 10 minutes to 6 minutes."],"count":1,"chars":[55]},"claimMap":[{"claimId":"clm_demo001","present":true,"unit":0,"verbatim":true}],"lineage":{"sourceIds":["src_demo001"]},"media":{"assetIds":[]},"personality":{"bindingId":"pb_demo001"},"audit":{"schemaVersion":1,"auditedAt":1750000001,"auditor":{"kind":"agent","skillVersion":"1.6.0","workflowRunId":"run_demo"},"overlay":{"id":"overlay:x","version":1},"core":{"version":1},"verdict":"pass","findings":[],"claims":{"total":1,"preserved":1,"altered":[],"missing":[],"invented":[],"privateIncluded":[]},"hard":{"units":1,"chars":[55],"limit":280,"hashtags":0,"links":0,"mediaCount":0},"voice":{"status":"none","skipped":[]},"heuristics":{"applied":[],"conflicts":[],"skippedForVoice":[]}}}
```

## Writing intent with account objective and ask

Attach as `metadata.writing.intent` on a composed run. Copy `objective` exactly from
`composition.objective`; `testsUncertainty` is the 1-based number of the Unknowns item.

```json signals-writing:example:intent-objective-ask
{"schemaVersion":1,"intentId":"wint_demo001","mandate":"assist_only","actions":["draft","audit","propose"],"consumer":"contact_relationship_nurture","lineage":{"workflowRunId":"run_demo","templateId":"tpl_demo"},"recipient":{"kind":"contact","contactId":"contact_demo","platform":"linkedin"},"goal":{"kind":"relationship_goal","id":"warm_conversation","writingGoal":"replies"},"target":{"platform":"linkedin","targetId":"target_linkedin_demo"},"surface":"linkedin/direct_message","replyContext":null,"sourceRefs":[{"kind":"contact_record","contactId":"contact_demo"}],"approvalPolicy":"explicit","objective":{"objectiveId":"aobj_demo001","hash":"objective_hash_demo"},"ask":{"statement":"Ask which workflow they use to get new engineers productive.","relation":"tests","testsUncertainty":1,"customerPain":{"status":"none_assumed"},"evidenceSourceIds":["src_demo001"]}}
```

## Generation metadata

```json signals-writing:example:generation
{"schemaVersion":1,"kind":"signals-writing","mode":"draft","model":null,"skill":{"name":"signals-writing","version":"1.6.0"},"agent":{"workflowRunId":"run_demo","rtxThreadSlug":"thread_demo","briefPath":"workflow-runs/run_demo/brief.md"},"requestHash":"wr1:run_demo:x/post:draft:1","generatedAt":1750000001}
```

## Audit input

```json signals-writing:example:audit-input
{"schemaVersion":1,"auditedAt":1750000001,"auditor":{"kind":"agent","skillVersion":"1.6.0","workflowRunId":"run_demo"},"overlay":{"id":"overlay:x","version":1},"core":{"version":1},"verdict":"pass","findings":[],"claims":{"total":1,"preserved":1,"altered":[],"missing":[],"invented":[],"privateIncluded":[]},"hard":{"units":1,"chars":[55],"limit":280,"hashtags":0,"links":0,"mediaCount":0},"voice":{"status":"none","skipped":[]},"heuristics":{"applied":[],"conflicts":[],"skippedForVoice":[]}}
```

## Voice profile input

```json signals-writing:example:voice-profile-input
{"schemaVersion":1,"id":"vp_demo001","label":"default","platforms":[],"samples":[{"id":"vs_demo001","text":"Short sample one.","source":{"kind":"pasted","pastedAt":1750000000},"authorship":"self","approved":true},{"id":"vs_demo002","text":"Short sample two.","source":{"kind":"pasted","pastedAt":1750000000},"authorship":"self","approved":true},{"id":"vs_demo003","text":"Short sample three.","source":{"kind":"pasted","pastedAt":1750000000},"authorship":"self","approved":true}],"fingerprint":{"sentenceLength":{"medianWords":3,"range":[3,3]},"openers":["Short"],"closers":[],"punctuation":["periods"],"vocabulary":{"keep":[],"avoid":[]},"formats":["one-line"],"emoji":"none","hashtags":"none","protectedQuirks":[],"taboo":[]},"signatureLines":[{"text":"Short sample one.","sampleId":"vs_demo001"}],"derivedBy":{"method":"agent","workflowRunId":"run_demo","rtxThreadSlug":"thread_demo","at":1750000000}}
```

## Materialize approved variant

```json signals-writing:example:materialize-input
{"variantId":"variant_demo","approval":{"by":"user","evidence":{"kind":"thread_message","workspaceSlug":"signals","threadSlug":"thread_demo","note":"approve variant_demo"},"note":"approve variant_demo"}}
```

## Approve voice profile

```json signals-writing:example:approve-voice-input
{"id":"vp_demo001","version":1,"evidence":{"kind":"thread_message","workspaceSlug":"signals","threadSlug":"thread_demo","note":"approve vp_demo001 version 1"}}
```

## Approve Personality projection

```json signals-writing:example:approve-personality-input
{"proposalId":"prp_demo001","evidence":{"kind":"thread_message","workspaceSlug":"signals","threadSlug":"thread_demo","note":"approve prp_demo001"}}
```

## Send materialized item to publish agent

```json signals-writing:example:send-to-agent-body
{"contentItemId":"content_demo","targets":[{"targetId":"target_x_demo"}]}
```

## Error-driven retry

Keep IDs and request hashes stable. Correct `details.reason` and `details.path`, rerun measurement,
verdict, and precheck, then resend the same operation. The skill CLI reports `unit_blank` for a unit with no text (empty
or whitespace only); only a LinkedIn connection note under a `connect` goal may be one exact empty
unit. Database-dependent failures such as missing
targets, voice versions, lineage nodes, or media remain server authority.
