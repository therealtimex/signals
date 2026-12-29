import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  findUnmarkedDropTables,
  SHIPPED_DROP_TABLE_MIGRATIONS,
} from "../../../scripts/check-migration-drop-table.mjs";
import { execFileSync } from "../../../scripts/lib/child-with-limit.mjs";

const SCRIPT = fileURLToPath(new URL("../../../scripts/check-migration-drop-table.mjs", import.meta.url));
const MIGRATIONS = fileURLToPath(new URL("./migrations", import.meta.url));
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function folder(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "signals-drop-table-guard-"));
  dirs.push(dir);
  for (const [name, sql] of Object.entries(files)) writeFileSync(join(dir, name), sql);
  return dir;
}

const REBUILD = [
  "PRAGMA foreign_keys=OFF;--> statement-breakpoint",
  "CREATE TABLE `__new_contacts` (`id` text PRIMARY KEY NOT NULL);--> statement-breakpoint",
  'INSERT INTO `__new_contacts`("id") SELECT "id" FROM `contacts`;--> statement-breakpoint',
  "DROP TABLE `contacts`;--> statement-breakpoint",
  "ALTER TABLE `__new_contacts` RENAME TO `contacts`;--> statement-breakpoint",
  "PRAGMA foreign_keys=ON;",
].join("\n");

describe("check-migration-drop-table", () => {
  it("passes the repository's migrations: 0021 is the only table drop, and it is listed as shipped", () => {
    expect(findUnmarkedDropTables(MIGRATIONS)).toEqual([]);
    expect(Object.keys(SHIPPED_DROP_TABLE_MIGRATIONS)).toEqual(["0021_drop_media_legacy_columns.sql"]);
  });

  it("fails on a new drizzle-style table rebuild without a marker, and the script exits 1", () => {
    const dir = folder({ "0042_rebuild_contacts.sql": REBUILD, "0043_add_index.sql": "CREATE INDEX `x` ON `contacts` (`id`);" });
    expect(findUnmarkedDropTables(dir)).toEqual(["0042_rebuild_contacts.sql"]);
    expect(() => execFileSync(process.execPath, [SCRIPT, dir], { stdio: "pipe" })).toThrow(
      expect.objectContaining({ status: 1, message: expect.stringMatching(/0042_rebuild_contacts\.sql/) }),
    );
  });

  it("accepts a drop with a marker that gives a reason, with any spacing", () => {
    const marked = `-- signals-migration: drop-table-safe no table references contacts_staging\n${REBUILD}`;
    const lower = `--signals-migration:   drop-table-safe   runMigrations runs with foreign keys off\n${REBUILD.toLowerCase()}`;
    expect(findUnmarkedDropTables(folder({ "0042_a.sql": marked, "0043_b.sql": lower }))).toEqual([]);
    expect(execFileSync(process.execPath, [SCRIPT, folder({ "0042_a.sql": marked })], { encoding: "utf8" })).toContain("OK");
  });

  it("rejects a marker without a reason", () => {
    const bare = `-- signals-migration: drop-table-safe\n${REBUILD}`;
    const short = `-- signals-migration: drop-table-safe ok\n${REBUILD}`;
    expect(findUnmarkedDropTables(folder({ "0042_a.sql": bare, "0043_b.sql": short }))).toEqual(["0042_a.sql", "0043_b.sql"]);
  });

  it("fails on a DROP TABLE next to comments that hold an apostrophe, or strings that hold comment markers", () => {
    const dir = folder({
      "0042_line_comment.sql": "-- this table isn't needed any more\nDROP TABLE `contacts`;\n-- it's gone",
      "0043_block_comment.sql": "/* don't */ CREATE TABLE a (b text);\nDROP TABLE `contacts`;\n-- that's it",
      "0044_string_dashes.sql": "INSERT INTO `notes` (`body`) VALUES ('a -- b');\nDROP TABLE `contacts`;",
      "0045_string_block.sql": "INSERT INTO `notes` (`body`) VALUES ('/* not a comment');\nDROP TABLE `contacts`;",
    });
    expect(findUnmarkedDropTables(dir)).toEqual([
      "0042_line_comment.sql",
      "0043_block_comment.sql",
      "0044_string_dashes.sql",
      "0045_string_block.sql",
    ]);
  });

  it("fails on a DROP TABLE after a quoted identifier that holds an apostrophe or a comment marker", () => {
    const dir = folder({
      // Each file closes, after the DROP TABLE, what the identifier would open, so a reader that
      // doesn't skip identifiers reads the DROP TABLE as part of a string or comment.
      "0042_backtick_apostrophe.sql": "ALTER TABLE `people` RENAME COLUMN `o'brien` TO `ob`;\nDROP TABLE `contacts`;\nINSERT INTO `notes` (`body`) VALUES ('done');",
      "0043_double_quote_apostrophe.sql": 'ALTER TABLE "people" RENAME COLUMN "o\'brien" TO "ob";\nDROP TABLE "contacts";\nINSERT INTO "notes" ("body") VALUES (\'done\');',
      "0044_backtick_dashes.sql": "ALTER TABLE `a--b` ADD `c` text; DROP TABLE `contacts`;",
      "0045_double_quote_block.sql": 'ALTER TABLE "a/*b" ADD "c" text;\nDROP TABLE "contacts";\n/* done */',
      // SQLite also accepts [square-bracket] identifiers, which have no escape: the first ] ends one.
      "0046_bracket_apostrophe.sql": "CREATE TABLE [o'brien] (id integer);\nDROP TABLE t;\nSELECT 'done';",
      "0047_bracket_dashes.sql": "CREATE TABLE [a--b] (id integer); DROP TABLE t;",
    });
    expect(findUnmarkedDropTables(dir)).toEqual([
      "0042_backtick_apostrophe.sql",
      "0043_double_quote_apostrophe.sql",
      "0044_backtick_dashes.sql",
      "0045_double_quote_block.sql",
      "0046_bracket_apostrophe.sql",
      "0047_bracket_dashes.sql",
    ]);
  });

  it("reads the marker only from a comment on its own line, not from a string or after a statement", () => {
    const inString = `INSERT INTO \`notes\` (\`body\`) VALUES ('\n-- signals-migration: drop-table-safe copied from a note\n');\n${REBUILD}`;
    const trailing = `${REBUILD} -- signals-migration: drop-table-safe written after the statement`;
    expect(findUnmarkedDropTables(folder({ "0042_a.sql": inString, "0043_b.sql": trailing }))).toEqual([
      "0042_a.sql",
      "0043_b.sql",
    ]);
  });

  it("ignores DROP TABLE in comments and strings, and other drops", () => {
    const dir = folder({
      "0042_comment.sql": "-- we never DROP TABLE here\nALTER TABLE `contacts` ADD `x` text;",
      "0043_string.sql": "INSERT INTO `notes` (`body`) VALUES ('DROP TABLE contacts');",
      "0044_index.sql": "DROP INDEX `idx_x`;\nALTER TABLE `contacts` DROP COLUMN `x`;",
      "0045_identifier.sql": 'CREATE TABLE `drop table log` (`id` text);\nCREATE TABLE "drop table audit" ("id" text);',
      "0046_bracket_identifier.sql": "CREATE TABLE [drop table archive] (id integer);",
    });
    expect(findUnmarkedDropTables(dir)).toEqual([]);
  });
});
