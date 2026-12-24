#!/usr/bin/env bash
# Run signals-pp-cli for the Signals app that answers /api/health: the copy bundled in that app's
# own files when health names one that runs here, else the health-pinned npm package. Never a
# stale global `signals-pp-cli` on PATH.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ -z "${SIGNALS_BASE_URL:-}" ]]; then
  # The CLI also reads SIGNALS_PP_CLI_BASE_URL. A caller that set only that one means that app.
  if [[ -n "${SIGNALS_PP_CLI_BASE_URL:-}" ]]; then
    SIGNALS_BASE_URL="$SIGNALS_PP_CLI_BASE_URL"
  else
    SIGNALS_BASE_URL="$(bash "$SCRIPT_DIR/resolve-base-url.sh")"
  fi
fi
SIGNALS_BASE_URL="${SIGNALS_BASE_URL%/}"
# The CLI must talk to the app whose health picked it, not find another one on its own.
export SIGNALS_BASE_URL

# Is the app on this computer? Decided on the exact text curl gets, because a second URL parser can
# read another host in it: node takes http://localhost\@192.0.2.10 for localhost, curl connects to
# 192.0.2.10. Anything unusual (user info, backslashes) counts as another computer.
loopback_pattern='^https?://(localhost|127\.0\.0\.1|\[::1\]|([a-z0-9-]+\.)+localhost)\.?(:[0-9]+)?(/|$)'
local_app=""
shopt -s nocasematch
if [[ "$SIGNALS_BASE_URL" =~ $loopback_pattern ]]; then local_app=1; fi
shopt -u nocasematch

# A proxy from the environment, or `proxy` or `location` in .curlrc, could let another server answer
# for a local app, so that call uses neither (-q must come first). Other URLs keep the user's setup.
if [[ -n "$local_app" ]]; then
  health_json="$(curl -q --noproxy '*' -sf "$SIGNALS_BASE_URL/api/health")"
else
  health_json="$(curl -sf "$SIGNALS_BASE_URL/api/health")"
fi
# One line each: cliVersion, cliPackage, cliBinary.path, cliBinary.version (empty when absent),
# then an end line, because $(...) drops trailing newlines and `read` fails on a missing line.
# cliBinary counts only from a Signals on this computer (a loopback URL): an app elsewhere can't
# name a file here to run.
health_fields="$(node -e "
const d = JSON.parse(process.argv[1]);
if (!d.cliVersion) process.exit(2);
const bin = process.argv[2] && d.cliBinary && typeof d.cliBinary === 'object' ? d.cliBinary : {};
const line = (v) => (typeof v === 'string' ? v.replace(/[\r\n]/g, '') : '');
process.stdout.write([d.cliVersion, d.cliPackage || '@realtimex/signals-pp-cli', bin.path, bin.version].map(line).join('\n') + '\nend\n');
" "$health_json" "$local_app")"
{
  IFS= read -r CLI_VERSION
  IFS= read -r CLI_PACKAGE
  IFS= read -r CLI_BINARY
  IFS= read -r CLI_BINARY_VERSION
} <<<"$health_fields"

# Use the bundled copy only when the app is on this computer, the copy sits where Signals builds
# put it, runs here, and is the version the app was built with. These checks find a copy that
# works; they don't make an untrusted app safe, since whatever answers health picks both values.
bundled_pattern='[/\\]tools[/\\]signals-pp-cli[/\\]bin[/\\][a-z0-9]+-[a-z0-9]+[/\\]signals-pp-cli(\.exe)?$'
if [[ -n "$CLI_BINARY" && -n "$CLI_BINARY_VERSION" && "$CLI_BINARY" =~ $bundled_pattern \
  && -f "$CLI_BINARY" && -x "$CLI_BINARY" ]]; then
  bundled_version="$("$CLI_BINARY" --version 2>/dev/null || true)"
  if [[ "${bundled_version%$'\r'}" == "signals-pp-cli $CLI_BINARY_VERSION" ]]; then
    exec "$CLI_BINARY" "$@"
  fi
fi

exec npx --yes "${CLI_PACKAGE}@${CLI_VERSION}" "$@"
