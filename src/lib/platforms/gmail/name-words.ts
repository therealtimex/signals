// Apart from the parser, which needs Node, so that the browser can read names too.

/** A full name as compared for "the same person": case and spacing don't count, accents do. */
export function takeoutNameKey(name: string): string {
  return name.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

/** The words of a name in their order, without its punctuation. */
export function nameWords(name: string): string {
  return takeoutNameKey(name.normalize("NFKC").replace(/[^\p{L}\p{M}\p{N}]+/gu, " "));
}
