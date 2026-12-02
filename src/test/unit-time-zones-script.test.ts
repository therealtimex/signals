import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

// Runs scripts/test-unit-time-zones.mjs with a fake `npx` first on PATH, so no real Vitest starts:
// each "run" prints the TZ it got and its arguments, one per line.
const script = path.resolve("scripts/test-unit-time-zones.mjs");
const fakeBin = mkdtempSync(path.join(tmpdir(), "signals-fake-npx-"));
writeFileSync(
  path.join(fakeBin, "npx"),
  '#!/bin/sh\necho "RUN TZ=$TZ"\nfor a in "$@"; do echo "ARG $a"; done\n',
);
chmodSync(path.join(fakeBin, "npx"), 0o755);
afterAll(() => rmSync(fakeBin, { recursive: true, force: true }));

function runScript(args: string[]) {
  const result = spawnSync(process.execPath, [script, ...args], {
    env: { ...process.env, PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ""}` },
    encoding: "utf8",
    timeout: 60_000,
  });
  const runs = result.stdout
    .split("RUN TZ=")
    .slice(1)
    .map((chunk) => {
      const lines = chunk.split("\n");
      return {
        tz: lines[0],
        args: lines.filter((line) => line.startsWith("ARG ")).map((line) => line.slice(4)),
      };
    });
  return { status: result.status, stderr: result.stderr, runs };
}

describe.skipIf(process.platform === "win32")("test:time-zones zone check", () => {
  it.each(["Etc/Unknown", "America/Nowhere"])(
    "refuses %s before any test runs, instead of running in UTC",
    (zone) => {
      const { status, stderr, runs } = runScript([zone]);
      expect(runs).toEqual([]);
      expect(status).toBe(2);
      expect(stderr).toContain(zone);
      expect(stderr).toContain("No tests ran.");
    },
  );

  it("refuses the whole run when one of several zones is unknown", () => {
    const { status, runs } = runScript(["America/Los_Angeles", "Etc/Unknown"]);
    expect(runs).toEqual([]);
    expect(status).toBe(2);
  });

  it("runs a known zone with TZ set to it", () => {
    const { status, runs } = runScript(["America/Los_Angeles"]);
    expect(status).toBe(0);
    expect(runs).toEqual([{ tz: "America/Los_Angeles", args: ["vitest", "run", "--project", "unit"] }]);
  });
});
