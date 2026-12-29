# @realtimex/signals-pp-cli

Signals Printing Press CLI for terminal agents. The npm package has macOS and Linux binaries only. It installs the one for your computer through optional platform packages.

Every Signals release also ships the CLI inside the app, and `/api/health` names it in `cliBinary`. Health names it only to requests sent to a local address (`localhost`, `127.0.0.1`, `[::1]` or a `.localhost` name). The skill launcher below runs that copy and uses this npm package only when it can't: a Signals on another computer, an older Signals, or an install without a binary that runs on this computer.

## Usage

Use the skill launcher. It picks the bundled CLI or this package for you:

```bash
bash .claude/skills/realtimex-signals/scripts/run-signals-pp-cli.sh health
```

Fallback, when the launcher isn't available: run this package directly, pinned to the version that Signals reports. Run the lines as one command, so the settings reach every call:

```bash
export SIGNALS_BASE_URL="<signals-base-url>"
CLI_VERSION="$(curl -sf "$SIGNALS_BASE_URL/api/health" | jq -r .cliVersion)"
npx --yes @realtimex/signals-pp-cli@"$CLI_VERSION" health
npx --yes @realtimex/signals-pp-cli@"$CLI_VERSION" import contacts --file workflow-runs/<runId>/contacts.csv --dedupe --workflow-run-id <runId> --template-id <templateId>
```

With `--dedupe`, an email address, or a Gmail account named by an address or handle, normally only matches a contact whose name fits, because two people can share an address. Digits, `c` with digits and `takeout:…` are IDs of one person's account, whatever the name. A row whose name is only an address or "Unknown" goes by the address. A matched contact without a name normally gets the row's, and a short one such as "Hill" is normally completed when the name fits, also when an account or the row's `contactId` found the contact; `reason` in the row says so, and a full name stays. Signals compares the names. When it is too old for that, an address counts whatever the name, and `namesNotCompared` in the result counts the rows with an email address or a "gmail" account whose name it didn't compare.

Do not rely on a stale global `signals-pp-cli` on `PATH` without checking `cliVersion` from `/api/health`.
