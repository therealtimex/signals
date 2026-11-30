import { describe, expect, it } from "vitest";
import { foldForSearch, foldSearchNeedle } from "./search-fold";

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

  it("still folds case beyond ASCII and composes decomposed input", () => {
    expect(foldForSearch("CAFÉ")).toBe("café");
    expect(foldForSearch("café")).toBe("café");
    expect(foldForSearch("ĐINH")).toBe("đinh");
  });

  it("leaves the dotless ı alone", () => {
    expect(foldForSearch("Işık")).toBe("işık");
  });
});

describe("foldSearchNeedle", () => {
  it("is null when folding leaves only spaces, so the search matches nothing (PR #597 review)", () => {
    for (const search of ["\u02bb", "\u02bb\u02bb", "\u02bb \u02bb"]) {
      expect(foldSearchNeedle(search), JSON.stringify(search)).toBeNull();
    }
  });

  it("is the folded search otherwise", () => {
    expect(foldSearchNeedle("Hawaiʻi")).toBe("hawaii");
    expect(foldSearchNeedle("ʻa")).toBe("a");
  });
});
