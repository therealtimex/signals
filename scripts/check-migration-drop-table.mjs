#!/usr/bin/env node
// Fails on a migration that drops a table, unless it carries a marker saying why that is safe.
//
// Dropping a parent table with foreign keys ON runs an implicit DELETE, which cascades to every
// ON DELETE CASCADE child. drizzle runs all pending migrations in one transaction, where a
// migration's own `PRAGMA foreign_keys=OFF` does nothing, so drizzle-kit's table rebuild
// (`__new_<table>`, copy, DROP TABLE, rename) in 0021 deletes media_assets' children on a database
// that has any.
//
// A new migration with DROP TABLE must carry, in a SQL comment on its own line:
//   -- signals-migration: drop-table-safe <why: e.g. no table references it, or runMigrations
//      runs with foreign keys off and the upgrade test covers this table's children>
// migration-upgrade-safety.test.ts still upgrades a seeded copy through every migration.
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Shipped migrations that drop a table, each with why it stays. */
export const SHIPPED_DROP_TABLE_MIGRATIONS = {
  "0021_drop_media_legacy_columns.sql":
    "Shipped in v0.1.10, the first Signals release, together with 0020, which creates media_attachments, so no released database had attachments for its cascade to delete. runMigrations now migrates with foreign keys off, and the upgrade test shows it keeps every row of a database that has them.",
};

export const DROP_TABLE_MARKER = /^[ \t]*--[ \t]*signals-migration:[ \t]*drop-table-safe[ \t]+(\S[^\n]{9,})$/m;

/**
 * Strings, the three identifier quotings SQLite accepts (double quotes, backticks and square
 * brackets, which have no escape: the first `]` ends one), and `--` and `/* *\/` comments.
 */
const QUOTED_OR_COMMENT = /'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?\*\//g;

/**
 * Splits SQL into its statements, with every string, quoted identifier and comment removed, and
 * the `--` comments that stand on their own line. One left-to-right pass, so whichever starts
 * first wins: an apostrophe inside a comment or an identifier doesn't open a string, `--` inside a
 * string or an identifier doesn't open a comment, and a marker inside a string isn't a comment.
 */
function scan(sql) {
  const lineComments = [];
  const statements = sql.replace(QUOTED_OR_COMMENT, (token, offset) => {
    const lineStart = sql.lastIndexOf("\n", offset - 1) + 1;
    if (token.startsWith("--") && /^[ \t]*$/.test(sql.slice(lineStart, offset))) lineComments.push(token);
    return " ";
  });
  return { statements, lineComments: lineComments.join("\n") };
}

/** The migration files in `dir` that drop a table without being shipped or marked safe. */
export function findUnmarkedDropTables(dir) {
  const problems = [];
  for (const file of readdirSync(dir).filter((name) => name.endsWith(".sql")).sort()) {
    const { statements, lineComments } = scan(readFileSync(join(dir, file), "utf8"));
    if (!/\bDROP\s+TABLE\b/i.test(statements)) continue;
    if (Object.hasOwn(SHIPPED_DROP_TABLE_MIGRATIONS, file)) continue;
    if (DROP_TABLE_MARKER.test(lineComments)) continue;
    problems.push(file);
  }
  return problems;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const dir = resolve(process.argv[2] ?? "src/lib/db/migrations");
  const problems = findUnmarkedDropTables(dir);
  if (problems.length > 0) {
    console.error(
      `check-migration-drop-table: ${problems.join(", ")} drop(s) a table without a safety marker.\n` +
        "With foreign keys on, DROP TABLE deletes every ON DELETE CASCADE child row (see 0021).\n" +
        "Add `-- signals-migration: drop-table-safe <why it is safe>` to the migration, after checking its children survive.",
    );
    process.exit(1);
  }
  console.log(`check-migration-drop-table: OK (${dir})`);
}
