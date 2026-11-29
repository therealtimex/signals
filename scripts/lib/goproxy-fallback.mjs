// GOPROXY composition for build-signals-pp-cli.mjs. Kept apart from the build script, which
// runs main() on import, so test-signals-pp-cli-goproxy.mjs can exercise it directly.
//
// The fallback directory is a module-proxy layout holding modules proxy.golang.org lists
// but no longer serves (see tools/signals-pp-cli/goproxy-fallback/README.md). It is
// appended after the existing proxies with a comma, so Go consults it only after a 404
// or 410, and GOSUMDB still verifies every zip it hands out.
import path from "node:path";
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
 * @param {string | undefined} options.existing  the caller's GOPROXY, if any
 * @param {string} options.fallbackDir  absolute path of the module-proxy directory
 * @param {boolean} [options.windows]  treat fallbackDir as a Windows path (default: host)
 * @returns {string} the GOPROXY to run every `go` command with
 */
export function composeGoProxy({ existing, fallbackDir, windows }) {
  const fallbackUrl = pathToFileURL(fallbackDir, { windows }).href;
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
