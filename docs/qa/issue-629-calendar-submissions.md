# Signals #629 — Calendar submissions

## Current technical rework (2026-12-04)

Review found a confirmed A → unconfirmed B → A transition could freeze A as its
own predecessor. Signals now keeps configuration-fingerprint → host-template
history scoped to the actual authenticated deployment/installation. Accepted
legacy receipts can recover that cache; unresolved requests never create a
confirmed entry. A delayed old receipt may add its configuration's history but
cannot advance the current revision's pointer. New rollback occurrences omit a
known self hint. A return to A after confirmed B can still declare B.

Original occurrence keys, serialized bodies, due times and predecessor hints
remain immutable. Recovery of an already-frozen self-reference is deliberately
narrow: confirmed history must prove self-reference; the same producer must
return 400 CALENDAR_PREDECESSOR_INVALID followed by an authenticated same-key 404
CALENDAR_SUBMISSION_NOT_FOUND; and the original worker must still own a live
claim. The old journal row remains stored with rejection metadata. A later retry
can reserve a new corrected intent. Other predecessors, uncertain status,
another installation and expired/replaced claims never authorize this recovery.
A 404 alone does not resolve an ambiguous response.

Generated migration 0044 is additive: one scoped history table and three nullable
journal metadata columns. Host self/foreign/unknown validation is unchanged.
The companion host also now requires a unique exact matching grant at automatic
ingress; duplicate exact matches stay pending rather than selecting by row order.

Both original independent Review probes pass. Focused Signals adapter/journal
coverage passes 35 tests and the host SQLite suite passes 44. The permitted full
gate passes 499 unit files / 4,059 tests and coverage 91.15%. Its unrelated embeddings
latency stage initially measured 272 ms against the unchanged 250 ms bound and passed
one isolated retry. All previously unrun package/isolation/migration and
production-build stages then passed in their original order. This is staged
gate recovery, not a single uninterrupted check:all success. Exact committed
heads, current CI and bounded live proof are recorded in the next Dev handoff.
The first sandboxed full run's denied loopback listeners are retained
as an environment failure, not attributed to the application.

Technical Review must return this UX-originated rework through running-build
Product/UX before QA. Real-hour/sleep and automatic periodic execution/reporting
acceptance remain with QA. The historical entries below describe earlier heads
and are not acceptance of this pair.

Baseline: `e45e469d0c4cd17b315b34b1bfbdacebc0ebdcfc` (0.2.27), fetched `origin/main`. Companion host: #3458 stage 2, branch `issue-3458-stage2`, loop `loop-issue-3458-9c568552`.

Scout now submits inert proposals with the supervised launch credential. It persists the entire occurrence intent before transport. An expired worker claim, response loss, pruning, or settings change cannot mint a new request for an unresolved occurrence. Definite host errors preserve status, code and JSON.

The callback no longer acknowledges an external task or schedules concurrent dispatcher teardown. It reports confirmed workflow execution only; the assigned terminal must report completion/failure through `realtimex-task` after launch confirmation. A reservation or uncertain launch remains unresolved.

Verification uses Node 24.22.2/ABI 137 and disposable data directories. The targeted adapter, dispatch, durable-intent, private handshake and deployment tests pass (35 tests). The deployment test invokes the real supported deploy function into a throwaway workspace, compares the installed helper bytes, then runs both helpers against a real HTTP 502 fixture with one accepted and one rejected seed. Both retain partial counts and the rejection JSON. Bundled and test-deployed `lib/enqueue.sh` SHA-256: `90c7477ae97643d1cfba4f0ba29a51eab53a3fba5f00f6cfeae571d83943d14a`. This is fixture deployment evidence, not a claim about the installed user workspace.

The full `npm run check:all` gate passed: 497 unit suites / 4,009 tests, latency, coverage, packaging, migration and production build checks. A subsequent guarded intent-read fix passes all 18 adapter tests, including stored-intent corruption, and typecheck; its commit hook reruns staged React Doctor. Typecheck and zero-warning lint pass. `npm run check:all` is run with `SIGNALS_DATA_DIR` outside `~/.signals`; the final result is recorded in the PR and host Dev evidence. The private SQLite native overlay and `next.config.mjs` linked-Next detection let this Node 24 worktree build without mutating shared dependencies. Ordinary CI installs retain their default Turbopack root.

