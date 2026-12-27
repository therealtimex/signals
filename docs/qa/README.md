# Signals QA

- [Quality gate](#quality-gate-required-before-merge): what has to pass before a merge
- [Before a release](#before-a-release)
- [Agent tools from the Local Apps page](#agent-tools-from-the-local-apps-page)
- [Regression areas](#regression-areas): what to look at for each module
- [Quality numbers](#quality-numbers)
- [Isolated RealTimeX Local App QA](#isolated-realtimex-local-app-qa): a checkout as its own app
- [Smoke tests](./smoke-tests.md)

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

## Before a release

A release is a pull request that changes the version and the heading of the release note, and no code.
Name its branch `release/v<version>`: `native-runtime-smoke.yml` then builds and starts Signals on two
targets instead of six. The merge publishes: [`release.yml`](../realtimex-marketplace-plugin.md#ci--github-releases)
builds all six targets.

**Before you open the pull request**

1. Read the whole `Unreleased` paragraph in
   [`realtimex-marketplace-plugin.md`](../realtimex-marketplace-plugin.md) next to
   `git log v<last version>..main`. Each change that a customer sees is in it, and each sentence is
   true for the code that ships. A later change can make an earlier sentence false. Correct the note in
   a pull request of its own first. Then rename `Unreleased` to `Version <version>`.
2. Set the version in `package.json`, `package-lock.json`, `rtx-manifest.json` and
   `realtimex-plugin/realtimex.plugin.json`, and run `npm run verify:marketplace-versions`. It
   compares all of them but the lock file.
3. Run the full gate and the smoke tests on that commit, on a Mac as well, because the gate on GitHub
   runs on Linux only:

   ```bash
   export SIGNALS_DATA_DIR=$(mktemp -d)
   npm run check:all
   npm run verify:fresh-import
   E2E_FRESH_DB=1 npm run test:integration
   ```

4. In the same terminal, because the build migrates the database it finds too, build the app as it ships
   (needs Go) and start it on an empty data folder:

   ```bash
   npm run build:signals-pp-cli && npm run test:signals-pp-cli
   npm run build:standalone-artifact
   npm run test:standalone-artifact
   ```

   The last command is the migration test on a fresh folder. It unpacks the archive, starts it, waits
   until the migrations and the other start-up steps are done, and checks the seeded templates, that
   the scheduler is off, the bundled CLI and some pages.
5. If the release has a migration or a new start-up step, start it on a copy of a real database too:
   `qa-local-app.mjs up --profile snapshot` (see
   [below](#isolated-realtimex-local-app-qa)). An empty folder can't show what happens to old rows.

**Before you merge**

6. Wait until every check of the pull request has ended, not only **Quality gate**. `release.yml`
   doesn't publish when one of them failed or was cancelled on the last commit, even if a repeat
   passed. Then push a new commit to the pull request, so that all checks start afresh.

**After the merge**

7. Every job of the **Release** workflow is green, and the GitHub release has the plugin zip, six
   archives, the manifest and its signature. Download the two manifest files and check them:
   `npm run verify:release-signature -- release-manifest.json release-manifest.sig.json`. If the run
   failed before it published, the next merge to `main` tries again.
8. Once the new version is installed, do the
   [check from the Local Apps page](#agent-tools-from-the-local-apps-page).

## Agent tools from the Local Apps page

This shows that the installed app runs, is connected to RealTimeX and answers agents.

1. Open **Local Apps** in RealTimeX. The card of Signals says *Running on port* and a number. If it
   doesn't, start Signals there.
2. Press **Open**. The Signals dashboard comes up in a tab.
3. In a terminal on the same computer, from a checkout of this repository, with the number from the
   card:

   ```bash
   export SIGNALS_BASE_URL=http://localhost:<port>
   curl -s "$SIGNALS_BASE_URL/api/health"
   curl -s "$SIGNALS_BASE_URL/api/agent-tools"
   ./scripts/invoke-agent-tool.sh query_contacts '{"pageSize":1}'
   ```

   | Answer | What it must say |
   |--------|------------------|
   | Health | `status` is `ok`; `bootMaintenance.state` is `done`; `rtx.mode` is `embedded`, `rtx.registered` and `rtx.pingOk` are `true`; `cliBinary.version` is the version you expect |
   | Tool list | `success` is `true`, and `tools` has the tools |
   | `query_contacts` | `success` is `true`, with `result.total` and at most one contact |

   Shortly after a start these values can still be `running` and `false`; ask again after a minute.

4. Ask the terminal agent of the Signals workspace to list the Signals tools and to name the address it
   used. It has to be the same one.

These steps change no contact. The installed app holds real data, so stop here on it. To try tools that
write, use a [Signals Dev app](#isolated-realtimex-local-app-qa), whose card is named
`Signals Dev · <slot>`: create a contact with `create_contact`, read it with `get_contact`, change it
with `update_contact`, and put it away with `archive_contact`. A checkout started that way has no
`cliBinary` until `npm run build:signals-pp-cli` (needs Go) has run in it.

## Regression areas

When you change a module, run its tests while you work, and look at the listed places in a Signals Dev
app. This doesn't replace the full gate. Put the words of a row after
`npx vitest run --project unit --project combinations`: they select every test file of these two
projects whose path contains one of them. `combinations` has a few long tests on contacts, imports and
agent tools; the words of the other rows find none there.

| Module | Easy to break | Tests to run while you work | In the app |
|--------|---------------|-----------------------------|------------|
| Contacts and companies | Finding a person who is already there, merging, private entries that show up where they shouldn't, jobs and titles | `src/lib/contacts src/lib/orgs src/lib/db/queries src/app/api/contacts src/app/api/orgs` | **Contacts** and **Companies**: search, open one, edit. **Automation**: *Deduplicate & Merge Contacts* |
| Sync and import | The same account twice, a picture or handle of the wrong person, files in a slightly different form | `src/lib/platforms src/app/api/platforms` | **Settings**: the platform cards. **Automation**: an import with a small file |
| Content and publishing | A post that goes out twice or on the wrong account, approval before publishing, drafts | `src/lib/publish src/lib/writing src/lib/browser src/app/api/content` | **Content** and **Launches**: write a draft and open it again. A Dev app refuses to publish |
| Goals | The status after a goal changes, progress, the task and run that belong to a goal | `goal` | **Goals**, and the goal on a contact's page |
| Automation | Runs that never end or start twice, runs that wait for their turn, follow-on runs, the scheduler, what is cleaned up after a run | `src/lib/workflows src/lib/scheduler src/lib/rtx src/lib/agents src/lib/webhooks src/app/api/workflows` | **Automation**: start a template and follow its run to the end |
| Agent tools | A field that disappears, a tool that refuses more than before, the OpenAPI file | `src/lib/agent-tools`, then `npm run check:agent-tools-openapi` and `npm run test:integration` | [The check above](#agent-tools-from-the-local-apps-page) |
| Database and start-up | A migration that loses rows, a slow start, a second Signals on the same data | `src/lib/db src/lib/instance` | A Dev app with `--profile snapshot` |

For example:

```bash
npx vitest run --project unit --project combinations src/lib/platforms src/app/api/platforms
```

`test:integration` needs a build first: `npm run check:build`, with `SIGNALS_DATA_DIR` set as
[above](#quality-gate-required-before-merge), because it migrates the database too.

## Quality numbers

Four numbers that show whether quality moves. Nothing collects them; read them when you need them, for
example before a release. They have no target values, apart from the coverage thresholds.

| Number | Where to read it |
|--------|------------------|
| Unit tests and coverage | `npm run test:coverage`, or the step **Run quality gate** in the log of a pull request's **Quality gate** job: the first `Tests` line, which counts the project `unit`, and the `All files` row of the coverage table. The second `Tests` line counts `combinations`, which runs without coverage. The table covers only the files listed as `COVERAGE_INCLUDE` in `vitest.config.ts`, not all of `src/lib` |
| Pull request runs that passed | The command below with `pr-ci.yml` |
| Smoke runs that passed | The command below with `native-runtime-smoke.yml`. The integration smoke tests are a step of **Quality gate**, so they count in the row above |
| Open bugs | `gh issue list --label bug --state open --limit 200 --json number --jq length`. Issues have no label for how severe they are, so this counts all of them |

```bash
gh run list --workflow pr-ci.yml --limit 50 --json conclusion --jq '[.[] | select(.conclusion == "success" or .conclusion == "failure")] | "\(map(select(.conclusion == "success")) | length) of \(length)"'
```

It counts the last 50 runs without the ones that are still going or were cancelled, for example by a
newer push. A run that was repeated counts with its last result.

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
