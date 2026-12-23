/**
 * What an account shows after a sync, for every combination of who set a value here, what the
 * platform sent before and what it sends now (#754). Every writer runs twice: the second run
 * changes nothing. After each one a restart, an archive import and a promotion must bring
 * nothing back either.
 */
import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/platforms/x/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platforms/x/client")>()),
  getAuthenticatedUser: vi.fn(),
  getFollowing: vi.fn(),
}));
vi.mock("@/lib/platforms/linkedin/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platforms/linkedin/client")>()),
  getConnections: vi.fn(),
}));

import { PATCH } from "@/app/api/contacts/[id]/route";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { backfillIdentityAvatars } from "@/lib/db/backfills/identity-avatars";
import { backfillIdentityProfile } from "@/lib/db/backfills/identity-profile";
import { db } from "@/lib/db/client";
import { migrateIdentityStats } from "@/lib/db/migrate-identity-stats";
import { createContact } from "@/lib/db/queries/contacts";
import { createIdentity } from "@/lib/db/queries/identities";
import { createPlatformAccount } from "@/lib/db/queries/platform-accounts";
import { createWorkflowRun } from "@/lib/db/queries/workflows";
import { contactIdentities } from "@/lib/db/schema";
import { getConnections } from "@/lib/platforms/linkedin/client";
import { syncContactsFromPlatform } from "@/lib/platforms/sync-contacts";
import { syncContactsFromLinkedIn } from "@/lib/platforms/sync-linkedin-contacts";
import { importXArchiveContacts } from "@/lib/platforms/x/archive-import";
import { getAuthenticatedUser, getFollowing, type XUser } from "@/lib/platforms/x/client";
import type { XAnonWebOutcome } from "@/lib/platforms/x/anon-web-transport";
import { hydrateXProfiles } from "@/lib/workflows/pipeline/handlers/hydrate-x-profiles";
import { promoteSnowballCandidate } from "@/lib/workflows/snowball-candidate-promote";
import { recordSnowballCandidateFailure } from "@/lib/workflows/snowball-candidates";
import { resetCoreTables } from "@/test/db";

type Field = "headline" | "bio" | "location" | "websiteUrl" | "avatarUrl";
/** A and B and C come from the platform, T is typed here. */
type Tag = "A" | "B" | "C" | "T";

const X_ID = "42";
const LINKEDIN_ID = "test-person";

function value(platform: "x" | "linkedin", field: Field, tag: Tag): string {
  if (field === "websiteUrl") return `https://site-${tag.toLowerCase()}.example`;
  if (field === "avatarUrl") {
    if (tag === "T") return "https://pictures.example/t.png";
    return `https://${platform === "x" ? "pbs.twimg.com" : "media.licdn.com"}/${tag}.png`;
  }
  return `${field} ${tag}`;
}

function account(platform: "x" | "linkedin"): string {
  return createPlatformAccount({ platform, displayName: "Owner", authType: "oauth" }).id;
}

function xUser(fields: readonly Field[], tag: Tag | null): XUser {
  const sent = (field: Field) => (tag && fields.includes(field) ? value("x", field, tag) : undefined);
  return {
    id: X_ID, name: "Test Person", username: "testperson",
    description: sent("bio"), location: sent("location"), url: sent("websiteUrl"),
    profile_image_url: sent("avatarUrl"),
  };
}

type Writer = {
  name: string;
  platform: "x" | "linkedin";
  fields: readonly Field[];
  /** Runs before the first sync, for a writer that adds no contacts itself. */
  prepare?: () => void;
  sync: (tag: Tag | null) => Promise<void>;
};

const xSync: Writer = {
  name: "X contact sync",
  platform: "x",
  fields: ["bio", "location", "websiteUrl", "avatarUrl"],
  async sync(tag) {
    vi.mocked(getAuthenticatedUser).mockResolvedValue({ id: "1", name: "Owner", username: "owner" });
    vi.mocked(getFollowing).mockResolvedValue({ data: [xUser(this.fields, tag)] });
    expect((await syncContactsFromPlatform(account("x"))).errors).toEqual([]);
  },
};

