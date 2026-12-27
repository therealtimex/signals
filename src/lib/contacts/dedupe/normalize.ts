/**
 * Normalization keys for duplicate detection (#209).
 *
 * These are machine dedupe keys only — never persist them or show them to users.
 * `normalizeChannelValue` already owns email/handle normalization for storage, so
 * this module reuses it rather than inventing a second email key.
 */

import { orgDedupeKey } from "@/lib/db/backfills/org-names";

const HONORIFICS = new Set(["mr", "mrs", "ms", "miss", "dr", "prof", "sir", "rev"]);
const SUFFIXES = new Set(["jr", "sr", "ii", "iii", "iv", "phd", "md", "mba", "esq"]);

/**
 * Strip diacritics, punctuation, honorifics, and suffixes; collapse whitespace. The Latin letters
 * NFKD leaves whole fold first (`foldLatinLetters`: Đ → d, ø → o, ...), so "Đinh Văn An" keys as
 * "dinh van an" rather than losing its first letter. Any other letter outside a-z is dropped.
 */
export function normalizePersonName(raw: string | null | undefined): string {
  if (!raw) return "";
  const folded = foldLatinLetters(raw)
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!folded) return "";

  const tokens = folded
    .split(" ")
    .filter((token, index, all) => {
      if (index === 0 && HONORIFICS.has(token)) return false;
      if (index === all.length - 1 && all.length > 1 && SUFFIXES.has(token)) return false;
      return token.length > 0;
    });

  return tokens.join(" ");
}

/**
 * Latin letters that NFKD leaves whole, so stripping combining marks doesn't reach them and the
 * a-z filter would drop them: "Đinh" would become "inh", not "dinh". Keys are lower
 * case (the input is lowercased first, so Đ, Ə, Ħ ... fold too), and a letter NFKD splits into
 * one of these plus a mark (ǽ, ǿ, ǯ) folds once the mark is stripped.
 *
 * It covers the letters of living Latin orthographies, which is where names come from, and the
 * stroked or hooked forms of a plain letter. Left whole, on purpose: the phonetic letters (small
 * capitals, turned and modifier letters), the medievalist and Americanist letters of Latin
 * Extended-D and -E, clicks (ǀ ǁ ǂ ǃ), the glottal stops (ʔ ɂ) and the tone letters (ƨ ƽ ƅ).
 * A name holding one of those keys exactly, rather than losing the letter (see
 * `exactPersonNameKey`).
 */
const UNDECOMPOSED_LATIN: Record<string, string> = {
  // Western and Northern European.
  ð: "d", đ: "d", ł: "l", ø: "o", ı: "i", ß: "ss", æ: "ae", œ: "oe", þ: "th", ƿ: "w",
  // Azerbaijani (Əli Həsənov → Ali Hasanov); Pan-Nigerian ǝ.
  ə: "a", ǝ: "e",
  // Maltese, Sámi, Greenlandic.
  ħ: "h", ŧ: "t", ŋ: "ng", ǥ: "g", ʒ: "z", ĸ: "q",
  // The African reference alphabet: Ewe, Akan, Hausa, Fula, Lingala, Wolof, Bambara, ...
  ɛ: "e", ɔ: "o", ɓ: "b", ɗ: "d", ɖ: "d", ƙ: "k", ƴ: "y", ƒ: "f", ɣ: "g", ʋ: "v", ɲ: "ny",
  ɨ: "i", ʉ: "u", ʃ: "sh", ɩ: "i", ʊ: "u", ɑ: "a", ɡ: "g", ɠ: "g", ƭ: "t", ƈ: "c", ƥ: "p",
  // Uyghur and older Turkic Latin; Tatar ɵ.
  ƣ: "gh", ɵ: "o",
  // A plain letter with a stroke, bar, hook or curl.
  ƀ: "b", ƃ: "b", ƌ: "d", ȡ: "d", ɇ: "e", ɉ: "j", ȷ: "j", ȴ: "l", ƚ: "l", ɫ: "l", ɬ: "l",
  ȵ: "n", ƞ: "n", ɳ: "n", ɋ: "q", ɍ: "r", ɽ: "r", ɾ: "r", ȶ: "t", ʈ: "t", ⱦ: "t", ɏ: "y",
  ƶ: "z", ȥ: "z", ʐ: "z", ɀ: "z", ⱥ: "a", ȼ: "c", ȿ: "s", ʂ: "s", ẜ: "s", ẝ: "s", ɦ: "h",
  ɱ: "m", ƕ: "hv", ȣ: "ou", ỻ: "ll", ỿ: "y",
};
const UNDECOMPOSED_LATIN_PATTERN = new RegExp(`[${Object.keys(UNDECOMPOSED_LATIN).join("")}]`, "gu");
/** A Latin letter still outside a-z after folding: `normalizePersonName` would delete it. */
const UNFOLDED_LATIN_LETTER = /[^\P{Script=Latin}a-z]/u;

/**
 * The one fold the name keys share: NFKD, combining marks stripped, lower case, then the letters
 * NFKD leaves whole (`UNDECOMPOSED_LATIN`). Contact dedupe (`normalizePersonName`, so
 * `personNameKey` and `nameSimilarity`), the import's same-name key (`exactPersonNameKey`) and
 * the org dedupe key (`orgNameKey`) therefore agree on every letter the table folds.
 */
export function foldLatinLetters(raw: string): string {
  return raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(UNDECOMPOSED_LATIN_PATTERN, (letter) => UNDECOMPOSED_LATIN[letter] ?? letter);
}

