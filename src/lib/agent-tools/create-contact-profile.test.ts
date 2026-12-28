import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";
import { POST as createViaContacts } from "@/app/api/contacts/route";
import { POST } from "@/app/api/agent-tools/invoke/route";
import { handleCreateContact, handleGetContact } from "@/lib/agent-tools/handlers";
import { createContact, getContactById, listContacts } from "@/lib/db/queries/contacts";
import { resetCoreTables } from "@/test/db";

it.each(["handler", "REST", "contacts REST"])("retains profile details through %s", async (mode) => {
  resetCoreTables();
  const input = {
    name: "Synthetic " + mode,
    channels: [{ channelType: "email" as const, value: "synthetic@example.com", isPrimary: true }],
    location: "Test City",
    avatarUrl: "https://example.com/synthetic.png",
  };
  let id: string;
  if (mode === "handler") {
    id = (await handleCreateContact(input)).id;
  } else if (mode === "contacts REST") {
    const response = await createViaContacts(new NextRequest("http://localhost/api/contacts", {
      method: "POST",
      body: JSON.stringify(input),
    }));
    expect(response.status).toBe(201);
    id = (await response.json()).id;
  } else {
    const response = await POST(new NextRequest("http://localhost/api/agent-tools/invoke", {
      method: "POST",
      headers: { host: "localhost", "content-type": "application/json" },
      body: JSON.stringify({ tool: "create_contact", input }),
    }));
    expect(response.status).toBe(200);
    id = (await response.json()).result.id;
  }
  expect(await handleGetContact({ contactId: id })).toMatchObject({
    identities: [],
    location: input.location,
    resolvedAvatarUrl: input.avatarUrl,
  });
});

it("creates a contact with its profile details while omitting a non-web avatar from metadata", async () => {
  resetCoreTables();
  const created = await handleCreateContact({
    name: "Synthetic Person",
    location: "Test City",
    bio: "Synthetic bio",
    avatarUrl: "file:///invalid",
  });
  const contact = getContactById(created.id)!;
  expect(JSON.parse(contact.metadata ?? "{}").contactProfile).toEqual({
    location: "Test City", bio: "Synthetic bio",
  });
  expect(contact.resolvedAvatarUrl).toBeNull();
});

it("fills missing profile details when creation reuses an email", async () => {
  resetCoreTables();
  const person = { name: "Synthetic Person", email: "person@example.com" };
  const first = await handleCreateContact({ ...person, location: "Original City", notes: "Original note" });
  const next = await handleCreateContact({
    ...person, location: "Other City", headline: "New headline", avatarUrl: "file:///private/photo",
  });
  expect(next.id).toBe(first.id);
  expect(await handleGetContact({ contactId: first.id })).toMatchObject({
    location: "Original City", headline: "New headline", identities: [], resolvedAvatarUrl: null,
  });
});

it.each([
  ["file:///invalid", null, "https://example.test/fixed.png"],
  ["https://example.test/original.png", "https://example.test/original.png", "https://example.test/original.png"],
])("fills only an unusable avatar on email reuse (%s)", async (stored, initial, expected) => {
  resetCoreTables();
  const person = { name: "Synthetic Person", email: "reuse@example.test" };
  // Older records can contain an unusable URL in the stored fallback.
  const first = createContact({
    ...person, metadata: JSON.stringify({ contactProfile: { avatarUrl: stored } }),
  });
  expect(await handleGetContact({ contactId: first.id })).toMatchObject({ resolvedAvatarUrl: initial });

  const reused = await handleCreateContact({ ...person, avatarUrl: "https://example.test/fixed.png" });
  expect(reused.id).toBe(first.id);
  expect(await handleGetContact({ contactId: reused.id })).toMatchObject({ resolvedAvatarUrl: expected });
});

it("fills a supplied avatar on email reuse when the current avatar is a verified Gravatar", async () => {
  resetCoreTables();
  const person = { name: "Synthetic Person", email: "gravatar@example.test" };
  const first = createContact({
    ...person,
    metadata: JSON.stringify({ avatarEnrich: { gravatarVerifiedAt: 123 } }),
  });
  expect(first.resolvedAvatarUrl).toContain("www.gravatar.com/avatar/");
  const avatarUrl = "https://example.test/supplied.png";
  const reused = await handleCreateContact({ ...person, avatarUrl });
  expect(reused.id).toBe(first.id);
  expect(await handleGetContact({ contactId: first.id })).toMatchObject({ resolvedAvatarUrl: avatarUrl });
});