const linkedInSync: Writer = {
  name: "LinkedIn connections sync",
  platform: "linkedin",
  fields: ["headline", "avatarUrl"],
  async sync(tag) {
    vi.mocked(getConnections).mockResolvedValue({
      elements: [{
        id: LINKEDIN_ID, localizedFirstName: "Test", localizedLastName: "Person", vanityName: LINKEDIN_ID,
        ...(tag ? {
          localizedHeadline: value("linkedin", "headline", tag),
          profilePicture: { "displayImage~": { elements: [{ identifiers: [{ identifier: value("linkedin", "avatarUrl", tag) }] }] } },
        } : {}),
      }],
      paging: { start: 0, count: 50, total: 1 },
    });
    expect((await syncContactsFromLinkedIn(account("linkedin"))).errors).toEqual([]);
  },
};

const xHydration: Writer = {
  name: "X profile hydration",
  platform: "x",
  // Without a picture: an account that has one is complete and isn't looked up again.
  fields: ["bio", "location", "websiteUrl"],
  prepare() {
    const contact = createContact({ name: "Test Person" });
    createIdentity({ contactId: contact.id, platform: "x", platformUserId: X_ID, isPrimary: 1 });
  },
  async sync(tag) {
    expect(await hydrate({ status: "hydrated", user: xUser(this.fields, tag) })).toMatchObject([{ status: "updated" }]);
  },
};

async function hydrate(outcome: XAnonWebOutcome) {
  // An account read, or not found, in the last 30 days isn't read again.
  const { profileHydratedAt: _at, profileHydrationMiss: _miss, ...data } =
    (JSON.parse(stored().platformData ?? "{}") ?? {}) as Record<string, unknown>;
  setPlatformData(data);
  const report = await hydrateXProfiles(
    [stored().contactId],
    {
      workflowRunId: "run-1", stepId: "hydrate", trigger: "template", forcePersona: false,
      personaStale: false, fetchImpl: fetch, env: process.env, appendThreadMessage: async () => undefined,
    },
    undefined,
    async (requests) => new Map(requests.map(({ userId }) => [userId, outcome])),
  );
  return report.outcomes;
}

const WRITERS = [xSync, linkedInSync, xHydration];

