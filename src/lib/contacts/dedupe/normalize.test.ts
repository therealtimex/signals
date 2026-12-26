import { describe, expect, it } from "vitest";
import {
  exactPersonNameKey,
  identityClaimKey,
  isRoleAccountEmail,
  nameSimilarity,
  normalizePersonName,
  orgNameKey,
  personNameKey,
  isSameCompanyName,
} from "./normalize";

describe("normalizePersonName", () => {
  it("folds case, diacritics, and punctuation", () => {
    expect(normalizePersonName("Demis Hassabis")).toBe("demis hassabis");
    expect(normalizePersonName("José  Álvarez")).toBe("jose alvarez");
    expect(normalizePersonName("O'Neill, Sam")).toBe("o neill sam");
  });

  it("drops leading honorifics and trailing suffixes", () => {
    expect(normalizePersonName("Dr. Jim Fan")).toBe("jim fan");
    expect(normalizePersonName("Sam Altman Jr.")).toBe("sam altman");
    expect(normalizePersonName("Jane Doe PhD")).toBe("jane doe");
  });

  it("keeps a suffix-like single token that is the whole name", () => {
    expect(normalizePersonName("Md")).toBe("md");
  });

  it("returns empty for blank input", () => {
    expect(normalizePersonName(null)).toBe("");
    expect(normalizePersonName("   ")).toBe("");
  });
});

describe("personNameKey", () => {
  it("is order-insensitive", () => {
    expect(personNameKey("Linxi Fan")).toBe(personNameKey("Fan Linxi"));
  });

  it("separates genuinely different names", () => {
    expect(personNameKey("Jim Fan")).not.toBe(personNameKey("Jim Chen"));
  });

  it("folds Đ/đ to d like the import key, so a name typed without diacritics matches", () => {
    expect(normalizePersonName("Đinh Văn An")).toBe("dinh van an");
    expect(personNameKey("Dinh Van An")).toBe(personNameKey("Đinh Văn An"));
    expect(personNameKey("DINH VAN AN")).toBe(personNameKey("đinh văn an"));
    expect(personNameKey("Nguyễn Thị Ưng Ơn")).toBe(personNameKey("Nguyen Thi Ung On"));
    expect(personNameKey("Trần Đức Thắng")).toBe(personNameKey("Thang Tran Duc"));
    expect(personNameKey("Đỗ Hùng")).toBe(personNameKey("Do Hung"));
  });

  it("keeps the d, so a Đ name no longer collides with the name minus that letter", () => {
    // Before the fold, "Đinh Văn An" keyed as "an inh van", the same as "Inh Van An".
    expect(personNameKey("Đinh Văn An")).not.toBe(personNameKey("Inh Van An"));
    expect(personNameKey("Đào Minh")).not.toBe(personNameKey("Ao Minh"));
    expect(personNameKey("Đinh Văn An")).not.toBe(personNameKey("Dinh Van Anh"));
  });

  it("folds the Latin letters of a mixed-script name and still drops the other script", () => {
    expect(personNameKey("Đinh Văn An 丁文安")).toBe(personNameKey("Dinh Van An"));
    expect(personNameKey("Øyvind Ødegård")).toBe(personNameKey("Oyvind Odegard"));
    expect(personNameKey("丁文安")).toBe("");
  });

  it("agrees with exactPersonNameKey on every name the import key folds", () => {
    for (const name of ["Đinh Văn An", "Nguyễn Thị Ưng Ơn", "Əli Həsənov", "Łukasz Żółw", "Ħamrun Ŋaro"]) {
      expect(normalizePersonName(name)).toBe(exactPersonNameKey(name));
    }
  });
});

describe("the ʻokina (U+02BB)", () => {
  // Like an apostrophe, it separates the parts of the name in both keys, so "Kaʻiulani" still
  // matches the usual ASCII spelling "Ka'iulani" (and ‘ ’ ʼ). Only the search fold drops it.
  it("keys the same as an apostrophe in both name keys", () => {
    for (const spelling of ["Ka'iulani Lee", "Ka\u2018iulani Lee", "Ka\u2019iulani Lee", "Ka\u02bciulani Lee"]) {
      expect(personNameKey("Kaʻiulani Lee")).toBe(personNameKey(spelling));
      expect(exactPersonNameKey("Kaʻiulani Lee")).toBe(exactPersonNameKey(spelling));
    }
  });
});

describe("nameSimilarity with Vietnamese names", () => {
  it("scores Đinh Văn An and Dinh Van An as the same name", () => {
    expect(nameSimilarity("Đinh Văn An", "Dinh Van An")).toBe(1);
  });
});

