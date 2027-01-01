import { desc, or, sql, type AnyColumn, type SQL } from "drizzle-orm";
import { foldLatinLetters } from "@/lib/contacts/dedupe/normalize";

/** The ʻokina (U+02BB), dropped so "hawaii" finds "Hawaiʻi". It is a letter, not an accent. */
const OKINA = /\u02bb/g;
/** Lower case writes a Σ at the end of a word in another way, so a part of the word wouldn't be found in the whole. */
const FINAL_SIGMA = /ς/g;

/**
 * What the searches of the lists compare: contacts, companies, launches, niches and events. Both
 * sides go through it, so upper and lower case and accents don't count: "nguyen" finds "NGUYỄN",
 * and the other way round. The letters are those of the name keys (`foldLatinLetters`: Đ → d,
 * ø → o, ß → ss, ı and İ → i, full-width forms as the ordinary ones).
 *
 * That fold leaves texts in parts (NFKD) and drops only the marks from U+0300 to U+036F, also those
 * of й and ё. The rest is composed again: otherwise the Hangul syllable 가 would be found in 각, and
 * the Japanese き in ぎ.
 */
export function foldForSearch(value: string): string {
  return foldLatinLetters(value).replace(OKINA, "").replace(FINAL_SIGMA, "σ").normalize("NFC");
}

/**
 * The folded needle for a non-blank search, without spaces outside, or `null` when folding leaves
 * nothing, as it does for a search of only accents. The caller then matches nothing, not every row.
 */
export function foldSearchNeedle(search: string): string | null {
  // Trimmed after the fold, which turns some signs, such as a lone ´, into a space with an accent.
  return foldForSearch(search).trim() || null;
}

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
