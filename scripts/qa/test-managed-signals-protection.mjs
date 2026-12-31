#!/usr/bin/env node
// #706: synthetic databases only; prove restore cannot overwrite plugin-owned rows.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "../lib/child-with-limit.mjs";
const scriptDir = dirname(fileURLToPath(import.meta.url));
const root = mkdtempSync(join(tmpdir(), "signals-managed-protection-"));
try {
  const db = join(root, "realtimex.db");
  execFileSync("sqlite3", [db, `CREATE TABLE local_apps (
    id TEXT PRIMARY KEY, display_name TEXT, name TEXT, description TEXT, app_type TEXT,
    config TEXT, metadata TEXT, enabled INTEGER, status TEXT, is_configured INTEGER,
    createdAt TEXT, updatedAt TEXT);
    INSERT INTO local_apps (id, display_name, metadata) VALUES
    ('b74ecb1d-f174-5832-b8bb-d0fecd88302a', 'Signals', '{"managed_by":"plugin"}');`]);
  const before = execFileSync("sqlite3", [db, "select * from local_apps;"], { encoding: "utf8" });
  const result = spawnSync(process.execPath,
    [join(scriptDir, "provision-signals-local-app.mjs"), "--restore-canonical", "--db", db],
    { encoding: "utf8", env: { ...process.env, REALTIMEX_RUNTIME: "dev" } });
  assert.notEqual(result.status, 0, "restore must refuse the managed Signals row");
  assert.match(result.stderr, /Error: Refusing legacy restore in a database containing the managed Signals row or a plugin-managed target\./);
  assert.equal(execFileSync("sqlite3", [db, "select * from local_apps;"], { encoding: "utf8" }), before);
  // Inject protected state immediately before the write, using only synthetic databases.
  const realSqlite = execFileSync("which", ["sqlite3"], { encoding: "utf8" }).trim();
  const wrapperDir = join(root, "bin");
  mkdirSync(wrapperDir);
  const wrapper = join(wrapperDir, "sqlite3");
  writeFileSync(wrapper, `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const sql = args.at(-1) || "";
const marker = process.env.RESTORE_RACE_MARKER;
if (/\\b(?:UPDATE|INSERT INTO) local_apps\\b/i.test(sql) && !existsSync(marker)) {
  const mutation = process.env.RESTORE_RACE_MODE === "managed"
    ? "INSERT INTO local_apps (id, display_name, metadata) VALUES ('b74ecb1d-f174-5832-b8bb-d0fecd88302a', 'Managed sentinel', '{}');"
    : "INSERT INTO local_apps (id, display_name, metadata) VALUES ('47e45f71-3279-42f5-8e95-731de01b6eae', 'Plugin sentinel', '{\\"managed_by\\":\\"plugin\\"}') ON CONFLICT(id) DO UPDATE SET display_name='Plugin sentinel', metadata=excluded.metadata;";
  const injected = spawnSync(process.env.RESTORE_REAL_SQLITE, [process.env.RESTORE_RACE_DB, mutation], { stdio: "inherit" });
  if (injected.status !== 0) process.exit(injected.status ?? 1);
  writeFileSync(marker, sql);
}
const result = spawnSync(process.env.RESTORE_REAL_SQLITE, args, { stdio: "inherit" });
process.exit(result.status ?? 1);
`);
  chmodSync(wrapper, 0o755);
  const schema = "CREATE TABLE local_apps (id TEXT PRIMARY KEY, display_name TEXT, name TEXT, description TEXT, app_type TEXT, config TEXT, metadata TEXT, enabled INTEGER, status TEXT, is_configured INTEGER, createdAt TEXT, updatedAt TEXT);";
  for (const mode of ["managed", "plugin"]) {
    for (const existing of [true, false]) {
      const raceDb = join(root, `race-${mode}-${existing}.db`);
      const marker = join(root, `race-${mode}-${existing}.sql`);
      execFileSync(realSqlite, [raceDb, schema + (existing
        ? "INSERT INTO local_apps (id, display_name, metadata) VALUES ('47e45f71-3279-42f5-8e95-731de01b6eae', 'Legacy sentinel', '{}');" : "")]);
      const raced = spawnSync(process.execPath,
        [join(scriptDir, "provision-signals-local-app.mjs"), "--restore-canonical", "--db", raceDb],
        { encoding: "utf8", env: { ...process.env, REALTIMEX_RUNTIME: "dev",
          PATH: `${wrapperDir}${delimiter}${process.env.PATH}`,
          RESTORE_REAL_SQLITE: realSqlite, RESTORE_RACE_DB: raceDb,
          RESTORE_RACE_MODE: mode, RESTORE_RACE_MARKER: marker } });
      assert.ok(existsSync(marker), "protection was injected immediately before the SQLite write");
      assert.notEqual(raced.status, 0, `write-time ${mode} protection must refuse restore (existing=${existing})`);
      assert.match(raced.stderr, /Error: Refusing legacy restore in a database containing the managed Signals row or a plugin-managed target\./);
      const rows = JSON.parse(execFileSync(realSqlite, ["-json", raceDb,
        "SELECT id, display_name, config, metadata FROM local_apps ORDER BY id;"], { encoding: "utf8" }));
      if (mode === "plugin") {
        assert.equal(rows.length, 1);
        assert.equal(rows[0].display_name, "Plugin sentinel");
        assert.equal(JSON.parse(rows[0].metadata).managed_by, "plugin");
        assert.equal(rows[0].config, null);
      } else {
        assert.equal(rows.length, existing ? 2 : 1);
        assert.equal(rows.find((row) => row.id === "b74ecb1d-f174-5832-b8bb-d0fecd88302a").display_name, "Managed sentinel");
        if (existing) assert.equal(rows.find((row) => row.id !== "b74ecb1d-f174-5832-b8bb-d0fecd88302a").display_name, "Legacy sentinel");
      }
      assert.match(readFileSync(marker, "utf8"), /BEGIN IMMEDIATE;/);
    }
  }
  console.log("managed Signals restore protection: 5 passed (including 4 write-time races)");
} finally {
  rmSync(root, { recursive: true, force: true });
}