describe("orgNameKey", () => {
  it("collapses whitespace and case", () => {
    expect(orgNameKey("  Google   DeepMind ")).toBe("google deepmind");
    expect(orgNameKey("NVIDIA")).toBe(orgNameKey("nvidia"));
  });

  it("strips corporate suffixes and punctuation", () => {
    expect(orgNameKey("Safe Superintelligence Inc. (SSI)")).toBe("safe superintelligence ssi");
    expect(orgNameKey("Safe Superintelligence (SSI)")).toBe("safe superintelligence ssi");
    expect(orgNameKey("Safe Superintelligence Inc. (SSI)")).toBe(
      orgNameKey("Safe Superintelligence (SSI)"),
    );
    expect(orgNameKey("OpenAI, Inc.")).toBe(orgNameKey("OpenAI"));
    expect(orgNameKey("Microsoft Corporation")).toBe(orgNameKey("Microsoft Corp."));
    expect(orgNameKey("Google LLC")).toBe(orgNameKey("Google"));
    expect(orgNameKey("DeepMind Technologies Ltd.")).toBe(
      orgNameKey("DeepMind Technologies Limited"),
    );
  });

  it("preserves single-token corporate names", () => {
    expect(orgNameKey("LLC")).toBe("llc");
    expect(orgNameKey("Company")).toBe("company");
  });

  it("returns empty for missing names", () => {
    expect(orgNameKey(undefined)).toBe("");
  });

  it("folds Đ and the other undecomposed Latin letters like the person keys", () => {
    expect(orgNameKey("Đông Á")).toBe("dong a");
    expect(orgNameKey("Đông Á Bank")).toBe(orgNameKey("Dong A Bank"));
    expect(orgNameKey("ĐẠI VIỆT GROUP")).toBe(orgNameKey("Dai Viet Group"));
    expect(orgNameKey("Strauß GmbH")).toBe(orgNameKey("Strauss"));
    expect(orgNameKey("Øresund Labs")).toBe(orgNameKey("Oresund Labs"));
  });

  it("keeps the d, so a Đ org no longer collides with the name minus that letter", () => {
    // Before the fold, "Đông Á" keyed as "ong a", the same as "Ông A".
    expect(orgNameKey("Đông Á")).not.toBe(orgNameKey("Ông A"));
    expect(orgNameKey("Đất Xanh")).not.toBe(orgNameKey("Ất Xanh"));
  });
});

describe("identityClaimKey", () => {
  it("matches the unique index tuple, case-folded", () => {
    expect(identityClaimKey("x", "12345")).toBe("x:12345");
    expect(identityClaimKey("linkedin", " ABC ")).toBe("linkedin:abc");
  });
});

describe("nameSimilarity", () => {
  it("scores an exact normalized match as 1", () => {
    expect(nameSimilarity("Sam Altman", "sam  altman")).toBe(1);
  });

  it("does not punish an extra middle name", () => {
    // "Jim Fan" vs "Jim Linxi Fan" is the #209 example; overlap coefficient
    // keeps it at 1 where Jaccard would drop it to 0.67 and miss the Tier 2 floor.
    expect(nameSimilarity("Jim Fan", "Jim Linxi Fan")).toBe(1);
  });

  it("scores partial overlap below the Tier 2 floor", () => {
    expect(nameSimilarity("Sam Altman", "Sam Bankman Fried")).toBeCloseTo(0.5, 5);
  });

  it("scores disjoint names as 0", () => {
    expect(nameSimilarity("Sam Altman", "Demis Hassabis")).toBe(0);
    expect(nameSimilarity("", "Demis Hassabis")).toBe(0);
  });
});

describe("isRoleAccountEmail", () => {
  it("recognises shared mailboxes", () => {
    expect(isRoleAccountEmail("info@acme.com")).toBe(true);
    expect(isRoleAccountEmail("SALES@Acme.com")).toBe(true);
    expect(isRoleAccountEmail("no-reply@acme.com")).toBe(true);
  });

  it("sees through plus-addressing", () => {
    expect(isRoleAccountEmail("info+crm@acme.com")).toBe(true);
  });

  it("leaves personal addresses alone", () => {
    expect(isRoleAccountEmail("sam@openai.com")).toBe(false);
    expect(isRoleAccountEmail("demis.hassabis@deepmind.com")).toBe(false);
  });

  it("handles empty input", () => {
    expect(isRoleAccountEmail(null)).toBe(false);
    expect(isRoleAccountEmail("")).toBe(false);
  });
});

