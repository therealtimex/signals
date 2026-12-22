import { describe, expect, it } from "vitest";
import type { ContactIdentity } from "@/lib/db/types";
import { resolveDispatchPlatform } from "@/lib/workflows/dispatch-goal-tactic";

function identity(overrides: Partial<ContactIdentity>): ContactIdentity {
  return {
    id: "identity-1",
    contactId: "contact-1",
    platform: "x",
    platformUserId: "user-1",
    platformHandle: "handle",
    platformUrl: null,
    platformData: "{}",
    displayName: null,
    headline: null,
    bio: null,
    avatarUrl: null,
    location: null,
    websiteUrl: null,
    isVerified: null,
    followersCount: null,
    followingCount: null,
    postsCount: null,
    listedCount: null,
    platformCreatedAt: null,
    statsUpdatedAt: null,
    isPrimary: 0,
    isActive: 1,
    lastSyncedAt: null,
    syncErrors: null,
    provenanceKind: null,
    provenanceSourceUrl: null,
    provenanceObservedAt: null,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  } as ContactIdentity;
}

describe("resolveDispatchPlatform (#733)", () => {
  it("uses the primary identity even when it is not first", () => {
    expect(resolveDispatchPlatform({
      identities: [
        identity({ id: "x-first", platform: "x" }),
        identity({ id: "linkedin-primary", platform: "linkedin", isPrimary: 1 }),
      ],
      profileUrl: null,
    })).toBe("linkedin");
  });

  it("uses the most recently active identity when none is primary", () => {
    expect(resolveDispatchPlatform({
      identities: [
        identity({ id: "x-first", platform: "x", createdAt: 1_000, lastSyncedAt: 1_000 }),
        identity({ id: "linkedin-active", platform: "linkedin", createdAt: 1_000, lastSyncedAt: 3_000 }),
      ],
      profileUrl: null,
    })).toBe("linkedin");
  });

  it("uses a social identity ahead of a primary, later-synced mailbox", () => {
    const gmail = identity({ id: "gmail", platform: "gmail", isPrimary: 1, lastSyncedAt: 9_000 });

    expect(resolveDispatchPlatform({ identities: [gmail, identity({ id: "x", platform: "x" })], profileUrl: null })).toBe("x");
    expect(resolveDispatchPlatform({ identities: [gmail], profileUrl: null })).toBe("gmail");
  });

  it("keeps the first-identity fallback when nothing distinguishes them", () => {
    expect(resolveDispatchPlatform({
      identities: [
        identity({ id: "x-first", platform: "x" }),
        identity({ id: "linkedin-second", platform: "linkedin" }),
      ],
      profileUrl: null,
    })).toBe("x");
  });
});
