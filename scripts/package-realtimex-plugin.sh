#!/usr/bin/env bash
# Stage and zip the com.realtimex.signals workspace-provision plugin for RTX install / marketplace publish.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PLUGIN_SRC="${ROOT}/realtimex-plugin"
STAGING="${ROOT}/dist/realtimex-plugin-staging"
OUT="${1:-${ROOT}/dist/com.realtimex.signals-plugin.zip}"
# Resolve the destination from the caller before zip changes into the staging directory.
OUT_DIR="$(cd -- "$(dirname -- "$OUT")" && pwd)"
OUT="$OUT_DIR/$(basename -- "$OUT")"
RELEASE_MANIFEST="${ROOT}/marketplace/release-manifest.json"
RELEASE_SIGNATURE="${ROOT}/marketplace/release-manifest.sig.json"

resolve_validator() {
  if [[ -n "${REALTIMEX_PLUGIN_VALIDATOR:-}" && -f "${REALTIMEX_PLUGIN_VALIDATOR}" ]]; then
    return 0
  fi

  local candidate
  for candidate in \
    "${ROOT}/scripts/vendor/validate-plugin.cjs" \
    "${ROOT}/.claude/skills/realtimex-plugin-developer/scripts/validate-plugin.cjs"; do
    if [[ -f "$candidate" ]]; then
      REALTIMEX_PLUGIN_VALIDATOR="$candidate"
      return 0
    fi
  done

  local dir="$ROOT"
  while [[ "$dir" != "/" ]]; do
    candidate="${dir}/.claude/skills/realtimex-plugin-developer/scripts/validate-plugin.cjs"
    if [[ -f "$candidate" ]]; then
      REALTIMEX_PLUGIN_VALIDATOR="$candidate"
      return 0
    fi
    dir="$(dirname "$dir")"
  done

  return 1
}

if [[ ! -f "${PLUGIN_SRC}/realtimex.plugin.json" ]]; then
  echo "Missing ${PLUGIN_SRC}/realtimex.plugin.json" >&2
  exit 1
fi

if [[ ! -f "$RELEASE_MANIFEST" ]]; then
  echo "Missing ${RELEASE_MANIFEST}. Run: npm run build:standalone-artifact" >&2
  exit 1
fi

node "${ROOT}/scripts/validate-release-artifacts.mjs" "$RELEASE_MANIFEST"

ARTIFACT_COUNT="$(node -e "process.stdout.write(String(Object.keys(JSON.parse(require('fs').readFileSync('${RELEASE_MANIFEST}','utf8')).artifacts || {}).length))")"
if [[ "$ARTIFACT_COUNT" -lt 1 ]]; then
  echo "release-manifest.json has no platform artifacts. Run: npm run build:standalone-artifact" >&2
  exit 1
fi

if [[ "${SIGNALS_REQUIRE_RELEASE_SIGNATURE:-0}" == "1" && ! -f "$RELEASE_SIGNATURE" ]]; then
  echo "Missing signed release envelope: ${RELEASE_SIGNATURE}" >&2
  exit 1
fi

if ! resolve_validator; then
  echo "RealtimeX plugin validator not found." >&2
  echo "Set REALTIMEX_PLUGIN_VALIDATOR or vendor scripts/vendor/validate-plugin.cjs" >&2
  exit 1
fi

rm -rf "$STAGING"
mkdir -p "$STAGING"

echo "==> Copying plugin manifest, templates, marketplace specs..."
cp "${PLUGIN_SRC}/realtimex.plugin.json" "$STAGING/"
if [[ "${SIGNALS_PACKAGE_LOCAL_APP:-1}" == "1" ]]; then
  node "$ROOT/scripts/stage-local-app.mjs" "$STAGING/realtimex.plugin.json" "$RELEASE_MANIFEST" "$PLUGIN_SRC/marketplace/local-app.manifest.json"
fi
cp -R "${PLUGIN_SRC}/templates" "$STAGING/"
cp -R "${PLUGIN_SRC}/marketplace" "$STAGING/"

echo "==> Copying agent flows..."
mkdir -p "$STAGING/flows"
cp "${ROOT}/flows/signals-crm-agent-task.agent-flow.json" "$STAGING/flows/"
cp "${ROOT}/flows/signals-create-enrich-contact.agent-flow.json" "$STAGING/flows/"

echo "==> Copying workspace skills..."
mkdir -p "$STAGING/skills"
rsync -a --exclude node_modules --exclude '*.mjs' \
  "${ROOT}/.claude/skills/realtimex-signals/" "$STAGING/skills/realtimex-signals/"
rsync -a --exclude node_modules --exclude 'package-lock.json' --exclude '*.mjs' \
  "${ROOT}/.claude/skills/signals-publish/" "$STAGING/skills/signals-publish/"
rsync -a --exclude node_modules --exclude 'package-lock.json' --exclude '*.mjs' \
  "${ROOT}/.claude/skills/signals-writing/" "$STAGING/skills/signals-writing/"

chmod +x "$STAGING/skills/realtimex-signals/scripts/"*.sh 2>/dev/null || true
chmod +x "$STAGING/skills/signals-publish/scripts/"*.cjs 2>/dev/null || true
chmod +x "$STAGING/skills/signals-writing/scripts/"*.cjs 2>/dev/null || true

echo "==> Staging thin signals-pp-cli npm pointer (no bundled binaries)..."
mkdir -p "$STAGING/tools/signals-pp-cli"
cp "${ROOT}/tools/signals-pp-cli/npm/README.md" "$STAGING/tools/signals-pp-cli/README.md"

if [[ -d "${ROOT}/tools/signals-pp-cli/bin" ]]; then
  echo "==> Thin plugin: skipping tools/signals-pp-cli/bin (use npm @realtimex/signals-pp-cli@cliVersion)"
fi

find "$STAGING/skills" -type f -name '*.md' -exec \
  perl -pi -e 's|\.claude/skills/|skills/|g' {} +

cp "$RELEASE_MANIFEST" "$STAGING/marketplace/release-manifest.json"
if [[ -f "$RELEASE_SIGNATURE" ]]; then
  cp "$RELEASE_SIGNATURE" "$STAGING/marketplace/release-manifest.sig.json"
fi

echo "==> Running RealtimeX plugin validator on staging directory..."
node "$REALTIMEX_PLUGIN_VALIDATOR" "$STAGING"

rm -f "$OUT"
(
  cd "$STAGING"
  zip -rq "$OUT" .
)

# A detached zip can be valid in either mode. At build time the intended mode is known.
SIGNALS_PACKAGE_LOCAL_APP="${SIGNALS_PACKAGE_LOCAL_APP:-1}" node "$ROOT/scripts/test-realtimex-plugin-package.mjs" "$OUT"

echo "Wrote ${OUT}"
echo "Install: realtimex-pp-cli install-plugin <zip>  (or RTX Admin → Plugins → Upload)"