describe("exactPersonNameKey", () => {
  it("folds Vietnamese Đ/đ to d, so a name typed without diacritics matches", () => {
    expect(exactPersonNameKey("Đinh Văn An")).toBe("dinh van an");
    expect(exactPersonNameKey("Dinh Van An")).toBe("dinh van an");
    expect(exactPersonNameKey("Đặng Thu Hà")).toBe(exactPersonNameKey("dang thu ha"));
    expect(exactPersonNameKey("ĐỖ ĐOÀN")).toBe("do doan");
  });

  it("folds the other Latin letters NFKD leaves whole", () => {
    expect(exactPersonNameKey("Søren Kierkegaard")).toBe("soren kierkegaard");
    expect(exactPersonNameKey("Łukasz Żuławski")).toBe("lukasz zulawski");
    expect(exactPersonNameKey("Jürgen Straße")).toBe("jurgen strasse");
    expect(exactPersonNameKey("Æsa Ðórr Þórsdóttir")).toBe("aesa dorr thorsdottir");
    expect(exactPersonNameKey("Işıl Œuvre")).toBe("isil oeuvre");
  });

  it("still keeps a non-Latin name whole", () => {
    expect(exactPersonNameKey(" 李明 ")).toBe("李明");
  });

  it("folds Azerbaijani ə/Ə, so a re-import typed in ASCII matches", () => {
    expect(exactPersonNameKey("Əli Həsənov")).toBe("ali hasanov");
    expect(exactPersonNameKey("Əli Həsənov")).toBe(exactPersonNameKey("Ali Hasanov"));
    expect(exactPersonNameKey("ƏLİ HƏSƏNOV")).toBe("ali hasanov");
  });

  it("folds the letters of other living Latin orthographies, capitals too", () => {
    // Maltese, Sámi, the African reference alphabet (Ewe, Akan, Hausa, Fula, Lingala, Wolof),
    // Greenlandic and Pan-Nigerian.
    expect(exactPersonNameKey("Ħamid Ħabib")).toBe("hamid habib");
    expect(exactPersonNameKey("Ŧomma Ŋuorra")).toBe("tomma nguorra");
    expect(exactPersonNameKey("Ǥiellá Ʒiinná")).toBe("giella ziinna");
    expect(exactPersonNameKey("Kɛ́ŋkɛ́ Kɔfi")).toBe("kengke kofi");
    expect(exactPersonNameKey("ƐƆ ƁƊƘƳ")).toBe("eo bdky");
    expect(exactPersonNameKey("Ɖoɖo Ƒiƒi Ɣaɣa Ʋaʋa")).toBe("dodo fifi gaga vava");
    expect(exactPersonNameKey("Ɲɛlɛ Ɨnɨ Ʉʉ Ʃaʃa")).toBe("nyele ini uu shasha");
    expect(exactPersonNameKey("ĸaali")).toBe("qaali");
    expect(exactPersonNameKey("Ǝdǝ")).toBe("ede");
    expect(exactPersonNameKey("Ǽsa Ǿla")).toBe("aesa ola");
    expect(exactPersonNameKey("ɡabriel")).toBe("gabriel");
  });

  it("never drops a Latin letter it cannot fold, so the rest of the name can't collide", () => {
    // "Ħamid" used to key as "amid"; a letter left unfolded keeps the whole name exact.
    expect(exactPersonNameKey("Ħamid")).not.toBe(exactPersonNameKey("Amid"));
    expect(exactPersonNameKey("ᴀmid")).not.toBe(exactPersonNameKey("mid"));
    expect(exactPersonNameKey("ᴀmid")).toBe("ᴀmid");
    expect(exactPersonNameKey("ǃXuun")).not.toBe(exactPersonNameKey("Xuun"));
  });
});

describe("isSameCompanyName", () => {
  it.each([["Acme", "ACME  Inc."], ["Acme Inc", "Acme Inc."], ["Đông Á", "Dong A Co"], ["東芝", " 東芝 "]])("%s is %s", (a, b) => {
    expect(isSameCompanyName(a, b)).toBe(true);
    expect(isSameCompanyName(b, a)).toBe(true);
  });
  it.each([["Acme", "Acme Labs"], ["東芝 AG", "日立 AG"], ["東芝", "東芝 AG"], ["!!!", "???"]])("%s isn't %s", (a, b) => {
    expect(isSameCompanyName(a, b)).toBe(false);
    expect(isSameCompanyName(b, a)).toBe(false);
  });
});
