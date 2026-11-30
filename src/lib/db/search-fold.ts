/**
 * İ (U+0130, NFC also composes I + U+0307 to it). Its Unicode lower case is i + U+0307, so
 * "istanbul" never matched "İstanbul"; it folds to a plain i instead. The dotless ı is unchanged.
 */
const DOTTED_CAPITAL_I = /\u0130/g;
/** i + U+0307, what `"İ".toLowerCase()` gives, so text another tool lowercased folds the same. */
const I_WITH_COMBINING_DOT = /i\u0307/g;
/** The ʻokina (U+02BB), dropped so "hawaii" finds "Hawaiʻi". */
const OKINA = /\u02bb/g;

/**
 * Case-insensitive search beyond ASCII. SQLite's own `LIKE` folds only A-Z, so `Café` never
 * matched `CAFÉ`, nor `Đinh` `đinh`. Both sides of a search go through this fold instead: NFC, so
 * decomposed input (common from macOS) matches stored precomposed text, then the Unicode lower-case
 * mapping. That is simple case mapping, not full case folding: `ß` does not match `SS`. Two
 * exceptions: İ folds to i, and the ʻokina is dropped.
 *
 * Used by the niche search (`listNiches`: `query_niches.search` and the niches list) and the event
 * search (`listEvents`: `query_events.search` and the events list), on the needle through
 * `foldSearchNeedle` and, through the `signals_casefold` SQL function, on the stored text.
 */
export function foldForSearch(value: string): string {
  return value
    .normalize("NFC")
    .replace(DOTTED_CAPITAL_I, "i")
    .toLowerCase()
    .replace(I_WITH_COMBINING_DOT, "i")
    .replace(OKINA, "");
}

/**
 * The folded needle for a non-blank search, or `null` when folding leaves only spaces, as it does
 * for a search of only ʻokina. The caller then matches nothing: a `%%` pattern would match every row.
 */
export function foldSearchNeedle(search: string): string | null {
  const folded = foldForSearch(search);
  return folded.trim() ? folded : null;
}

/** The SQL name `foldForSearch` is registered under on the app's SQLite connection (`client.ts`). */
export const SEARCH_FOLD_SQL_FUNCTION = "signals_casefold";
