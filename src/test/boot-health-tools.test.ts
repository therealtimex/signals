import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { spawnSync } from "../../scripts/lib/child-with-limit.mjs";

const roots: string[] = [];
function fixture() {
  const root = mkdtempSync(join(process.env.SIGNALS_DATA_DIR!, "boot-tools-"));
  roots.push(root);
  const run = join(root, "run");
  const data = join(run, "data");
  mkdirSync(data, { recursive: true });
  return { root, run, data };
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("refuses a data directory whose real path is outside the run", () => {
  const { root, run } = fixture();
  const link = join(run, "alias");
  symlinkSync(root, link, "dir");
  const result = spawnSync(process.execPath, [resolve("src/test/boot-health-big-fixture.cjs")], {
    encoding: "utf8", env: { NODE_ENV: "test", TESTFARM: "1", TESTFARM_RUN_DIR: run, SIGNALS_DATA_DIR: link },
  });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("Boot tooling requires a test-farm data directory");
});

it.each(["done", "failed"])("isolates benchmark credentials and reports %s", state => {
  const { run, data } = fixture();
  const hostSettings = {
    RTX_APP_ID: "test",
    RTX_FUTURE_KEY: "test",
    REALTIMEX_CALENDAR_SUBMISSION_BASE_URL: "https://calendar.invalid",
    REALTIMEX_CALENDAR_SUBMISSION_TOKEN: "synthetic-token",
    UNRELATED_PARENT_SETTING: "parent-only",
  };
  const bin = join(run, "node_modules/next/dist/bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "next"), `
    const http = require("node:http");
    const inherited = ${JSON.stringify(Object.keys(hostSettings))}.filter(key => key in process.env);
    console.log("[boot-maintenance] inherited parent keys=" + inherited.join(","));
    setTimeout(() => console.log("[boot-maintenance] total: 1 ms; state=" + ${JSON.stringify(state)}), 300);
    http.createServer((req, res) => res.end(JSON.stringify({bootMaintenance:{state:${JSON.stringify(state)},currentStep:null}})))
      .listen(Number(process.argv.at(-1)), "127.0.0.1");
  `);
  const result = spawnSync(process.execPath, [resolve("src/test/boot-health-benchmark.cjs")], {
    cwd: run, encoding: "utf8",
    env: { NODE_ENV: "test", TESTFARM: "1", TESTFARM_RUN_DIR: run, SIGNALS_DATA_DIR: data, ...hostSettings },
  });
  expect(result.error).toBeUndefined();
  expect(result.stdout).toContain("final_state=" + state);
  expect(result.stdout.split(/\r?\n/)).toContain("[boot-maintenance] inherited parent keys=");
  // Printed well after the final state was served: the benchmark waits for the line itself.
  expect(result.stdout).toContain("[boot-maintenance] total: 1 ms; state=" + state);
  expect(result.status).toBe(state === "failed" ? 1 : 0);
});
