# Signals #629 — Calendar submissions

Baseline: `e45e469d0c4cd17b315b34b1bfbdacebc0ebdcfc` (0.2.27), fetched `origin/main`. Companion host: #3458 stage 2, branch `issue-3458-stage2`, loop `loop-issue-3458-9c568552`.

Scout now submits inert proposals with the supervised launch credential. It persists the entire occurrence intent before transport. An expired worker claim, response loss, pruning, or settings change cannot mint a new request for an unresolved occurrence. Definite host errors preserve status, code and JSON.

The callback no longer acknowledges an external task or schedules concurrent dispatcher teardown. It reports confirmed workflow execution only; the assigned terminal must report completion/failure through `realtimex-task` after launch confirmation. A reservation or uncertain launch remains unresolved.

Verification uses Node 24.22.2/ABI 137 and disposable data directories. The targeted adapter, dispatch, durable-intent, private handshake and deployment tests pass (35 tests). The deployment test invokes the real supported deploy function into a throwaway workspace, compares the installed helper bytes, then runs both helpers against a real HTTP 502 fixture with one accepted and one rejected seed. Both retain partial counts and the rejection JSON. Bundled and test-deployed `lib/enqueue.sh` SHA-256: `90c7477ae97643d1cfba4f0ba29a51eab53a3fba5f00f6cfeae571d83943d14a`. This is fixture deployment evidence, not a claim about the installed user workspace.

The full `npm run check:all` gate passed: 497 unit suites / 4,009 tests, latency, coverage, packaging, migration and production build checks. A subsequent guarded intent-read fix passes all 18 adapter tests, including stored-intent corruption, and typecheck; its commit hook reruns staged React Doctor. Typecheck and zero-warning lint pass. `npm run check:all` is run with `SIGNALS_DATA_DIR` outside `~/.signals`; the final result is recorded in the PR and host Dev evidence. The private SQLite native overlay and `next.config.mjs` linked-Next detection let this Node 24 worktree build without mutating shared dependencies. Ordinary CI installs retain their default Turbopack root.

Live Scout → Human Allow → next same-scope execution → terminal report remains required with the updated host and Signals revisions. The operator-owned canonical dev app is currently stopped, so no live success, deployed package update, production Local App mutation, or merge is claimed here. Technical Review, running-build Product/UX and QA remain required.
