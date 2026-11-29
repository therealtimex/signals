// GOPROXY composition for build-signals-pp-cli.mjs. Kept apart from the build script, which
// runs main() on import, so test-signals-pp-cli-goproxy.mjs can exercise it directly.
//
// The fallback directory is a module-proxy layout holding modules proxy.golang.org lists
// but no longer serves (see tools/signals-pp-cli/goproxy-fallback/README.md). It joins the
// caller's proxy list after the last proxy and before `direct`. Go reads a proxy's
// separator to decide when to move on: after `,` only on a 404 or 410, after `|` on any
// error. With no `direct` the fallback is appended with `,`. With `direct` it goes in just
// before it and inherits the separator that preceded `direct`, so after `A|direct` it is
// tried after any error from A. GOSUMDB still verifies every zip it hands out.
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

export const DEFAULT_GOPROXY = "https://proxy.golang.org";

export const GOPROXY_FALLBACK_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "tools",
  "signals-pp-cli",
  "goproxy-fallback"
);

/** Thrown when the caller's GOPROXY can't be determined; the build must stop. */
export class GoProxyReadError extends Error {
  constructor(message) {
    super(message);
    this.name = "GoProxyReadError";
  }
}

/**
 * Runs `go env -changed -json GOPROXY` and returns its stdout. Throws GoProxyReadError
 * when go can't run or the command fails.
 *
 * GOTOOLCHAIN=local: reading a setting must not switch toolchains. The build sets
 * GOTOOLCHAIN=<min>+auto first, and if that toolchain isn't cached, go would download it
 * through the caller's proxy before answering. With `go env -w GOPROXY=off` or an
 * unreachable mirror that download fails, and the setting we were asked to respect would
 * be lost. The installed go reads the go env file just as well, but it must be Go 1.23 or
 * later, the first release with `go env -changed`.
 */
function goEnvChangedGoProxy(env) {
  const result = spawnSync("go", ["env", "-changed", "-json", "GOPROXY"], {
    encoding: "utf8",
    shell: false,
    env: { ...env, GOTOOLCHAIN: "local" },
  });
  if (result.error?.code === "ENOENT") {
    throw new GoProxyReadError("Go is required to build signals-pp-cli: `go` was not found on PATH.");
  }
  if (result.error || result.status !== 0) {
    const reason = result.error
      ? result.error.message
      : String(result.stderr || "").trim().split("\n")[0] || `exit ${result.status}`;
    throw new GoProxyReadError(
      `could not read the go env GOPROXY setting with \`go env -changed -json GOPROXY\` (${reason}). ` +
        "That needs Go 1.23 or later. To build anyway, set GOPROXY in the environment."
    );
  }
  return String(result.stdout || "");
}

/**
 * The GOPROXY the caller configured, or undefined when they configured none.
 *
 * An explicit GOPROXY environment variable wins, as it does for go itself, and go isn't
 * consulted. Otherwise a `go env -w GOPROXY=…` setting counts, read with `go env -changed`,
 * which reports nothing when GOPROXY is Go's built-in default. Go's default
 * (`https://proxy.golang.org,direct`) deliberately does not count, so composeGoProxy can
 * use DEFAULT_GOPROXY without `direct`.
 *
 * Fails closed: if that read fails or its output can't be parsed, this throws
 * GoProxyReadError rather than guess. Guessing would replace a `go env -w GOPROXY=off`
 * with proxy.golang.org and let modules download.
 *
 * @param {object} [options]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {(env: NodeJS.ProcessEnv) => string} [options.readGoEnvChanged]  test seam; throws on failure
 * @returns {string | undefined}
 */
export function readConfiguredGoProxy({
  env = process.env,
  readGoEnvChanged = goEnvChangedGoProxy,
} = {}) {
  const fromEnv = String(env.GOPROXY ?? "").trim();
  if (fromEnv) return fromEnv;
  const stdout = readGoEnvChanged(env);
  let changed;
  try {
    changed = JSON.parse(stdout);
  } catch {
    throw new GoProxyReadError(
      `could not parse \`go env -changed -json GOPROXY\` output: ${JSON.stringify(String(stdout).slice(0, 200))}`
    );
  }
  if (changed === null || typeof changed !== "object" || Array.isArray(changed)) {
    throw new GoProxyReadError(
      `unexpected \`go env -changed -json GOPROXY\` output: ${JSON.stringify(String(stdout).slice(0, 200))}`
    );
  }
  const fromGoEnv = String(changed.GOPROXY ?? "").trim();
  return fromGoEnv || undefined;
}

/**
 * Split a GOPROXY list into entries, keeping the separator in front of each one.
 * `,` falls through only on 404/410; `|` falls through on any error.
 */
function parseGoProxyList(value) {
  const entries = [];
  let separator = "";
  let current = "";
  for (const char of value) {
    if (char === "," || char === "|") {
      entries.push({ separator, url: current.trim() });
      separator = char;
      current = "";
    } else {
      current += char;
    }
  }
  entries.push({ separator, url: current.trim() });
  return entries.filter((entry) => entry.url !== "");
}

function formatGoProxyList(entries) {
  return entries
    .map((entry, index) => (index === 0 ? entry.url : `${entry.separator || ","}${entry.url}`))
    .join("");
}

/**
 * @param {object} options
 * @param {string | undefined} options.existing  the caller's GOPROXY (readConfiguredGoProxy)
 * @param {string} options.fallbackDir  absolute path of the module-proxy directory
 * @param {boolean} [options.windows]  treat fallbackDir as a Windows path (default: host)
 * @returns {string} the GOPROXY to run every `go` command with
 */
export function composeGoProxy({ existing, fallbackDir, windows }) {
  const fallbackUrl = pathToFileURL(fallbackDir, { windows }).href;
  // With nothing configured, no trailing `direct`: every module this build needs is on
  // proxy.golang.org or in the fallback, and an unexpected miss should fail with a 404
  // rather than fall through to a VCS fetch that, in CI, stalls on a credentials prompt.
  const base = String(existing ?? "").trim() || DEFAULT_GOPROXY;
  const entries = parseGoProxyList(base);

  // `off` forbids module downloads outright; respect it rather than open a source.
  if (entries.some((entry) => entry.url === "off")) return base;
  if (entries.some((entry) => entry.url === fallbackUrl)) return base;

  // Go stops reading the list at `direct`, so the fallback has to come before it. It
  // takes over direct's separator, and direct follows the fallback with a comma: the
  // fallback answers 404 for every module it does not hold.
  const directIndex = entries.findIndex((entry) => entry.url === "direct");
  if (directIndex === -1) {
    entries.push({ separator: ",", url: fallbackUrl });
  } else {
    const direct = entries[directIndex];
    entries.splice(
      directIndex,
      1,
      { separator: direct.separator, url: fallbackUrl },
      { separator: ",", url: "direct" }
    );
  }
  return formatGoProxyList(entries);
}
