import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { nanoid } from "nanoid";
import { usableAvatarUrl } from "@/lib/avatars/avatar-url";
import { createContact } from "@/lib/db/queries/contacts";
import { createMediaAttachment } from "@/lib/db/queries/media-attachments";
import { createMediaAsset } from "@/lib/db/queries/media";
import {
  hasVerifiedGravatar,
  resolveContactAvatar,
} from "@/lib/db/queries/resolve-contact-avatar";
import { db } from "@/lib/db/client";
import { contactIdentities } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";

describe("resolveContactAvatar", () => {
  beforeEach(() => {
    resetCoreTables();
  });

  it("prefers local avatar upload over identity and gravatar", () => {
    const contact = createContact({ name: "Ada" });
    db.insert(contactIdentities)
      .values({
        id: nanoid(),
        contactId: contact.id,
        platform: "x",
        platformUserId: "ada",
        avatarUrl: "https://example.com/identity.jpg",
        isPrimary: 1,
      })
      .run();

    const asset = createMediaAsset({
      filename: "avatar.png",
      storagePath: "avatar.png",
      mimeType: "image/png",
      fileSize: 10,
      origin: "upload",
      scope: "shared",
    });
    createMediaAttachment({
      mediaAssetId: asset.id,
      parentType: "contact",
      parentId: contact.id,
      role: "avatar",
    });

    expect(
      resolveContactAvatar({
        avatarUploadAssetId: asset.id,
        fallbackAvatarUrl: "https://example.com/fallback.jpg",
        identities: db.select().from(contactIdentities).all(),
        primaryEmail: "ada@example.com",
      }),
    ).toBe(`/api/media/${asset.id}`);
  });

  it("falls back to identity avatar then gravatar", () => {
    const contact = createContact({ name: "Ada" });
    db.insert(contactIdentities)
      .values({
        id: nanoid(),
        contactId: contact.id,
        platform: "x",
        platformUserId: "ada",
        avatarUrl: "https://example.com/identity.jpg",
        isPrimary: 1,
      })
      .run();

    expect(
      resolveContactAvatar({
        fallbackAvatarUrl: "https://example.com/fallback.jpg",
        identities: db.select().from(contactIdentities).all(),
        primaryEmail: "ada@example.com",
      }),
    ).toBe("https://example.com/identity.jpg");

    expect(resolveContactAvatar({
      identities: [],
      fallbackAvatarUrl: "https://example.com/fallback.jpg",
      primaryEmail: "ada@example.com",
      gravatarVerified: true,
    })).toBe("https://example.com/fallback.jpg");

    expect(
      resolveContactAvatar({
        identities: [],
        primaryEmail: "ada@example.com",
        gravatarVerified: true,
      }),
    ).toBe(
      `https://www.gravatar.com/avatar/${createHash("md5").update("ada@example.com").digest("hex")}?d=404`,
    );
  });

  it("reads a picture address of only spaces on an account as none", () => {
    const contact = createContact({ name: "Ada" });
    const account = { contactId: contact.id, avatarUrl: "  " };
    db.insert(contactIdentities).values([
      { ...account, id: nanoid(), platform: "x", platformUserId: "ada", isPrimary: 1 },
      { ...account, id: nanoid(), platform: "gmail", platformUserId: "ada" },
    ]).run();
    const identities = db.select().from(contactIdentities).all();
    const fallbackAvatarUrl = "https://example.com/fallback.jpg";
    expect(resolveContactAvatar({ identities, fallbackAvatarUrl })).toBe(fallbackAvatarUrl);

    identities[1].avatarUrl = "https://example.com/second.jpg";
    expect(resolveContactAvatar({ identities, fallbackAvatarUrl })).toBe("https://example.com/second.jpg");
  });

  /** Two accounts with these addresses; the first is the primary one. */
  function accounts(primary: string, other: string | null) {
    const contact = createContact({ name: "Ada" });
    db.insert(contactIdentities).values([
      { id: nanoid(), contactId: contact.id, platform: "x", platformUserId: "ada", isPrimary: 1, avatarUrl: primary },
      { id: nanoid(), contactId: contact.id, platform: "gmail", platformUserId: "ada", avatarUrl: other },
    ]).run();
    return db.select().from(contactIdentities).all();
  }

  it.each([
    "file:///private/ada.png", "/private/ada.png", "https://", "HTTPS:///ada.png", "ada.png",
    "//", "//?", "// bad host/a", "///ada.png",
  ])(
    "doesn't let %s on an account hide another stored picture",
    (unusable) => {
      const good = "https://example.com/good.jpg";
      expect(resolveContactAvatar({ identities: accounts(unusable, good) })).toBe(good);
      resetCoreTables();
      const identities = accounts(unusable, unusable);
      expect(resolveContactAvatar({ identities, fallbackAvatarUrl: good })).toBe(good);
      expect(resolveContactAvatar({ identities })).toBeNull();
    },
  );

  // Only the last one is accepted for storing today. An import or an older version can have left the
  // others, and they count too.
  it.each(["/api/media/asset-1", "//example.com/ada.jpg", "//host/a.png", "data:image/png;base64,AAAA", "HTTP://Example.com/Ada.JPG"])(
    "still shows %s stored on an account",
    (stored) => {
      const other = "https://example.com/other.jpg";
      expect(resolveContactAvatar({ identities: accounts(stored, other) })).toBe(stored);
      resetCoreTables();
      expect(resolveContactAvatar({ identities: accounts("  ", stored), fallbackAvatarUrl: other })).toBe(stored);
    },
  );

  it("returns null rather than an unverified gravatar URL", () => {
    // `?d=404` means an address with no Gravatar yields a broken image, and every caller reads a
    // non-null result as "this contact has an avatar".
    expect(resolveContactAvatar({ identities: [], primaryEmail: "ada@example.com" })).toBeNull();
    expect(
      resolveContactAvatar({
        identities: [],
        primaryEmail: "ada@example.com",
        gravatarVerified: false,
      }),
    ).toBeNull();
  });
});

