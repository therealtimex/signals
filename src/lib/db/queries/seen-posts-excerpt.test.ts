import { describe, expect, it } from "vitest";
import { capExcerpt } from "@/lib/db/queries/seen-posts";

// #610 review: a character cut could split a surrogate pair, leaving a lone high surrogate that
// is stored as a replacement character.
describe("capExcerpt", () => {
  const hasLoneSurrogate = (text: string) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text);

  it("never splits a surrogate pair at a character cut", () => {
    // An unbroken token: no word boundary, so the cut falls at max - 1 code units, mid-emoji.
    const text = `${"a".repeat(8)}😀${"b".repeat(20)}`;

    const { excerpt, truncated } = capExcerpt(text, 10);

    expect(truncated).toBe(true);
    expect(hasLoneSurrogate(excerpt)).toBe(false);
    expect(excerpt).toBe(`${"a".repeat(8)}…`);
  });

  it("keeps a whole emoji that fits before the cut", () => {
    const { excerpt } = capExcerpt(`${"a".repeat(7)}😀${"b".repeat(20)}`, 11);

    expect(excerpt).toBe(`${"a".repeat(7)}😀b…`);
  });

  it("still cuts at a word when it can", () => {
    expect(capExcerpt("alpha beta gamma delta", 15)).toEqual({ excerpt: "alpha beta…", truncated: true });
  });
});
