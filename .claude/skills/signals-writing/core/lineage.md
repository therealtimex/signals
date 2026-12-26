# Persistence and lineage

Working files make the agent's large payloads durable and keep measurements tied to the exact text
Signals receives.

## Working directory

Create `workflow-runs/<runId>/writing/` and keep:

```text
spine.json
launch-writing.json
voice-profile.json
x-post.variant.json
x-post.audit.json
x-thread.variant.json
linkedin-post.variant.json
facebook-post.variant.json
```

Files used with `--stdin` contain `{ "tool": "...", "input": { ... } }`. Helper inputs may be
the inner spine/audit/units object. The helper reads only files named on its command line.

## Exact persistence order

1. Read `IDENTITY.md`, `SOUL.md`, `VOICE.md`, and `BRAND.md` whole, then resolve/create the launch
   and call `get_writing_context`; record its current `personality` status.
2. Apply the Personality gate. A bound-lane variant includes only
   `personality: { bindingId }` copied from the current context.
3. Resolve or build/approve the voice profile. Keep the returned `{id, version, hash}`.
4. Generate source/claim/spine IDs with `writing-cli.cjs id`.
5. Write `spine.json`, then send one complete `upsert_launch` writing document containing the full
   existing+new `surfaces`, `sources`, and `runs` arrays. Arrays replace during deep merge.
   Before you store a message core, look at the one that is there: when it is hidden from you, send it
   back as you read it. Nobody sees on a page that a core was replaced. If the answer has
   `texts.replaced`, tell the user which texts are gone.
6. Read the server-derived source hashes and spine hash from the response/context; update working
   files without inventing hashes.
7. For each supported surface, produce distinct units from the spine. In a `bound`/`source_stale`
   lane, measure, audit, precheck, and upsert with only the active `personality: { bindingId }`
   selector. In an `unbound` lane, follow `core/personality.md`: measure, omit target and selector,
   send `audit: null`, persist the `legacy_unbound` label, and stop before approval/materialization.
8. For full-lane work, read the server-stamped Personality snapshot and `personalityState` with the
   persisted variant, audit, approval, capability, and returned `lineageEdges`; render its card.
   Never copy Personality hashes into a working file or later input.
9. Materialize only the selected approved variant. Verify the returned content item through
   `get_content`; use `query_graph` from the variant ID when a graph-edge check is needed.
10. On explicit publish instruction, hand the content item to the REST route; completion is owned by
   the publish job and `signals-publish` callback.
11. Complete the workflow run with every created ID and any blocker/missing surface.

## Texts that are hidden from you

A text of `message` or `audience` that comes as `null` with a mark next to it, such as `core: null` with
`coreRedacted: true`, isn't empty. Somebody wrote it, and it can quote something private.

- **You don't need it for a draft.** Write from the claims you can read, the purpose of the message and
  what the user tells you. Measure, audit, judge, run `precheck` and store the variant as usual. Its note
  `launch_text_hidden` is a reminder and stops nothing.
- **Where a formula takes a slot from `message.core`, `message.cta` or the opinion,** fill it with your own
  wording from the claims, the purpose and the user's words. Don't store that wording in the spine.
- **Ask once.** The sources with `redacted: true` are what the user can approve. The answer of
  `upsert_launch` can name those that a hidden text waits for in `texts.waitingForApproval`, for a private
  launch only with `includeLocalOnly: true`. If the user says no or doesn't answer, go on
  without the text and don't ask again in this run.
- **Leave the stored text alone.** When you send the spine, send `message` and `audience` back as you read
  them, with the marks: Signals then keeps the stored texts. Never guess one.
- **Replace one only when the user asks for it or agrees to it.** Say before that the stored text will be
  gone, that nobody gets it back, and that approved drafts which aren't queued yet need a new audit and
  approval. Then send only `spine.message` with your own text.
- A text that you have just stored yourself can be hidden in the next read, because the launch has a
  private source that nobody has approved. You know what you wrote: go on, and don't store it again.
- A text can stay hidden although nothing private is left in the launch. What it was written from has gone
  or changed since, so an approval alone doesn't open it; a new text does.

## Idempotency

Use `requestHash = wr1:<workflowRunId>:<surface>:<mode>:<n>`. Keep `n = 1` for the first variant of
a run/surface/mode and reuse it on retries and in-place revisions. Increment only when creating a
new derived alternative.

When revising in place, send the stored variant ID and original generation metadata. When creating
an alternative, omit the top-level variant `id` so Signals allocates it, and record
`derivedFromVariantId` or adaptation lineage. Materialization itself is idempotent: unchanged calls
return the same content item; an approved unqueued revision refreshes it in place.

## Complete launch writing shape

The `spine` mode sends all of these together:

```json
{
  "schemaVersion": 1,
  "goal": "awareness",
  "surfaces": [{"platform":"x","surface":"x/post","targetId":"<target>"}],
  "sources": [],
  "spine": {},
  "voiceProfile": null,
  "voicePrecedence": "voice_first",
  "approvalPolicy": "explicit",
  "runs": [{"workflowRunId":"<run>","mode":"draft","startedAt":0,"rtxThreadSlug":"<thread>"}]
}
```

Read existing arrays from context before appending the current run. Never send a partial array and
never assume another workflow component recorded run start.

## Lineage meanings

- `sourceIds`: source snapshots actually used by this variant.
- `derivedFromVariantId`: prior variant retained as an ancestor for alternative/revision lineage.
- `adaptedFromVariantId`: a variant whose message was intentionally repurposed.
- `adaptedFromContentItemId`: a published/materialized content item used as adaptation evidence.
- Launch membership is the persisted `variant.launchId` relation, not a graph edge.
- `sourceIds` retains every used source snapshot in writing metadata; only a `content_item` source
  produces a `sourced_from` graph edge. URL, file, and note sources remain in spine/metadata.
- Server-owned graph edges cover variant ancestors (`derived_from` / `adapted_from`), eligible
  content-item sources, materialized content (`materialized_as`), and published outcomes
  (`published_as`). Do not manufacture these edges through generic edge tools.

For verification, use persisted `variant.launchId`, `lineage.sourceIds`, the `lineageEdges` returned
by `upsert_variant`, and content API results. Call `query_graph` with `nodeType: "variant"`, the
persisted variant ID, the expected real edge types, and `includeLocalOnly: true` when graph evidence
is needed. Never expect a graph edge for a URL, file, or note source. A body match is not lineage.

## Retry discipline

On a validation failure, inspect `details.reason` and `details.path`, fix the working file, rerun
precheck, and resend with the same idempotency key. Do not change IDs or request hashes merely to
escape a contract error. On store busy/conflict, retry the unchanged voice operation after the
server-provided delay or a bounded pause.
