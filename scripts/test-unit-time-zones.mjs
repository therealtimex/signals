#!/usr/bin/env node
/**
 * Runs the unit project once per time zone, with TZ set for the whole Vitest run.
 *
 * CI's quality gate runs on UTC runners, so a test or a piece of code that assumes UTC passes there
 * and fails for anyone east or west of it. This runs the same unit tests again in a zone ahead of
 * UTC without DST (Asia/Ho_Chi_Minh, UTC+7) and one behind it with DST (America/Los_Angeles).
 *
 *   npm run test:time-zones                        # both zones
 *   npm run test:time-zones -- Europe/Berlin src/lib/db   # other zones; other args go to Vitest
 *
 * Every zone runs even when an earlier one fails; the exit code is 1 when any failed.
 */
import { spawnSync } from "node:child_process";

const DEFAULT_ZONES = ["Asia/Ho_Chi_Minh", "America/Los_Angeles"];

const args = process.argv.slice(2);
// IANA names start with a capital (America/Los_Angeles); Vitest paths and flags do not (src/lib, -t).
const isZone = (arg) => arg === "UTC" || /^[A-Z][A-Za-z]+\/[A-Za-z0-9_/+-]+$/.test(arg);
const zones = args.filter(isZone);
const vitestArgs = args.filter((arg) => !zones.includes(arg));

/** Offset from UTC in minutes for one January and one July instant, as the zone sees them. */
function offsets(zone) {
  const probe = spawnSync(
    process.execPath,
    ["-e", "console.log([new Date(2026,0,15).getTimezoneOffset(), new Date(2026,6,15).getTimezoneOffset(), Intl.DateTimeFormat().resolvedOptions().timeZone].join(' '))"],
    { env: { ...process.env, TZ: zone }, encoding: "utf8" },
  );
  return probe.stdout.trim();
}

const results = [];
for (const zone of zones.length ? zones : DEFAULT_ZONES) {
  const seen = offsets(zone);
  // An unknown zone silently falls back to UTC; refuse it rather than rerun the UTC suite.
  const resolved = seen.split(" ")[2] ?? "";
  if (zone !== "UTC" && (resolved === "" || /^(Etc\/)?(UTC|GMT)$/.test(resolved))) {
    console.error(`TZ=${zone}: Node resolves it to UTC (${seen}); is the zone name right?`);
    results.push({ zone, status: 1, seconds: 0 });
    continue;
  }
  console.log(`\n=== unit tests with TZ=${zone} (UTC offset Jan/Jul, resolved zone: ${seen})`);
  const started = Date.now();
  const run = spawnSync("npx", ["vitest", "run", "--project", "unit", ...vitestArgs], {
    stdio: "inherit",
    env: { ...process.env, TZ: zone },
  });
  results.push({ zone, status: run.status ?? 1, seconds: Math.round((Date.now() - started) / 1000) });
}

console.log("\nunit tests by time zone:");
for (const { zone, status, seconds } of results) {
  console.log(`  ${status === 0 ? "ok  " : "FAIL"} ${zone} (${seconds}s)`);
}
process.exit(results.every((result) => result.status === 0) ? 0 : 1);
