/**
 * Case-insensitive search beyond ASCII. SQLite's own `LIKE` folds only A-Z, so `Café` never
 * matched `CAFÉ`, nor `Đinh` `đinh`. Both sides of a search go through this fold instead: NFC, so
 * decomposed input (common from macOS) matches stored precomposed text, then the Unicode lower-case
 * mapping. That is simple case mapping, not full case folding: `ß` does not match `SS`.
 */
export function foldForSearch(value: string): string {
  return value.normalize("NFC").toLowerCase();
}

/** The SQL name `foldForSearch` is registered under on the app's SQLite connection (`client.ts`). */
export const SEARCH_FOLD_SQL_FUNCTION = "signals_casefold";