describe("usableAvatarUrl", () => {
  it.each([
    "https://example.test/a.png",
    "http://example.test/a.png",
    "HTTPS://Example.test/Photos/Ada.PNG?Size=Large&sig=AbC",
    "Http://127.0.0.1:8080/A.png",
    "hTTps://[::1]/A.png",
  ])("returns %s as it was given", (url) => {
    expect(usableAvatarUrl(url)).toBe(url);
    expect(resolveContactAvatar({ identities: [], fallbackAvatarUrl: url })).toBe(url);
  });

  it.each([
    "https://", "HTTP://", "https:///a.png", "https://?a=1", "https://#a", "https:example.test/a.png",
    "https://exa mple.test/a.png", "https://example.test:port/a.png",
    "file:///a.png", "FILE:///a.png", "ftp://example.test/a.png", "data:image/png;base64,AAAA",
    "javascript:alert(1)", "//example.test/a.png", "/a.png", "example.test/a.png", "", "  ", null, undefined, 7,
  ])("skips %s, so a verified Gravatar is shown instead", (value) => {
    expect(usableAvatarUrl(value)).toBeNull();
    expect(resolveContactAvatar({
      identities: [],
      fallbackAvatarUrl: value as string,
      primaryEmail: "ada@example.com",
      gravatarVerified: true,
    })).toContain("https://www.gravatar.com/avatar/");
  });
});

describe("hasVerifiedGravatar", () => {
  it("reads the enrich handler's verification stamp", () => {
    expect(hasVerifiedGravatar('{"avatarEnrich":{"gravatarVerifiedAt":1700000000}}')).toBe(true);
  });

  it("is false for a miss, a missing stamp, junk, and null", () => {
    expect(hasVerifiedGravatar('{"avatarEnrich":{"gravatarMissAt":1700000000}}')).toBe(false);
    expect(hasVerifiedGravatar("{}")).toBe(false);
    expect(hasVerifiedGravatar("not json")).toBe(false);
    expect(hasVerifiedGravatar(null)).toBe(false);
  });
});
