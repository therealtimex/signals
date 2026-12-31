import { describe, expect, it } from "vitest";
import { foldForSearch, foldSearchNeedle } from "@/lib/search-text";

describe("foldForSearch", () => {
  it("folds İ to a plain i, not i + U+0307", () => {
    expect(foldForSearch("İstanbul")).toBe("istanbul");
    expect(foldForSearch("İstanbul")).toBe("istanbul");
    expect(foldForSearch("İSTANBUL")).toBe(foldForSearch("Istanbul"));
    // Already lowercased elsewhere: "İ".toLowerCase() is i + U+0307.
    expect(foldForSearch("i\u0307stanbul")).toBe("istanbul");
  });

  it("drops the ʻokina", () => {
    expect(foldForSearch("Hawaiʻi")).toBe("hawaii");
  });

  it("folds case and accents beyond ASCII, composed or not", () => {
    for (const text of ["CAFÉ", "café", "cafe\u0301", "Cafe"]) expect(foldForSearch(text)).toBe("cafe");
    for (const text of ["ĐINH", "đinh", "Dinh"]) expect(foldForSearch(text)).toBe("dinh");
    for (const text of ["Nguyễn", "NGUYỄN", "Nguyễn".normalize("NFD")]) expect(foldForSearch(text)).toBe("nguyen");
  });

  it("folds the letters that have no accent to drop, as the name keys do", () => {
    expect(foldForSearch("Işık Øst Weiß Łódź Æsir")).toBe("isik ost weiss lodz aesir");
  });

  it("writes a Σ in one way, also at the end of a word", () => {
    expect(foldForSearch("ΟΔΥΣΣΕΥΣ")).toBe("οδυσσευσ");
    expect(foldForSearch("Οδυσσεύς")).toBe("οδυσσευσ");
  });

  it("composes again what isn't an accent", () => {
    for (const text of ["각", "ぎ", "ก่า", "آ"]) {
      expect(foldForSearch(text)).toBe(text);
      expect(foldForSearch(text.normalize("NFD"))).toBe(text);
    }
  });
});

describe("foldSearchNeedle", () => {
  it("is null when folding leaves only spaces, so the search matches nothing (PR #597 review)", () => {
    for (const search of ["\u02bb", "\u02bb\u02bb", "\u02bb \u02bb"]) {
      expect(foldSearchNeedle(search), JSON.stringify(search)).toBeNull();
    }
  });

  it("is null for a search of only accents, and for one that folds to a space", () => {
    for (const search of ["\u0301", "\u00b4", " \u00a8 "]) expect(foldSearchNeedle(search), JSON.stringify(search)).toBeNull();
  });

  it("is the folded search otherwise, without spaces outside", () => {
    expect(foldSearchNeedle("  Café Nova ")).toBe("cafe nova");
    expect(foldSearchNeedle("\u00b4Nova")).toBe("nova");
    expect(foldSearchNeedle("Hawaiʻi")).toBe("hawaii");
    expect(foldSearchNeedle("ʻa")).toBe("a");
  });
});
