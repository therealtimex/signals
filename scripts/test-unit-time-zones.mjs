#!/usr/bin/env node
/**
 * Runs the unit project once per time zone, with TZ set for the whole Vitest run.
 *
 * CI's quality gate runs on UTC runners, so a test or a piece of code that assumes UTC passes there
 * and fails for anyone east or west of it. This runs the same unit tests again in a zone ahead of
 * UTC without DST (Asia/Ho_Chi_Minh, UTC+7) and one behind it with DST (America/Los_Angeles).
 * The `combinations` project isn't repeated: its setup refuses local time
 * (limits in src/test/refuse-local-time.ts).
 *
 *   npm run test:time-zones                                        # both zones
 *   npm run test:time-zones -- --zones Europe/Berlin,Japan src/lib/db   # other zones
 *   npm run test:time-zones -- -t "America/Los_Angeles"            # both zones, a Vitest filter
 *
 * Zones come only from a `--zones` list (comma-separated, or `--zones=a,b`) given first, optionally
 * followed by `--`. Every other argument goes to Vitest untouched, so a Vitest value that looks like a
 * zone stays a Vitest value.
 *
 * Every zone is checked before anything runs; an unknown one stops the run with exit code 2. Every
 * zone then runs even when an earlier one fails; the exit code is 1 when any failed. A zone that is
 * still running after an hour stops everything.
 */
import { spawnSync } from "./lib/child-with-limit.mjs";

const DEFAULT_ZONES = ["Asia/Ho_Chi_Minh", "America/Los_Angeles"];

function usage(problem) {
  console.error(`${problem}\nUsage: test-unit-time-zones.mjs [--zones <zone>[,<zone>...] [--]] [vitest args...]\nNo tests ran.`);
  process.exit(2);
}

/** The zones to run and the arguments for Vitest, from a leading --zones list only. */
function parseArgs(args) {
  const isZonesFlag = (arg) => arg === "--zones" || arg.startsWith("--zones=");
  const first = args[0] ?? "";
  if (!isZonesFlag(first)) {
    if (args.some(isZonesFlag)) usage("--zones must come first.");
    return { zones: DEFAULT_ZONES, vitestArgs: args };
  }
  const list = first === "--zones" ? args[1] : first.slice("--zones=".length);
  const rest = args.slice(first === "--zones" ? 2 : 1);
  const zones = (list ?? "").split(",").map((zone) => zone.trim()).filter(Boolean);
  if (!zones.length || list.startsWith("-")) usage("--zones needs a comma-separated list of time zones.");
  // Vitest has no --zones option, so a second one is a mistake wherever it is, even after --.
  if (rest.some(isZonesFlag)) usage("Give --zones once, as the first argument, with every zone in its list.");
  return { zones, vitestArgs: rest[0] === "--" ? rest.slice(1) : rest };
}

const { zones, vitestArgs } = parseArgs(process.argv.slice(2));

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

const problems = zones.map(zoneProblem).filter(Boolean);
if (problems.length) {
  for (const problem of problems) console.error(problem);
  console.error("No tests ran.");
  process.exit(2);
}

const results = [];
for (const zone of zones) {
  const seen = offsets(zone);
  console.log(`\n=== unit tests with TZ=${zone} (UTC offset Jan/Jul, resolved zone: ${seen})`);
  const started = Date.now();
  const run = spawnSync("npx", ["vitest", "run", "--project", "unit", ...vitestArgs], {
    stdio: "inherit",
    env: { ...process.env, TZ: zone },
    timeout: 60 * 60_000,
  });
  results.push({ zone, status: run.status ?? 1, seconds: Math.round((Date.now() - started) / 1000) });
}

console.log("\nunit tests by time zone:");
for (const { zone, status, seconds } of results) {
  console.log(`  ${status === 0 ? "ok  " : "FAIL"} ${zone} (${seconds}s)`);
}
process.exit(results.every((result) => result.status === 0) ? 0 : 1);
