import { beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/contacts/route";
import { POST as addIdentity } from "@/app/api/contacts/[id]/identities/route";
import { isPlatformAccountTaken } from "@/lib/db/identity-claims";
import { createContact } from "@/lib/db/queries/contacts";
import { createIdentity } from "@/lib/db/queries/identities";
import { createOrgIdentity } from "@/lib/db/queries/org-identities";
import { ensureOrgByName } from "@/lib/db/queries/orgs";
import { db } from "@/lib/db/client";
import { contactIdentities, contacts, orgs } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";

describe("POST /api/contacts identities[]", () => {
  beforeEach(() => {
    resetCoreTables();
  });

  it("creates multiple identities and omits deprecated contacts.platform", async () => {
    const req = new NextRequest("http://localhost/api/contacts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Multi Identity",
        identities: [
          {
            platform: "x",
            platformUserId: "x-user-1",
            platformHandle: "multi",
            isPrimary: true,
          },
          {
            platform: "linkedin",
            platformUserId: "li-user-1",
            platformUrl: "https://linkedin.com/in/multi",
          },
        ],
      }),
    });

    const res = await POST(req);
    expect(res.status).toBe(201);

    const contact = await res.json();
    expect("platform" in contact).toBe(false);
    expect(contact.identities).toHaveLength(2);

    const xIdentity = contact.identities.find(
      (identity: { platform: string }) => identity.platform === "x",
    );
    const linkedinIdentity = contact.identities.find(
      (identity: { platform: string }) => identity.platform === "linkedin",
    );

    expect(xIdentity?.platformUserId).toBe("x-user-1");
    expect(xIdentity?.isPrimary).toBe(1);
    expect(linkedinIdentity?.platformUrl).toBe("https://linkedin.com/in/multi");
    expect(linkedinIdentity?.isPrimary).toBe(0);
  });

  it("rejects bare platform fields when identities[] is omitted", async () => {
    const req = new NextRequest("http://localhost/api/contacts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "No Identities",
        platform: "linkedin",
      }),
    });

    const res = await POST(req);
    expect(res.status).toBe(400);
  });

  it("still supports legacy single identity field", async () => {
    const req = new NextRequest("http://localhost/api/contacts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Legacy Identity",
        identity: {
          platform: "gmail",
          platformUserId: "gmail-user-1",
        },
      }),
    });

    const res = await POST(req);
    expect(res.status).toBe(201);

    const contact = await res.json();
    expect(contact.identities).toHaveLength(1);
    expect(contact.identities[0]).toMatchObject({
      platform: "gmail",
      platformUserId: "gmail-user-1",
      isPrimary: 1,
    });
  });

  it("defaults first identity as primary when none are marked", async () => {
    const req = new NextRequest("http://localhost/api/contacts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Default Primary",
        identities: [
          { platform: "x", platformUserId: "x-1" },
          { platform: "substack", platformUserId: "ss-1" },
        ],
      }),
    });

    const res = await POST(req);
    expect(res.status).toBe(201);

    const contact = await res.json();
    const primary = contact.identities.find(
      (identity: { isPrimary: number }) => identity.isPrimary === 1,
    );
    expect(primary?.platform).toBe("x");
    expect(primary?.platformUserId).toBe("x-1");
  });

  it("rolls back contact and partial identities when a later identity conflicts", async () => {
    const existing = createContact({ name: "Existing Owner" });
    createIdentity({
      contactId: existing.id,
      platform: "x",
      platformUserId: "taken-user",
    });

    const contactsBefore = db.select().from(contacts).all().length;
    const identitiesBefore = db.select().from(contactIdentities).all().length;

    const req = new NextRequest("http://localhost/api/contacts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Should Not Persist",
        identities: [
          { platform: "linkedin", platformUserId: "new-li-user" },
          { platform: "x", platformUserId: "taken-user" },
        ],
      }),
    });

    const res = await POST(req);
    expect(res.status).toBe(409);

    expect(db.select().from(contacts).all()).toHaveLength(contactsBefore);
    expect(db.select().from(contactIdentities).all()).toHaveLength(identitiesBefore);
  });
});

