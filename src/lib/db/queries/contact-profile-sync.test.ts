/**
 * What happens to a contact's profile fields after a person typed them (#754): the callers of
 * `updateContact` that send these fields still leave the accounts alone, and each sync does to a
 * typed value what it does to any value on the account it reads.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/platforms/x/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platforms/x/client")>()),
  getAuthenticatedUser: vi.fn(),
  getFollowing: vi.fn(),
}));
vi.mock("@/lib/platforms/gmail/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platforms/gmail/client")>()),
  getGoogleContacts: vi.fn(),
}));
vi.mock("@/lib/platforms/linkedin/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platforms/linkedin/client")>()),
  getConnections: vi.fn(),
}));

import { PATCH } from "@/app/api/contacts/[id]/route";
import { backfillIdentityProfile } from "@/lib/db/backfills/identity-profile";
import { createContact, getContactById } from "@/lib/db/queries/contacts";
import { createIdentity, getIdentityById } from "@/lib/db/queries/identities";
import { createPlatformAccount } from "@/lib/db/queries/platform-accounts";
import { createWorkflowRun } from "@/lib/db/queries/workflows";
import { getGoogleContacts } from "@/lib/platforms/gmail/client";
import { importTakeoutContacts } from "@/lib/platforms/gmail/takeout-import";
import { getConnections } from "@/lib/platforms/linkedin/client";
import { syncContactsFromPlatform } from "@/lib/platforms/sync-contacts";
import { syncContactsFromGmail } from "@/lib/platforms/sync-gmail-contacts";
import { syncContactsFromLinkedIn } from "@/lib/platforms/sync-linkedin-contacts";
import { getAuthenticatedUser, getFollowing, type XUser } from "@/lib/platforms/x/client";
import { importXArchiveContacts } from "@/lib/platforms/x/archive-import";
import { hydrateXProfiles } from "@/lib/workflows/pipeline/handlers/hydrate-x-profiles";
import { promoteSnowballCandidate } from "@/lib/workflows/snowball-candidate-promote";
import { recordSnowballCandidateFailure } from "@/lib/workflows/snowball-candidates";
import { resetCoreTables } from "@/test/db";

const TYPED = {
  headline: "Typed headline",
  location: "Typed location",
  website: "https://typed.example",
  bio: "Typed bio",
};

type Platform = "x" | "gmail" | "linkedin";

function seed(platform: Platform, platformUserId: string, extra: Partial<Parameters<typeof createIdentity>[0]> = {}) {
  const contact = createContact({ name: "Test Person", email: "person@example.com" });
  const identity = createIdentity({ contactId: contact.id, platform, platformUserId, isPrimary: 1, ...extra });
  return { contactId: contact.id, identityId: identity.id };
}

async function patch(id: string, body: Record<string, unknown>) {
  const res = await PATCH(
    new NextRequest(`http://localhost/api/contacts/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
    { params: Promise.resolve({ id }) },
  );
  expect(res.status).toBe(200);
}

function account(platform: Platform): string {
  return createPlatformAccount({ platform, displayName: "Owner", authType: "oauth" }).id;
}

const takeoutRow = {
  resourceId: "people/t1",
  firstName: "Test",
  lastName: "Person",
  displayName: "Test Person",
  email: "person@example.com",
  phone: null,
  company: null,
  title: null,
  location: "Takeout location",
  notes: "Takeout notes",
};

describe("imports that send profile fields leave the accounts as before (#754)", () => {
  beforeEach(() => {
    resetCoreTables();
  });

  it("a Takeout row matched by its resource changes no account profile", () => {
    const { contactId, identityId } = seed("gmail", takeoutRow.resourceId, { bio: "Account bio", location: "Account location" });
    const before = getIdentityById(identityId);
    expect(importTakeoutContacts([takeoutRow])).toMatchObject({ updated: 1, errors: [] });
    // The account remembers the card's name (#766), and nothing else of it changes.
    const cardName = { name: "Test Person", firstName: "Test", lastName: "Person" };
    expect(getIdentityById(identityId)).toEqual({ ...before, platformData: JSON.stringify({ cardName }) });
    expect(getContactById(contactId)).toMatchObject({ bio: "Account bio", location: "Account location" });
  });

  it("a Takeout row matched by email changes no account profile and fills none", () => {
    const { contactId, identityId } = seed("x", "takeout-x", { bio: "Account bio" });
    const before = getIdentityById(identityId);
    expect(importTakeoutContacts([takeoutRow])).toMatchObject({ updated: 1, errors: [] });
    expect(getIdentityById(identityId)).toEqual(before);
    const contact = getContactById(contactId)!;
    expect(contact.identities).toHaveLength(2);
    expect(contact).toMatchObject({ bio: "Account bio", location: null });
  });
});

describe("a later sync of the account that holds a typed value (#754)", () => {
  beforeEach(() => {
    resetCoreTables();
    vi.clearAllMocks();
  });

  const xUser: XUser = {
    id: "42", name: "Test Person", username: "testperson",
    description: "X bio", location: "X location", url: "https://x-site.example",
  };

  it("X contact sync replaces bio, location and website, and keeps headline", async () => {
    const { contactId } = seed("x", "42");
    await patch(contactId, TYPED);
    vi.mocked(getAuthenticatedUser).mockResolvedValue({ id: "1", name: "Owner", username: "owner" });
    vi.mocked(getFollowing).mockResolvedValue({ data: [xUser] });

    expect(await syncContactsFromPlatform(account("x"))).toMatchObject({ updated: 1, errors: [] });
    expect(getContactById(contactId)).toMatchObject({
      headline: TYPED.headline, bio: "X bio", location: "X location", website: "https://x-site.example",
    });
  });

  it("Google contacts sync keeps all four, whatever the Google contact holds", async () => {
    const { contactId } = seed("gmail", "g1");
    await patch(contactId, TYPED);
    vi.mocked(getGoogleContacts).mockResolvedValue({
      connections: [{
        resourceName: "people/g1",
        names: [{ givenName: "Test", familyName: "Person" }],
        biographies: [{ value: "Google bio" }],
        addresses: [{ formattedValue: "Google location" }],
        urls: [{ value: "https://google-site.example" }],
      }],
    });

    expect(await syncContactsFromGmail(account("gmail"))).toMatchObject({ updated: 1, errors: [] });
    expect(getContactById(contactId)).toMatchObject(TYPED);
  });

  it("LinkedIn connections sync replaces headline and keeps the other three", async () => {
    const { contactId } = seed("linkedin", "li1");
    await patch(contactId, TYPED);
    vi.mocked(getConnections).mockResolvedValue({
      elements: [{ id: "li1", localizedFirstName: "Test", localizedLastName: "Person", localizedHeadline: "LinkedIn headline" }],
      paging: { start: 0, count: 50, total: 1 },
    });

    expect(await syncContactsFromLinkedIn(account("linkedin"))).toMatchObject({ updated: 1, errors: [] });
    expect(getContactById(contactId)).toMatchObject({ ...TYPED, headline: "LinkedIn headline" });
  });

  async function enrichFromX(contactId: string) {
    const report = await hydrateXProfiles(
      [contactId],
      {
        workflowRunId: "run-1", stepId: "hydrate", trigger: "template", forcePersona: false,
        personaStale: false, fetchImpl: fetch, env: process.env, appendThreadMessage: async () => undefined,
      },
      undefined,
      async (requests) => new Map(requests.map(({ userId }) => [userId, { status: "hydrated" as const, user: xUser }])),
    );
    expect(report.outcomes).toMatchObject([{ contactId, status: "updated" }]);
  }

  it("X profile enrichment keeps a typed value and fills a cleared one", async () => {
    const { contactId } = seed("x", "42", { location: "Old location" });
    await patch(contactId, { bio: TYPED.bio, location: "" });
    await enrichFromX(contactId);
    expect(getContactById(contactId)).toMatchObject({ bio: TYPED.bio, location: "X location" });
  });

  it("X profile enrichment brings back a bio kept in the account's imported data", async () => {
    const { contactId } = seed("x", "42", { platformData: JSON.stringify({ bio: "Imported bio" }) });
    await patch(contactId, { bio: TYPED.bio });
    expect(getContactById(contactId)?.bio).toBe(TYPED.bio);
    await enrichFromX(contactId);
    expect(getContactById(contactId)?.bio).toBe("Imported bio");
  });

  it("an X archive import brings back a bio kept in the account's imported data, and keeps the rest", async () => {
    const { contactId } = seed("x", "42", { platformData: JSON.stringify({ bio: "Imported bio" }) });
    await patch(contactId, TYPED);
    expect(getContactById(contactId)).toMatchObject(TYPED);
    expect(importXArchiveContacts([{ accountId: "42", userLink: null, follower: true, following: false }]))
      .toMatchObject({ updated: 1, errors: [] });
    expect(getContactById(contactId)).toMatchObject({ ...TYPED, bio: "Imported bio" });
  });

  it("promoting a Snowball candidate to a known contact brings back a headline kept in the account's imported data", async () => {
    const { contactId } = seed("linkedin", "test-person", { platformData: JSON.stringify({ headline: "Imported headline" }) });
    await patch(contactId, TYPED);
    expect(getContactById(contactId)).toMatchObject(TYPED);
    const candidate = recordSnowballCandidateFailure({
      run: createWorkflowRun({ workflowType: "search", status: "running", trigger: "template" }),
      candidateName: "Test Person",
      profileUrl: "https://www.linkedin.com/in/test-person/",
      reason: "profile_name_missing",
      message: "No visible profile name",
    })!;
    expect(promoteSnowballCandidate(candidate.id, { confirmed: true }).promotedContactId).toBe(contactId);
    expect(getContactById(contactId)).toMatchObject({ ...TYPED, headline: "Imported headline" });
  });

  it("the start-up profile step keeps a typed headline and refills a cleared one from the account's data", async () => {
    const platformData = JSON.stringify({ headline: "LinkedIn headline" });
    const typed = seed("linkedin", "li-typed", { platformData });
    const cleared = seed("linkedin", "li-cleared", { platformData });
    await patch(typed.contactId, { headline: TYPED.headline });
    await patch(cleared.contactId, { headline: "" });
    expect(getContactById(cleared.contactId)?.headline).toBeNull();

    backfillIdentityProfile();
    expect(getContactById(typed.contactId)?.headline).toBe(TYPED.headline);
    expect(getContactById(cleared.contactId)?.headline).toBe("LinkedIn headline");
  });
});