/**
 * Key for "the same name" when an import row would otherwise be created (#582). It is the
 * person-name normalization (case, accents, punctuation, honorifics and suffixes ignored), with
 * the Latin letters NFKD leaves whole folded first (Đ → d, ø → o, ß → ss, Ə → a, Ħ → h, ...),
 * so "Dinh Van An" matches "Đinh Văn An" and "Ali Hasanov" matches "Əli Həsənov". A name that
 * still holds a Latin letter the table doesn't fold keys exactly instead (NFKC, case-folded), so
 * the letter is never dropped and "Ħamid"-style names can't collide with the rest of the name.
 * That exact form is also the fallback when the normalization leaves nothing, as it does for
 * names in a non-Latin script. Contact dedupe's keys share the fold (`foldLatinLetters`) but,
 * being dedupe keys, drop a letter it can't fold instead of keying exactly.
 */
export function exactPersonNameKey(raw: string | null | undefined): string {
  const exact = (raw ?? "").normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
  const folded = foldLatinLetters(raw ?? "");
  if (UNFOLDED_LATIN_LETTER.test(folded)) return exact;
  return normalizePersonName(folded) || exact;
}

/**
 * Order-insensitive name key so "Linxi Fan" and "Fan Linxi" collide.
 * Single-token names are intentionally weak keys — Tier 2 always pairs this
 * with an org match before proposing a merge.
 */
export function personNameKey(raw: string | null | undefined): string {
  const normalized = normalizePersonName(raw);
  if (!normalized) return "";
  return normalized.split(" ").sort().join(" ");
}

const CORPORATE_SUFFIXES = new Set([
  "inc",
  "incorporated",
  "corp",
  "corporation",
  "llc",
  "llp",
  "ltd",
  "limited",
  "co",
  "company",
  "gmbh",
  "ag",
  "sa",
  "sarl",
  "bv",
  "nv",
  "pty",
  "pvt",
]);

/**
 * Case-folded, suffix-stripped org key for dedupe, computed on read and never stored. Accents and
 * the Latin letters NFKD leaves whole fold through `foldLatinLetters`, as in the person keys.
 */
export function orgNameKey(raw: string | null | undefined): string {
  if (!raw) return "";
  // The same fold as the person keys, so "Đông Á" keys as "dong a", not "ong a".
  const folded = foldLatinLetters(raw)
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!folded) return "";

  const tokens = folded.split(" ").filter((token, _idx, all) => {
    if (all.length > 1 && CORPORATE_SUFFIXES.has(token)) return false;
    return token.length > 0;
  });

  return tokens.join(" ");
}

/** A letter that `orgNameKey` drops, so that its key says less than the name. */
const NON_LATIN_LETTER = /[^\P{L}\p{Script=Latin}]/u;

/**
 * Whether two names are the same company to the tools that put a title on a job (#811): "Acme" is
 * "Acme Inc." and "ACME". Names with other letters than Latin ones must be equal but for spaces and
 * capitals, because their key would be only what is left of them.
 */
export function isSameCompanyName(a: string, b: string): boolean {
  if (orgDedupeKey(a) === orgDedupeKey(b)) return true;
  if (NON_LATIN_LETTER.test(a) || NON_LATIN_LETTER.test(b)) return false;
  const key = orgNameKey(a);
  return key !== "" && key === orgNameKey(b);
}

/** Identity claim key — matches the `idx_identity_platform_user` unique index. */
export function identityClaimKey(platform: string, platformUserId: string): string {
  return `${platform}:${platformUserId.trim().toLowerCase()}`;
}

/**
 * Shared mailboxes, not people. Two colleagues can both legitimately carry
 * `info@acme.com`, so a shared address like this is not evidence that they are
 * the same person and must never reach the exact-match tier on its own.
 */
const ROLE_EMAIL_LOCAL_PARTS = new Set([
  "abuse",
  "accounts",
  "admin",
  "administrator",
  "billing",
  "careers",
  "contact",
  "enquiries",
  "feedback",
  "finance",
  "help",
  "hello",
  "hi",
  "hr",
  "info",
  "inquiries",
  "jobs",
  "legal",
  "mail",
  "marketing",
  "media",
  "noreply",
  "no-reply",
  "office",
  "postmaster",
  "press",
  "sales",
  "security",
  "service",
  "services",
  "support",
  "team",
  "webmaster",
]);

/** True when the address looks like a shared inbox rather than one person's. */
export function isRoleAccountEmail(email: string | null | undefined): boolean {
  if (!email) return false;
  const localPart = email.trim().toLowerCase().split("@")[0];
  if (!localPart) return false;
  // Strip plus-addressing so `info+crm@acme.com` is still recognised.
  return ROLE_EMAIL_LOCAL_PARTS.has(localPart.split("+")[0]);
}

/**
 * Token-set similarity over normalized names, 0..1.
 *
 * Deliberately not edit distance: the observed duplicates differ by token
 * presence ("Jim Fan" vs "Jim Linxi Fan"), not by typo.
 */
export function nameSimilarity(a: string | null | undefined, b: string | null | undefined): number {
  return wordSimilarity(nameWords(a), nameWords(b));
}

/** The different words of a normalized name. */
export function nameWords(raw: string | null | undefined): Set<string> {
  return new Set(normalizePersonName(raw).split(" ").filter(Boolean));
}

/** `nameSimilarity` of two names whose words are known. */
export function wordSimilarity(left: Set<string>, right: Set<string>): number {
  if (left.size === 0 || right.size === 0) return 0;

  let shared = 0;
  for (const token of left) {
    if (right.has(token)) shared += 1;
  }
  if (shared === 0) return 0;

  // Overlap coefficient, not Jaccard: a middle name on one side should not
  // punish an otherwise exact match down below the Tier 2 floor.
  return shared / Math.min(left.size, right.size);
}
