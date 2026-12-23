import { describe, expect, it } from "vitest";
import { contactDisplayInitials, validateIdentityAvatarUrl } from "@/lib/contact-avatar-client";

describe("contactDisplayInitials", () => {
  it("uses first and last name when both are present", () => {
    expect(contactDisplayInitials({ firstName: "Jane", lastName: "Doe" })).toBe("JD");
  });

  it("falls back to display name tokens", () => {
    expect(contactDisplayInitials({ name: "Ada Lovelace" })).toBe("AL");
  });

  it("returns a placeholder when no name is available", () => {
    expect(contactDisplayInitials({})).toBe("?");
  });
});

describe("validateIdentityAvatarUrl", () => {
  it("accepts http(s) platform URLs", () => {
    expect(validateIdentityAvatarUrl("https://example.com/a.jpg")).toBe("https://example.com/a.jpg");
  });

  it("rejects local file paths", () => {
    expect(() => validateIdentityAvatarUrl("file:///tmp/avatar.jpg")).toThrow(/upload-avatar/);
    expect(() => validateIdentityAvatarUrl("/Users/me/avatar.jpg")).toThrow(/upload-avatar/);
  });

  it.each(["HTTPS://Example.test/A.PNG?Sig=AbC", "Http://example.test/a.png", "  https://example.test/a.png "])(
    "accepts %s with the scheme in any letter case",
    (url) => {
      expect(validateIdentityAvatarUrl(url)).toBe(url.trim());
    },
  );

  // Accepted before, though they have no usable host, so they are skipped and not refused.
  it.each([
    "https://", "http://", "https:///a.png", "https://?a=1", "https://exa mple.test/a.png", "", "  ",
    "HTTPS://", "HTTPS:///a.png", "Http://?a=1",
  ])(
    "skips %j, which has no usable host",
    (url) => {
      expect(validateIdentityAvatarUrl(url)).toBeUndefined();
    },
  );

  it.each(["FILE:///a.png", "ftp://example.test/a.png", "example.test/a.png", "https:example.test/a.png"])(
    "still refuses %s",
    (url) => {
      expect(() => validateIdentityAvatarUrl(url)).toThrow(/must be an http\(s\) URL/);
    },
  );
});