Live Scout → Human Allow → next same-scope execution → terminal report remains required with the updated host and Signals revisions. The operator-owned canonical dev app is currently stopped, so no live success, deployed package update, production Local App mutation, or merge is claimed here. Technical Review, running-build Product/UX and QA remain required.

## Owned host follow-up (2026-12-03)

After the Human restarted canonical Dev, the host loop imported sign-in into its isolated RTXTest runtime. The Signals Dev launcher now accepts `--host-worktree` plus `--rtxtest-cli`, uses RTXTest's ordinary exact-worktree ownership proof, reads the matching live runtime handshake, and derives its private database and `/cli` URL. It refuses canonical/packaged ports, unowned endpoints, branch mismatch, database escape, cross-host receipts and runtime-generation changes. Isolated runs do not overwrite canonical launcher configuration. Global prune remains unavailable for isolated hosts. Permission dialogs and the existing scoped CLI wrapper remain unchanged.

The first command-path attempt used `parseFlagArgs.has` for valued options and created a stopped fixture on canonical Dev. It was removed before starting, including its empty data; the standard cleanup verified the packaged host unchanged. The corrected parser now has an end-to-end tripwire test proving an unowned host is rejected before CLI access, and a fixture CLI captures the exact isolated `/cli` URL. The focused ownership tests cover stale/unowned/wrong-branch/canonical/remote targets, profile escape, generation changes and receipt mismatch. Existing launcher isolation and teardown tests pass.

The corrected Local App `fa02ba4a-a7a5-465c-b0f8-c219c8ff2e3c` ran at port 3482 against host server 57607 with empty data, Node 24.22.2/ABI 137, denied external effects, disabled scheduler and no requested permissions. Its live Calendar card reported unsupported, exposing missing desktop-main wiring in the companion host (the headless entrypoint already wired the manager). The fixture was stopped with `down`: port released, packaged host unchanged, no warnings. Restart and full Scout execution proof must use the corrected host and newly checked companion head. No live enqueue, Allow, workflow execution or terminal completion is claimed by this startup proof.

The follow-up `npm run check:all` passes on Node 24.22.2 with disposable `SIGNALS_DATA_DIR`: 497 unit files / 4,010 tests, latency tripwire, packaging/deployment/launcher checks, migrations and production build. The final dynamic-port cleanup adjustment additionally passes the ownership/CLI-routing regression and zero-warning lint. A host restart can allocate new ports: `up` refuses the old app endpoint, while `remove` can clean its stopped fixture only after proving the same private profile; recreate it on the newly verified endpoint.

## Technical Review transport correction (2026-12-03)

Connection and proposal submission now use one strict HTTP(S) loopback-origin parser. It accepts only explicit `127.0.0.1`, `localhost` or `[::1]` origins with an optional valid port and trailing slash, pins `localhost` to `127.0.0.1`, and rejects credentials, paths, query/fragment, remote names, whitespace, numeric/encoded aliases and malformed ports before any transmission. Both requests set `redirect: "error"`. Invalid origins create no submission intent. A failed redirect response retains the original unresolved intent rather than confirming a task or minting a replacement occurrence.

Focused validation: 5 files / 56 tests pass on Node 24.22.2, including a real disposable HTTP 307 listener that receives exactly the two original requests and no redirected request. The full isolated `npm run check:all` gate also passes: 498 unit files / 4,039 tests, latency, coverage, packaging/launcher/isolation checks, migrations and production build. Typecheck and zero-warning lint pass. The build emits existing broad-filesystem tracing warnings in `deploy-snowball-seed-scout.ts`; those call sites were not changed by this correction. Exact-head CI is recorded in the host loop's subsequent Review handoff. The two Review spy probes reproduced the prior defects before this patch.

The later bounded host test did launch a future same-scope policy task and receive its assigned terminal report after an explicit Retry-now wake. Automatic periodic dispatch and uninterrupted lease renewal remain unproven and must be assessed by QA. The Human clicked the Desktop Runtime Sessions permission grant; the Calendar Allow was automated. Fixture port 3482 and the owned isolated host are stopped. No production package update or merge is claimed.