const post = (path: string, body: unknown) =>
  new NextRequest(`http://localhost/api/contacts${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

describe("an account that is already in Signals", () => {
  beforeEach(() => {
    resetCoreTables();
  });
  const account = { platform: "x", platformUserId: "ida-reed" } as const;
  const onContact = () => void createIdentity({ contactId: createContact({ name: "Ida Reed" }).id, ...account });
  const onCompany = (scope: "shared" | "local_only") => () => {
    const { id } = ensureOrgByName("Alder", "test");
    createOrgIdentity({ orgId: id, ...account });
    db.update(orgs).set({ scope }).run();
  };

  it.each<[string, () => void]>([
    ["a contact", onContact],
    ["a contact with an email address", () => void createIdentity({ contactId: createContact({ name: "Ida Reed", channels: [{ channelType: "email", value: "ida@example.com", scope: "local_only" }] }).id, ...account })],
    ["a company", onCompany("shared")],
    ["another company", onCompany("local_only")],
  ])("is refused by both routes with one sentence when %s has it", async (_who, hold) => {
    hold();
    const { id } = createContact({ name: "Ada King" });
    const answers = [
      await POST(post("", { name: "Ada Hill", identities: [account] })),
      await addIdentity(post(`/${id}/identities`, account), { params: Promise.resolve({ id }) }),
    ];
    for (const answer of answers) {
      expect([answer.status, await answer.json()]).toEqual([409, { error: "This platform account is already on a contact or company in Signals." }]);
    }
    expect(db.select().from(contactIdentities).all().filter(({ contactId }) => contactId === id)).toEqual([]);
  });
});

describe("one request that has something twice", () => {
  beforeEach(() => {
    resetCoreTables();
  });

  it.each([["x", "ida-reed", " ida-reed "], ["gmail", "ida@example.com", "ida@example.com"]] as const)("the same %s account: the answer says so, and nothing is stored", async (platform, one, other) => {
    const res = await POST(post("", { name: "Ida Reed", identities: [one, other].map((platformUserId) => ({ platform, platformUserId })) }));
    expect([res.status, await res.json()]).toEqual([409, { error: "The same platform account is in this contact twice. Remove one of them." }]);
    expect([db.select().from(contacts).all(), db.select().from(contactIdentities).all()]).toEqual([[], []]);
  });

  it("the same address, number and job are stored once", async () => {
    const channels = [["email", "ida@example.com"], ["email", "IDA@example.com"], ["phone", "+14155550100"], ["phone", "+14155550100"]].map(([channelType, value]) => ({ channelType, value }));
    const job = { orgName: "Alder", title: "CEO" };
    const res = await POST(post("", { name: "Ida Reed", email: "ida@example.com", channels, employments: [job, job] }));
    const body = await res.json();
    expect([res.status, body.channels.length, body.employments.length]).toEqual([201, 2, 1]);
  });

  it("another rule of the database isn't taken for the one on accounts", () => {
    const unique = (columns: string) => Object.assign(new Error(`UNIQUE constraint failed: ${columns}`), { code: "SQLITE_CONSTRAINT_UNIQUE" });
    expect(isPlatformAccountTaken(unique("contact_identities.platform, contact_identities.platform_user_id"))).toBe(true);
    expect(isPlatformAccountTaken(unique("contact_channels.contact_id, contact_channels.channel_type, contact_channels.value_normalized"))).toBe(false);
  });
});

describe("a picture address for a new contact", () => {
  beforeEach(() => {
    resetCoreTables();
  });
  const PICTURE = "https://img.example/ida.png";

  it.each<[string, Record<string, string>, unknown]>([
    ["that can't be used", { avatarUrl: "/tmp/ida.png" }, [{ field: "avatarUrl", reason: "invalid_address" }]],
    ["without a host", { avatarUrl: "https:///ida.png" }, [{ field: "avatarUrl", reason: "invalid_address" }]],
    ["in a field that isn't stored", { photoUrl: PICTURE }, [{ field: "photoUrl", reason: "derived_field" }]],
    ["that is used", { avatarUrl: PICTURE, photoUrl: PICTURE }, undefined],
    ["that is empty", { avatarUrl: " ", photoUrl: "" }, undefined],
  ])("%s is named when it isn't stored, and the contact is there", async (_what, sent, notStored) => {
    const res = await POST(post("", { name: "Ida Reed", ...sent }));
    const body = await res.json();
    expect([res.status, body.name, body.notStored]).toEqual([201, "Ida Reed", notStored]);
    expect("notStored" in body).toBe(notStored !== undefined);
  });
});
