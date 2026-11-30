/**
 * Normalization keys for duplicate detection (#209).
 *
 * These are machine dedupe keys only — never persist them or show them to users.
 * `normalizeChannelValue` already owns email/handle normalization for storage, so
 * this module reuses it rather than inventing a second email key.
 */

const HONORIFICS = new Set(["mr", "mrs", "ms", "miss", "dr", "prof", "sir", "rev"]);
const SUFFIXES = new Set(["jr", "sr", "ii", "iii", "iv", "phd", "md", "mba", "esq"]);

/** Strip diacritics, punctuation, honorifics, and suffixes; collapse whitespace. */
export function normalizePersonName(raw: string | null | undefined): string {
  if (!raw) return "";
  const folded = raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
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
 * Latin letters that NFKD leaves whole, so stripping combining marks doesn't reach them and
 * `normalizePersonName` would drop them: "Đinh" would become "inh", not "dinh".
 */
const UNDECOMPOSED_LATIN: Record<string, string> = {
  đ: "d", Đ: "d", ð: "d", Ð: "d",
  ł: "l", Ł: "l",
  ø: "o", Ø: "o",
  ı: "i",
  ß: "ss", ẞ: "ss",
  æ: "ae", Æ: "ae",
  œ: "oe", Œ: "oe",
  þ: "th", Þ: "th",
};
const UNDECOMPOSED_LATIN_PATTERN = new RegExp(`[${Object.keys(UNDECOMPOSED_LATIN).join("")}]`, "g");

/**
 * Key for "the same name" when an import row would otherwise be created (#582). It is the
 * person-name normalization (case, accents, punctuation, honorifics and suffixes ignored), with
 * the Latin letters NFKD leaves whole folded first (Đ → d, ø → o, ß → ss, ...), so "Dinh Van An"
 * matches "Đinh Văn An". It falls back to an NFKC, case-folded form when that leaves nothing, as
 * it does for names in a non-Latin script. Contact dedupe's keys don't fold these letters.
 */
export function exactPersonNameKey(raw: string | null | undefined): string {
  const folded = (raw ?? "").replace(UNDECOMPOSED_LATIN_PATTERN, (letter) => UNDECOMPOSED_LATIN[letter] ?? letter);
  const normalized = normalizePersonName(folded);
  if (normalized) return normalized;
  return (raw ?? "").normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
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

/** Case-folded, suffix-stripped org key. Mirrors `orgDedupeKey` but tolerates null. */
export function orgNameKey(raw: string | null | undefined): string {
  if (!raw) return "";
  const folded = raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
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
  const left = new Set(normalizePersonName(a).split(" ").filter(Boolean));
  const right = new Set(normalizePersonName(b).split(" ").filter(Boolean));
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