it("fills a whitespace-only stored location on email reuse", async () => {
  resetCoreTables();
  const person = { name: "Synthetic Person", email: "blank@example.test" };
  const first = createContact({
    ...person, metadata: JSON.stringify({ contactProfile: { location: "   ", bio: "Original bio" } }),
  });
  const reused = await handleCreateContact({ ...person, location: "Test City", bio: "Replacement bio" });
  expect(reused.id).toBe(first.id);
  expect(getContactById(first.id)).toMatchObject({ location: "Test City", bio: "Original bio" });
});

it("preserves malformed metadata byte-for-byte when an email match supplies profile details", async () => {
  resetCoreTables();
  const person = { name: "Synthetic Person", email: "malformed@example.test" };
  // SQLite can read this trailing comma during lookup; JSON.parse cannot.
  const metadata = '  { "notes": "Existing note", "custom": 42, }  ';
  const first = createContact({ ...person, metadata });
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const reused = await handleCreateContact({ ...person, location: "Test City", notes: "New note" });
    expect(reused.id).toBe(first.id);
    expect(getContactById(first.id)?.metadata).toBe(metadata);
    expect(warning).toHaveBeenCalledWith("Skipping contact metadata update", "SyntaxError");
  } finally {
    warning.mockRestore();
  }
});

/** Creates a contact without an account and returns its id; neither route may refuse the picture. */
const creators = {
  "the contacts API": async (input: { name: string; location: string; avatarUrl: string }) => {
    const response = await createViaContacts(new NextRequest("http://localhost/api/contacts", {
      method: "POST",
      body: JSON.stringify(input),
    }));
    expect(response.status).toBe(201);
    return (await response.json()).id as string;
  },
  "the agent tool": async (input: { name: string; location: string; avatarUrl: string }) => {
    const response = await POST(new NextRequest("http://localhost/api/agent-tools/invoke", {
      method: "POST",
      headers: { host: "localhost", "content-type": "application/json" },
      body: JSON.stringify({ tool: "create_contact", input }),
    }));
    expect(response.status).toBe(200);
    return (await response.json()).result.id as string;
  },
};

describe.each(Object.entries(creators))("a picture address given to %s", (_route, create) => {
  it.each([
    "HTTPS://Example.test/Photos/Ada.PNG?Size=Large&sig=AbC",
    "Http://example.test/Ada.png",
  ])("is kept and shown as it was given (%s)", async (avatarUrl) => {
    resetCoreTables();
    const id = await create({ name: "Synthetic Person", location: "Test City", avatarUrl });
    expect(JSON.parse(getContactById(id)!.metadata ?? "{}").contactProfile).toEqual({
      location: "Test City", avatarUrl,
    });
    expect(await handleGetContact({ contactId: id })).toMatchObject({
      identities: [], location: "Test City", resolvedAvatarUrl: avatarUrl,
    });
  });

  it.each(["https://", "HTTP://", "https:///a.png", "FILE:///a.png", "ftp://example.test/a.png"])(
    "is skipped while the contact is saved (%s)",
    async (avatarUrl) => {
      resetCoreTables();
      const id = await create({ name: "Synthetic Person", location: "Test City", avatarUrl });
      expect(JSON.parse(getContactById(id)!.metadata ?? "{}").contactProfile).toEqual({ location: "Test City" });
      expect(await handleGetContact({ contactId: id })).toMatchObject({
        location: "Test City", resolvedAvatarUrl: null,
      });
    },
  );
});

it.each([
  ["https://", null, "HTTPS://Example.test/Fixed.PNG?V=Ab", "HTTPS://Example.test/Fixed.PNG?V=Ab"],
  ["https://", null, "https://example.test/fixed.png", "https://example.test/fixed.png"],
  ["https://", null, "http://", null],
  ["HTTPS://example.test/First.png", "HTTPS://example.test/First.png", "https://example.test/other.png", "HTTPS://example.test/First.png"],
])("on email reuse with %s stored (shown: %s), a supplied %s leaves %s shown", async (stored, initial, supplied, expected) => {
  resetCoreTables();
  const person = { name: "Synthetic Person", email: "repair@example.test" };
  const first = createContact({
    ...person, metadata: JSON.stringify({ contactProfile: { avatarUrl: stored, bio: "Original bio" } }),
  });
  expect(await handleGetContact({ contactId: first.id })).toMatchObject({ resolvedAvatarUrl: initial });

  const reused = await handleCreateContact({ ...person, avatarUrl: supplied });
  expect(reused).toMatchObject({ id: first.id, isExisting: true });
  expect(await handleGetContact({ contactId: first.id })).toMatchObject({
    bio: "Original bio", resolvedAvatarUrl: expected,
  });
  expect(JSON.parse(getContactById(first.id)!.metadata!).contactProfile).toEqual({
    avatarUrl: expected ?? stored, bio: "Original bio",
  });
});

