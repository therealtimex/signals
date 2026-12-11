import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, expect, it } from "vitest";
import { runMigrationsThrough } from "@/test/migration-chain";

const roots: string[] = [];
function fixture() {
  const work = mkdtempSync(join(tmpdir(), "signals-upgrade-"));
  roots.push(work);
  const data = join(work, "data");
  mkdirSync(data);
  return { run: (idx: number) => runMigrationsThrough(data, work, idx), backups: join(data, "backups"), db: join(data, "data.db") };
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("skips snapshots for initial creation and current databases", () => {
  const f = fixture();
  f.run(0);
  expect(readdirSync(dirname(f.db))).toEqual(["data.db"]);
  f.run(0);
  expect(readdirSync(dirname(f.db))).toEqual(["data.db"]);
});

it("publishes a readable pre-upgrade snapshot and retains the latest three", () => {
  const f = fixture();
  f.run(0);
  for (let idx = 1; idx <= 4; idx++) f.run(idx);
  const files = readdirSync(f.backups).sort();
  expect(files).toHaveLength(3);
  const counts = files.map(file => {
    const copy = new Database(join(f.backups, file), { readonly: true });
    try {
      expect(copy.pragma("integrity_check", { simple: true })).toBe("ok");
      return copy.prepare("SELECT count(*) FROM __drizzle_migrations").pluck().get();
    } finally {
      copy.close();
    }
  });
  expect(counts.sort()).toEqual([2, 3, 4]);
});

it("aborts before migration when the backup cannot be published", () => {
  const f = fixture();
  f.run(0);
  writeFileSync(f.backups, "occupied");
  expect(() => f.run(1)).toThrow();
  const db = new Database(f.db, { readonly: true });
  try {
    expect(db.prepare("SELECT count(*) FROM __drizzle_migrations").pluck().get()).toBe(1);
  } finally {
    db.close();
  }
});

it("includes committed writes still in the WAL", () => {
  const f = fixture();
  f.run(0);
  const writer = new Database(f.db);
  try {
    writer.pragma("wal_autocheckpoint = 0");
    writer.exec("CREATE TABLE trial_marker (value TEXT); INSERT INTO trial_marker VALUES ('committed')");
    f.run(1);
    const snapshot = new Database(join(f.backups, readdirSync(f.backups)[0]), { readonly: true });
    try {
      expect(snapshot.prepare("SELECT value FROM trial_marker").pluck().get()).toBe("committed");
    } finally {
      snapshot.close();
    }
  } finally {
    writer.close();
  }
});
