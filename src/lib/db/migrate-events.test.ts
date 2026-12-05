import { copyFileSync, cpSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterAll, describe, expect, it } from "vitest";

// #564: 0041 is additive. A database at 0040 with data in it takes 0041 with every existing table's
// row count unchanged and a new, empty `events` table.

const MIGRATIONS_DIR = fileURLToPath(new URL("./migrations", import.meta.url));
const work = mkdtempSync(join(tmpdir(), "signals-migrate-0041-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

/** The migration folder as it was at 0040: 0041's SQL, snapshot and journal entry removed. */
function migrationsUpTo(maximum: number): string {
  const dir = join(work, `migrations-${maximum}`);
  cpSync(MIGRATIONS_DIR, dir, { recursive: true });
  if (maximum === 40) unlinkSync(join(dir, "0041_events.sql"));
  if (maximum === 40) unlinkSync(join(dir, "meta", "0041_snapshot.json"));
  const journalPath = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: { idx: number }[] };
  journal.entries = journal.entries.filter((entry) => entry.idx <= maximum);
  writeFileSync(journalPath, JSON.stringify(journal, null, 2));
  return dir;
}

function rowCounts(sqlite: Database.Database): Record<string, number> {
  const tables = sqlite
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
    .all() as { name: string }[];
  return Object.fromEntries(
    tables.map(({ name }) => [name, (sqlite.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get() as { n: number }).n]),
  );
}

describe("0041 events migration", () => {
  it("applies to a copy of a seeded 0040 database without changing any existing row count", () => {
    const seededPath = join(work, "seeded-0040.db");
    const seeded = new Database(seededPath);
    seeded.pragma("foreign_keys = ON");
    migrate(drizzle(seeded), { migrationsFolder: migrationsUpTo(40) });
    expect(rowCounts(seeded)).not.toHaveProperty("events");
    seeded.exec(`
      INSERT INTO contacts (id, name) VALUES ('c1', 'Ann'), ('c2', 'Đinh Văn An'), ('c3', 'Bob');
      INSERT INTO orgs (id, name, source) VALUES ('o1', 'Acme', 'test'), ('o2', 'Beta', 'test');
      INSERT INTO contact_employments (id, contact_id, org_id, is_current, source) VALUES ('e1', 'c1', 'o1', 1, 'test');
      INSERT INTO niches (id, name, slug) VALUES ('n1', 'HackwithBay 4.0', 'hackwithbay-4-0');
      INSERT INTO goals (id, name, goal_type, target_value, current_value, unit)
        VALUES ('g1', 'Meet the cohort', 'lead_generation', 10, 0, 'meetings');
      INSERT INTO graph_edges (id, src_type, src_id, dst_type, dst_id, edge_type) VALUES
        ('ge1', 'contact', 'c1', 'niche', 'n1', 'belongs_to_niche'),
        ('ge2', 'contact', 'c2', 'niche', 'n1', 'belongs_to_niche'),
        ('ge3', 'goal', 'g1', 'niche', 'n1', 'targets'),
        ('ge4', 'contact', 'c1', 'org', 'o1', 'works_at');
    `);
    seeded.close();

    const copyPath = join(work, "copy-of-0040.db");
    copyFileSync(seededPath, copyPath);
    const copy = new Database(copyPath);
    copy.pragma("foreign_keys = ON");
    const before = rowCounts(copy);
    expect(before).toMatchObject({ contacts: 3, orgs: 2, graph_edges: 4, niches: 1, goals: 1, contact_employments: 1 });

    migrate(drizzle(copy), { migrationsFolder: migrationsUpTo(41) });
    const after = rowCounts(copy);

    // Printed for the gate log: every table's count before and after.
    console.log(`0041 row counts ${JSON.stringify({ before, after })}`);
    const { events: eventCount, __drizzle_migrations: migrationsAfter, ...rest } = after;
    const { __drizzle_migrations: migrationsBefore, ...restBefore } = before;
    expect(eventCount).toBe(0);
    expect(migrationsAfter).toBe(migrationsBefore + 1);
    expect(rest).toEqual(restBefore);

    // The new table works with the graph: an event node and a role edge into it.
    copy.exec(`
      INSERT INTO events (id, name, source_url) VALUES ('ev1', 'HackwithBay 4.0', 'https://lu.ma/hwb4');
      INSERT INTO graph_edges (id, src_type, src_id, dst_type, dst_id, edge_type)
        VALUES ('ge5', 'contact', 'c1', 'event', 'ev1', 'attended');
    `);
    expect(() => copy.exec(`INSERT INTO events (id, name, source_url) VALUES ('ev2', 'Dup', 'https://lu.ma/hwb4')`)).toThrow(
      /UNIQUE/,
    );
    copy.exec(`INSERT INTO events (id, name) VALUES ('ev3', 'No URL'), ('ev4', 'No URL either')`);
    expect(copy.prepare(`SELECT status, scope, metadata FROM events WHERE id = 'ev3'`).get()).toEqual({
      status: "active",
      scope: "shared",
      metadata: "{}",
    });
    copy.close();
  });
});
