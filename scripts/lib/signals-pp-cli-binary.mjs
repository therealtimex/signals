// Where the host's native signals-pp-cli lives, and what a test does when it is not there.
//
// build-signals-pp-cli.mjs writes tools/signals-pp-cli/bin/<os>-<cpu>/signals-pp-cli, with `.exe`
// on Windows. The import golden used to look for the bare name everywhere, so on both Windows
// runners it found nothing, printed `skip:` and passed: the golden never ran on Windows (#580).
import fs from "node:fs";
import path from "node:path";

export function signalsPpCliBinaryName(platform = process.platform) {
  return platform === "win32" ? "signals-pp-cli.exe" : "signals-pp-cli";
}

export function signalsPpCliBinaryPath(
  root,
  { platform = process.platform, arch = process.arch } = {},
) {
  return path.join(
    root,
    "tools",
    "signals-pp-cli",
    "bin",
    `${platform}-${arch}`,
    signalsPpCliBinaryName(platform),
  );
}

/** True when CI is set the way GitHub Actions sets it (`CI=true`); `""`, `0` and `false` are off. */
export function isCi(env = process.env) {
  const value = String(env.CI ?? "").trim().toLowerCase();
  return value !== "" && value !== "0" && value !== "false";
}

/**
 * What to do about a missing binary. Locally a missing build is a skip, so a checkout without Go
 * still passes. In CI every job builds the binary first, so a missing one means the test is looking
 * in the wrong place, and it must fail rather than pass without testing anything.
 */
export function missingBinaryOutcome(binary, { env = process.env, exists = fs.existsSync } = {}) {
  if (exists(binary)) return null;
  return isCi(env)
    ? {
        action: "fail",
        message: `signals-pp-cli binary missing at ${binary} with CI set: build it first (npm run build:signals-pp-cli); a CI run must not skip this test`,
      }
    : { action: "skip", message: `skip: signals-pp-cli binary missing at ${binary}` };
}

/** Exit the test process for a missing binary: 0 with a skip line locally, 1 in CI. */
export function exitIfBinaryMissing(binary, options = {}) {
  const outcome = missingBinaryOutcome(binary, options);
  if (!outcome) return;
  if (outcome.action === "fail") {
    console.error(outcome.message);
    process.exit(1);
  }
  console.log(outcome.message);
  process.exit(0);
}
