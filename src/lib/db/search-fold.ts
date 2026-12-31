import { desc, or, sql, type AnyColumn, type SQL } from "drizzle-orm";
import { foldSearchNeedle } from "@/lib/search-text";

/** The SQL name `foldForSearch` is registered under on the app's SQLite connection (`client.ts`). */
export const SEARCH_FOLD_SQL_FUNCTION = "signals_casefold";

/**
 * The stored text as `foldForSearch` gives it. A text of only ASCII, as most are, has as many bytes
 * as characters: SQLite's own `lower` folds it, which saves a call into JavaScript for each row.
 */
export const folded = (text: AnyColumn): SQL =>
  sql`CASE WHEN octet_length(${text}) = length(${text}) THEN lower(${text}) ELSE ${sql.raw(SEARCH_FOLD_SQL_FUNCTION)}(${text}) END`;

/** One of these columns has the needle in it. `instr` knows no wildcards: `%`, `_` and `\` are ordinary characters. */
export function hasNeedle(needle: string, ...columns: AnyColumn[]): SQL {
  return or(...columns.map((text) => sql`instr(${folded(text)}, ${needle}) > 0`))!;
}

/**
 * The rows whose whole name was searched for, in front of those that were added or changed last. "Lê"
 * is part of many names, and the fields that choose a contact or company show only the first 8 to 20 rows.
 */
export function exactNameFirst(search: string | undefined, name: AnyColumn): SQL[] {
  const needle = foldSearchNeedle(search ?? "");
  return needle === null ? [] : [desc(sql`trim(${folded(name)}) = ${needle}`)];
}

/** The condition of a list's `search`: none for a blank one, and `match` gets the folded needle. */
export function searchConditions(search: string | undefined, match: (needle: string) => SQL): SQL[] {
  if (!search?.trim()) return [];
  const needle = foldSearchNeedle(search);
  return [needle === null ? sql`0` : match(needle)];
}