function stored() {
  const rows = db.select().from(contactIdentities).all();
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

function shown(fields: readonly Field[]) {
  const row = stored();
  return Object.fromEntries(fields.map((field) => [field, row[field] || null]));
}

/** Everything but the times, to compare two runs. */
function withoutTimes() {
  const { updatedAt: _u, lastSyncedAt: _l, statsUpdatedAt: _s, platformData, ...row } = stored();
  const { profileHydratedAt: _h, ...data } = JSON.parse(platformData ?? "{}") as Record<string, unknown>;
  return { ...row, data };
}

function setPlatformData(data: Record<string, unknown>) {
  db.update(contactIdentities)
    .set({ platformData: JSON.stringify(data) })
    .where(eq(contactIdentities.id, stored().id))
    .run();
}

type Editor = {
  name: string;
  result: "T" | "empty";
  fields: readonly Field[];
  /** The tool fills only an empty field. */
  onlyWhenEmpty?: boolean;
  edit: (writer: Writer, fields: Field[]) => Promise<void>;
};

const TEXT_FIELDS = ["headline", "bio", "location", "websiteUrl"] as const;

async function tool(name: string, input: Record<string, unknown>) {
  await invokeAgentTool(name, input, {});
}

/** The fields as the contact routes and tools name them. */
function contactInput(writer: Writer, fields: Field[], tag: Tag | null) {
  return Object.fromEntries(fields.map((field) => [
    field === "websiteUrl" ? "website" : field, tag ? value(writer.platform, field, tag) : "",
  ]));
}

async function patchContact(body: Record<string, unknown>) {
  const { contactId } = stored();
  const res = await PATCH(
    new NextRequest(`http://localhost/api/contacts/${contactId}`, { method: "PATCH", body: JSON.stringify(body) }),
    { params: Promise.resolve({ id: contactId }) },
  );
  expect(res.status).toBe(200);
}

const upsertInput = (writer: Writer, fields: Field[], tag: Tag | null) => ({
  id: stored().id,
  contactId: stored().contactId,
  ...Object.fromEntries(fields.map((field) => [field, tag ? value(writer.platform, field, tag) : ""])),
});

const EDITORS: Editor[] = [
  {
    name: "a person types", result: "T", fields: TEXT_FIELDS,
    edit: (writer, fields) => patchContact(contactInput(writer, fields, "T")),
  },
  {
    name: "a person clears", result: "empty", fields: TEXT_FIELDS,
    edit: (writer, fields) => patchContact(contactInput(writer, fields, null)),
  },
  {
    name: "update_contact sets", result: "T", fields: TEXT_FIELDS,
    edit: (writer, fields) =>
      tool("update_contact", { contactId: stored().contactId, ...contactInput(writer, fields, "T") }),
  },
  {
    name: "upsert_contact_identity sets", result: "T", fields: [...TEXT_FIELDS, "avatarUrl"],
    edit: (writer, fields) => tool("upsert_contact_identity", upsertInput(writer, fields, "T")),
  },
  {
    name: "upsert_contact_identity clears", result: "empty", fields: TEXT_FIELDS,
    edit: (writer, fields) => tool("upsert_contact_identity", upsertInput(writer, fields, null)),
  },
  {
    name: "enrich_contact fills", result: "T", fields: TEXT_FIELDS, onlyWhenEmpty: true,
    edit: (writer, fields) =>
      tool("enrich_contact", { contactId: stored().contactId, ...contactInput(writer, fields, "T") }),
  },
  {
    name: "create_contact fills", result: "T", fields: [...TEXT_FIELDS, "avatarUrl"], onlyWhenEmpty: true,
    edit: (writer, fields) =>
      tool("create_contact", {
        name: "Test Person", platform: writer.platform, platformUserId: stored().platformUserId,
        ...contactInput(writer, fields, "T"),
      }),
  },
];

/** What must bring nothing back: the steps at start, an archive import, a promotion. */
function restartAndImport(writer: Writer) {
  const restart = () => {
    backfillIdentityAvatars();
    backfillIdentityProfile();
    migrateIdentityStats();
  };
  restart();
  if (writer.platform === "x") {
    const flags = { follower: true, following: true };
    expect(importXArchiveContacts([{ accountId: X_ID, userLink: null, ...flags }]).errors).toEqual([]);
  } else {
    const candidate = recordSnowballCandidateFailure({
      run: createWorkflowRun({ workflowType: "search", status: "running", trigger: "template" }),
      candidateName: "Test Person",
      profileUrl: `https://www.linkedin.com/in/${LINKEDIN_ID}/`,
      reason: "profile_name_missing",
      message: "No visible profile name",
    })!;
    promoteSnowballCandidate(candidate.id, { confirmed: true });
  }
  restart();
}

const LAST = [null, "A"] as const;
const named = (tag: Tag | null) => tag ?? "nothing";

/** As a version before this change left the row: without what it notes about its values. */
function forgetNotes() {
  const { signalsProfile: _notes, ...data } = JSON.parse(stored().platformData ?? "{}") as Record<string, unknown>;
  setPlatformData(data);
}

describe.each(WRITERS)("$name and values set here (#754)", (writer) => {
  beforeEach(() => {
    resetCoreTables();
    vi.clearAllMocks();
  });

  async function start(last: Tag | null, editor: Editor | null, isOld = false) {
    writer.prepare?.();
    await writer.sync(last);
    const edited = editor ? writer.fields.filter((field) => editor.fields.includes(field)) : [];
    if (editor) await editor.edit(writer, edited);
    if (isOld) forgetNotes();
    return edited;
  }

  const cases = [null, ...EDITORS].flatMap((editor) =>
    LAST.filter((last) => !(editor?.onlyWhenEmpty && last)).flatMap((last) =>
      ([null, "A", "B", "T"] as const).map((now) => ({
        who: editor?.name ?? "nobody changes it", editor, last, now,
        title: `${editor?.name ?? "nobody changes it"}, before: ${named(last)}, now: ${named(now)}`,
      })),
    ),
  );

  it.each(cases)("$title", async ({ editor, last, now }) => {
    const edited = await start(last, editor);
    const expected = (sent: Tag | null) =>
      Object.fromEntries(writer.fields.map((field) => {
        if (edited.includes(field) && editor!.result === "T") return [field, value(writer.platform, field, "T")];
        // Clearing an empty field is no edit.
        if (edited.includes(field) && last) return [field, null];
        const tag = sent ?? last;
        return [field, tag && value(writer.platform, field, tag)];
      }));

    await writer.sync(now);
    expect(shown(writer.fields)).toEqual(expected(now));
    const first = withoutTimes();
    await writer.sync(now);
    expect(withoutTimes()).toEqual(first);
    restartAndImport(writer);
    expect(shown(writer.fields)).toEqual(expected(now));

    // The platform moves on. A typed value stays, also when the platform had sent the same text.
    await writer.sync("C");
    expect(shown(writer.fields)).toEqual(expected("C"));
    await writer.sync(null);
    expect(shown(writer.fields)).toEqual(expected("C"));
  });

  const oldCases = [null, ...EDITORS.slice(0, 2), EDITORS[3]!].flatMap((editor) =>
    LAST.flatMap((last) => ([null, "A", "B"] as const).map((now) => ({
      editor, last, now,
      title: `${editor?.name ?? "nobody changes it"}, before: ${named(last)}, now: ${named(now)}`,
    }))),
  );

  it.each(oldCases)("data from an earlier version: $title", async ({ editor, last, now }) => {
    const edited = await start(last, editor, true);
    const before = shown(writer.fields);
    await writer.sync(now);
    const after = shown(writer.fields);
    for (const field of writer.fields) {
      const sent = now && value(writer.platform, field, now);
      const isEdited = edited.includes(field);
      if (field === "headline" && isEdited && (last || editor!.result === "T")) {
        // The LinkedIn sync always stored the headline it got, so an edit is known.
        expect(after[field]).toBe(before[field]);
      } else if (before[field] === null) {
        expect(after[field]).toBe(sent);
      } else if ((field === "headline" || field === "avatarUrl") && !isEdited) {
        expect(after[field]).toBe(sent ?? before[field]);
      } else {
        // Not known who set it: it stays.
        expect(after[field]).toBe(before[field]);
      }
    }
    await writer.sync(now);
    expect(shown(writer.fields)).toEqual(after);
    restartAndImport(writer);
    expect(shown(writer.fields)).toEqual(after);
  });
});

describe("a profile value inside the account's data (#754)", () => {
  beforeEach(() => {
    resetCoreTables();
    vi.clearAllMocks();
  });

  const importOrPromote: Record<string, (writer: Writer) => void | Promise<void>> = {
    "an import or a promotion": restartAndImport,
    "a tool that sends the data": async () => {
      const { id, contactId, platformData } = stored();
      await tool("upsert_contact_identity", { id, contactId, platformData: { ...JSON.parse(platformData ?? "{}"), seen: 1 } });
    },
    "a hydration": () => {
      // An account with its name and picture is complete and isn't read again.
      db.update(contactIdentities).set({ displayName: null }).where(eq(contactIdentities.id, stored().id)).run();
      return xHydration.sync("A");
    },
  };

  it.each(
    WRITERS.slice(0, 2).flatMap((writer) => Object.keys(importOrPromote).filter((by) =>
      by !== "a hydration" || writer.platform === "x").flatMap((by) =>
      (["typed", "cleared"] as const).map((state) => ({ writer, by, state, name: writer.platform })))),
  )("$name: $by brings no newer value over a $state one", async ({ writer, by, state }) => {
    const field = writer.platform === "x" ? "bio" : "headline";
    await writer.sync("A");
    await patchContact({ [field]: state === "typed" ? value(writer.platform, field, "T") : "" });
    setPlatformData({ ...JSON.parse(stored().platformData!), [field]: value(writer.platform, field, "B") });
    await importOrPromote[by]!(writer);
    expect(stored()[field] || null).toBe(state === "typed" ? value(writer.platform, field, "T") : null);
  });

  it("follows the platform while nobody changed the field here", async () => {
    await xSync.sync("A");
    const { id, contactId } = stored();
    await tool("upsert_contact_identity", { id, contactId, platformData: { bio: "bio B" } });
    expect(stored().bio).toBe("bio B");
    await xSync.sync("C");
    expect(stored().bio).toBe("bio C");
  });

  it.each([
    ["an archive import", () => restartAndImport(xSync)],
    ["an enrichment that finds nothing", async () => {
      expect(await hydrate({ status: "miss", missStatus: "not_found" })).toMatchObject([{ status: "skipped" }]);
      expect(JSON.parse(stored().platformData!)).toHaveProperty("profileHydrationMiss");
    }],
  ])("%s does not bring back an older value that is still in the data", async (_name, writeBack) => {
    xHydration.prepare!();
    const { id, contactId } = stored();
    await tool("upsert_contact_identity", { id, contactId, platformData: { bio: "bio A" } });
    await xHydration.sync("B");
    expect(JSON.parse(stored().platformData!).bio).toBe("bio A");
    expect(stored().bio).toBe("bio B");
    await writeBack();
    expect(stored().bio).toBe("bio B");
    await xHydration.sync("C");
    expect(stored().bio).toBe("bio C");
  });

  it.each(WRITERS)("$name works on an account whose stored data is JSON null", async (writer) => {
    writer.prepare?.();
    await writer.sync("A");
    const field = writer.platform === "x" ? "bio" : "headline";
    const setNull = () =>
      db.update(contactIdentities).set({ platformData: "null" }).where(eq(contactIdentities.id, stored().id)).run();
    setNull();
    await writer.sync("A");
    expect(stored()[field]).toBe(value(writer.platform, field, "A"));
    setNull();
    await patchContact({ [field]: "" });
    await writer.sync("B");
    expect(stored()[field] || null).toBeNull();
  });

  it("gives way to the value that the same call sets", async () => {
    await xSync.sync("A");
    const { id, contactId } = stored();
    await tool("upsert_contact_identity", { id, contactId, bio: "bio T", platformData: { bio: "bio B" } });
    expect(stored().bio).toBe("bio T");
    await xSync.sync("C");
    expect(stored().bio).toBe("bio T");
  });
});

describe("a restart after an earlier version (#754)", () => {
  beforeEach(() => {
    resetCoreTables();
    vi.clearAllMocks();
  });

  it("leaves a headline empty that was cleared before the update", async () => {
    await linkedInSync.sync("A");
    await patchContact({ headline: "" });
    forgetNotes();
    restartAndImport(linkedInSync);
    expect(shown(["headline"])).toEqual({ headline: null });
  });

  it("changes a row once at most, and still fills the counts", () => {
    const contact = createContact({ name: "Test Person" });
    const rows = [
      // Complete, cleared, typed, and one whose counts were never copied to the columns.
      { platform: "linkedin", headline: "headline A", platformData: { headline: "headline A" } },
      { platform: "linkedin", headline: null, platformData: { headline: "headline A" } },
      { platform: "linkedin", headline: "headline T", platformData: { headline: "headline A" } },
      { platform: "x", bio: null, platformData: { bio: "bio A", followers_count: 9, tweet_count: 3 } },
    ] as const;
    db.insert(contactIdentities).values(rows.map((row, index) => ({
      ...row, id: `row-${index}`, contactId: contact.id, platformUserId: `user-${index}`,
      platformData: JSON.stringify(row.platformData), statsUpdatedAt: index < 3 ? 5 : null, updatedAt: 5,
    }))).run();
    const all = () => db.select().from(contactIdentities).orderBy(contactIdentities.id).all();
    const restart = () => {
      backfillIdentityAvatars();
      backfillIdentityProfile();
      migrateIdentityStats();
      return all();
    };

    const before = all();
    const first = restart();
    expect(first.slice(0, 3)).toEqual(before.slice(0, 3));
    expect(first[3]).toMatchObject({ bio: null, followersCount: 9, postsCount: 3 });
    expect(restart()).toEqual(first);
  });
});

describe("the LinkedIn address of an account (#754)", () => {
  beforeEach(() => {
    resetCoreTables();
    vi.clearAllMocks();
  });

  it("stays when LinkedIn sends none", async () => {
    await linkedInSync.sync("A");
    const { platformUrl, platformHandle } = stored();
    expect(platformUrl).toBe(`https://linkedin.com/in/${LINKEDIN_ID}`);
    vi.mocked(getConnections).mockResolvedValue({
      elements: [{ id: LINKEDIN_ID, localizedFirstName: "Test", localizedLastName: "Person" }],
      paging: { start: 0, count: 50, total: 1 },
    });
    expect((await syncContactsFromLinkedIn(account("linkedin"))).errors).toEqual([]);
    expect(stored()).toMatchObject({ platformUrl, platformHandle });
  });
});
