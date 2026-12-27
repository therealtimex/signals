# Signals QA

## Quality gate (required before merge)

Run the full gate locally. It migrates the database it finds, so give it a throwaway data folder
first; without one it migrates your own data in `~/.signals`:

```bash
export SIGNALS_DATA_DIR=$(mktemp -d)
npm run check:all
```

`check:all` runs two commands one after the other:

1. **`npm run check`**, everything but the build:
   - `typecheck` (`tsc --noEmit`) and `lint` (`eslint . --max-warnings 0`);
   - checks of the migrations and of the agent tools' OpenAPI file;
   - the tests of the automation scripts, the writing skill and its examples;
   - `test:coverage`: the unit tests with the coverage thresholds of `vitest.config.ts`; then, without
     coverage, the tests that try very many combinations (the Vitest project `combinations`, whose
     files `src/test/combination-files.ts` lists); then the latency tests;
   - the tests of the publishing skill, of the packaging, release and QA scripts, and of the isolation
     of the tests themselves;
   - `db:migrate` (`scripts/db-migrate.ts`: the app's own `runMigrations`, with foreign keys off and
     each migration checked for new dangling references).
2. **`npm run check:build`**: `db:migrate` again, then the production build (`next build`).

`npm run check` alone has no build, and `npm run gate` is only another name for it, so a change can
pass it and still break the build.

On a pull request, the **Quality gate** job in `.github/workflows/pr-ci.yml` runs
`verify:node-runtime`, `verify:marketplace-versions`, `check:all`, `verify:fresh-import` and
`test:integration`. The last one uses the build that `check:all` made. See
[smoke-tests.md](./smoke-tests.md).

### Why a push to `main` runs no gate of its own

`pr-ci.yml` runs on pull requests only. A push to `main` starts `.github/workflows/release.yml`, and
its first job checks whether the version in `package.json` is already released. After an ordinary merge
it is, so the workflow ends there. We keep it that way, because the gate has already seen the same
files:

- The branch rule of `main` asks for a green **Quality gate** on the pull request's head and for a head
  that is up to date with `main`. In December 2026 nobody is exempt from it.
- So the merge puts exactly the checked files on `main`. When two pull requests are ready at the same
  time, the second is out of date once the first is merged, and its new head has to pass again.

The rule names this one job. The other checks of a pull request don't stop the merge by themselves:
read them before you merge.

When the version isn't released yet, `release.yml` runs the gate again and publishes. That is so for
the merge of a release and, if its run failed, for the next push to `main`, whatever it changes.
Before that, `release.yml` stops unless the commit has the same files as the head of its pull request
and every check on that head, earlier attempts included, has ended as successful, skipped or neutral.

## Individual commands

| Command | Purpose |
|---------|---------|
| `npm run typecheck` | TypeScript only |
| `npm run lint` | ESLint only |
| `npm run lint:fix` | ESLint with auto-fix |
| `npm run test` | Vitest watch mode (development) |
| `npm run test:run` | Vitest single run (no coverage) |
| `npm run test:coverage` | Vitest with coverage thresholds (CI gate) |
| `npm run test:integration` | Integration smoke tests (Vitest + production server; see [smoke-tests.md](./smoke-tests.md)) |
| Local App bootstrap | See [local-app.md](./local-app.md) |
| `npm run doctor` | React Doctor scan. Not part of `check:all`; on a pull request it is a check of its own, which fails on an error |

## Isolated RealTimeX Local App QA

Never repoint the canonical **Signals** Local App, and never create QA apps on the installed
RealTimeX app. Run the checkout under test as its own **Signals Dev** app on the RealTimeX Dev host
(#541, [`specs/signals-dev-local-app.md`](../../specs/signals-dev-local-app.md)):

```bash
QA=/Users/realtimex/github/signals/scripts/qa/qa-local-app.mjs
node "$QA" up --cli <wrapper> --issue 356 --loop-id loop-issue-356-example
node "$QA" down     # before the QA handoff: stop + port, Dev-host, and installed-app checks
node "$QA" remove   # at loop close
```

`up` creates `Signals Dev · <slot>` through the supported `realtimex-pp-cli` Local Apps API on
`3101`, pins its port (3300–3499), data (`~/.signals-dev/<slot>`), and workspace
(`signals-dev-<slot>`), and runs it with `SIGNALS_INSTANCE=dev`, so Signals refuses to publish, send,
or connect accounts. Its receipt lives in `~/.signals-dev/<slot>/.launcher/receipt.json`. `down`
keeps the app and its permission grants for the next round; `remove` deletes both. Every command
refuses the canonical app and any app that lost its slot tags.

`scripts/qa/verify-signals-local-app-hygiene.mjs` exposes the same checks for loop gates:
`--dev-db` (no Dev app points at `~/.signals` or pins `3010`) and `--packaged-db [--snapshot]` (the
installed app's canonical record keeps its shape; nothing was added or changed since `up`).

`scripts/qa/provision-signals-local-app.mjs --restore-canonical` only undoes the slice-1 migration
(`scripts/qa/migrate-dev-signals-row.mjs`); it is not a QA provisioner.

## CI data directory

GitHub Actions sets `SIGNALS_DATA_DIR` to `${{ github.workspace }}/.ci/signals-data` so boot and migrations stay inside the workspace.