describe("the answer about a picture address that was not kept (#561)", () => {
  const person = { name: "Synthetic Person", email: "picture@example.test", location: "Test City" };
  const account = { platform: "x" as const, platformUserId: "synthetic_1", platformHandle: "synthetic_1" };

  it.each([
    ["a new contact", "file:///private/photo.png", {}, false],
    ["a new contact", "HTTPS://", {}, false],
    ["a new contact", "https://example.com:99999/a.png", {}, false],
    ["a new contact", "https://exa mple.test/a.png", {}, false],
    ["a new contact with an account", "https:///a.png", account, false],
    ["a known contact", "ftp://example.test/a.png", {}, true],
    ["a known contact with an account", "https://", account, true],
  ])("names it for %s (%s)", async (_who, avatarUrl, identity, isExisting) => {
    resetCoreTables();
    if (isExisting) await handleCreateContact(person);
    const answer = await handleCreateContact({ ...person, ...identity, avatarUrl });
    expect(answer).toMatchObject({
      isExisting,
      avatarNotSaved: { avatarUrl, reason: "a picture address must be a valid http:// or https:// address with a host" },
    });
    expect(answer.message).toContain(`The picture address "${avatarUrl}" was not kept`);
    expect(answer.message).toContain("upsert_contact_identity");
    expect(await handleGetContact({ contactId: answer.id })).toMatchObject({
      location: "Test City", resolvedAvatarUrl: null,
    });
  });

  it.each([
    ["the email", { email: "picture@example.test" }],
    ["the company", { company: "Synthetic Works" }],
  ])("gives advice that works: the same call with %s and a public address", async (_what, known) => {
    resetCoreTables();
    const sent = { name: "Synthetic Person", ...known };
    const first = await handleCreateContact({ ...sent, avatarUrl: "https://" });
    expect(first.message).toContain("call create_contact again with the same details and a public address");
    const second = await handleCreateContact({ ...sent, avatarUrl: "https://example.test/ada.png" });
    expect(second).toMatchObject({ id: first.id, isExisting: true });
    expect(second).not.toHaveProperty("avatarNotSaved");
    expect(await handleGetContact({ contactId: first.id })).toMatchObject({ resolvedAvatarUrl: "https://example.test/ada.png" });
  });

  it.each([
    ["its account", account],
    ["its email", { email: "picture@example.test" }],
  ])("gives advice that adds no contact when %s found it and another one has its name and company", async (_what, known) => {
    resetCoreTables();
    const sent = { name: "Synthetic Person", company: "Synthetic Works", ...known };
    const { id } = await handleCreateContact(sent);
    createContact({ name: "Synthetic Person", company: "Synthetic Works" });
    const answer = await handleCreateContact({ ...sent, avatarUrl: "https://" });
    expect(answer).toMatchObject({ id, isExisting: true, avatarNotSaved: { avatarUrl: "https://" } });
    expect(answer.message).toContain("call create_contact again with the same details and a public address");
    expect(await handleCreateContact({ ...sent, avatarUrl: "https://example.test/ada.png" })).toMatchObject({ id, isExisting: true });
    expect(await handleGetContact({ contactId: id })).toMatchObject({ resolvedAvatarUrl: "https://example.test/ada.png" });
    expect(listContacts({ pageSize: 100 }).data).toHaveLength(2);
  });

  it("doesn't advise the same call when it would add one more contact of that name at the company", async () => {
    resetCoreTables();
    const sent = { name: "Synthetic Person", company: "Synthetic Works" };
    for (const _ of [1, 2]) createContact(sent);
    const answer = await handleCreateContact({ ...sent, avatarUrl: "https://" });
    expect(answer).toMatchObject({ isExisting: false, possibleDuplicates: [{}, {}], avatarNotSaved: { avatarUrl: "https://" } });
    expect(answer.message).not.toContain("create_contact");
    expect(answer.message).toMatch(/upsert_contact_identity\. A person can upload a picture on the contact's page\.$/);
  });

  it("cuts a long address", async () => {
    resetCoreTables();
    const answer = await handleCreateContact({ ...person, avatarUrl: `data:image/png;base64,${"A".repeat(5_000)}` });
    expect(answer).toMatchObject({ avatarNotSaved: { avatarUrl: expect.stringMatching(/^data:image\/png.{100,110}…$/) } });
    expect(answer.message.length).toBeLessThan(700);
  });

  it.each([undefined, "", "   ", "https://example.test/ada.png", "auto"])(
    "says nothing when there was nothing to keep, or it was kept (%s)",
    async (avatarUrl) => {
      resetCoreTables();
      for (const isExisting of [false, true]) {
        const answer = await handleCreateContact({ ...person, avatarUrl });
        expect(answer.isExisting).toBe(isExisting);
        expect(answer).not.toHaveProperty("avatarNotSaved");
        expect(answer.message).not.toContain("picture address");
      }
    },
  );
});
