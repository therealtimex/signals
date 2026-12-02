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
 * Every zone is checked before anything runs; an unknown one stops the run with exit code 2. Every
 * zone then runs even when an earlier one fails; the exit code is 1 when any failed.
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

/**
 * Why `zone` can't be used, or null. An unknown name such as Etc/Unknown otherwise runs the suite in
 * UTC. Intl must know the zone (a posix/ or right/ prefix, as in /usr/share/zoneinfo, is allowed), and
 * Node started with TZ set to it must resolve to the same zone. Intl names some zones by their older
 * canonical name (Asia/Ho_Chi_Minh is Asia/Saigon, CET is Europe/Brussels), so both sides are compared
 * after Intl has resolved them.
 */
function zoneProblem(zone) {
  let expected;
  try {
    expected = new Intl.DateTimeFormat("en-US", { timeZone: zone.replace(/^(posix|right)\//, "") }).resolvedOptions().timeZone;
  } catch {
    return `${zone} is not a time zone Intl knows; is the name right?`;
  }
  const seen = offsets(zone);
  const resolved = seen.split(" ")[2] ?? "";
  return resolved === expected ? null : `TZ=${zone}: Node resolves it to "${resolved}" (${seen}), not ${expected}.`;
}

const runZones = zones.length ? zones : DEFAULT_ZONES;
const problems = runZones.map(zoneProblem).filter(Boolean);
if (problems.length) {
  for (const problem of problems) console.error(problem);
  console.error("No tests ran.");
  process.exit(2);
}

const results = [];
for (const zone of runZones) {
  const seen = offsets(zone);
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
