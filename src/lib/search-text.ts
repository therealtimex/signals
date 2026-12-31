// Also for the browser: nothing here may import database code.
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
