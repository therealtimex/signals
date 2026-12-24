import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { createContactChannel } from "@/lib/db/queries/contact-channels";
import { archiveContact, createContact, deleteContact, getContactById, updateContact } from "@/lib/db/queries/contacts";
import { createTemplate } from "@/lib/db/queries/workflow-templates";
import { createIdentity } from "@/lib/db/queries/identities";
import { contactChannels, contactIdentities, contacts } from "@/lib/db/schema";
import * as provisioning from "@/lib/rtx/cli-provisioning";
import * as sessions from "@/lib/rtx/runtime-sessions";
import * as threads from "@/lib/rtx/template-thread";
import { needsOwnDecision } from "@/lib/workflows/dedupe-template";
import { resetCoreTables } from "@/test/db";
import { googleWays, resetGoogleTables, type GoogleCard } from "@/test/google-cards";
import { mergeContacts, resolveSurvivingContactId } from "./merge";
import { buildDedupeReview } from "./review";
import { runDedupeMerge } from "./run-merge";
import { runScheduledDedupeMerge } from "./scheduled-merge";

const google = vi.hoisted(() => ({ people: [] as unknown[] }));
vi.mock("@/lib/platforms/gmail/client", () => ({ getGoogleContacts: vi.fn(async () => ({ connections: google.people })) }));

const add = (name: string, email?: string) => createContact({ name, email }).id;
/** Whether the contact is there, and which one it is by now. */
const where = (id: string) => {
  const contact = getContactById(id);
  return contact && { archived: JSON.parse(contact.metadata ?? "{}").archived ?? 0, is: resolveSurvivingContactId(id) };
};
const isLive = (id: string) => !JSON.parse(getContactById(id)!.metadata ?? "{}").archived;
const pair = (email: string) => ({ primaryContactId: add("Ann Lee", email), secondaryContactIds: [add("Ann Lee", email)] });
/** Merges the contact into somebody the search never showed. */
const mergeElsewhere = (id: string) => {
  const anna = add("Anna Hill");
  mergeContacts({ primaryContactId: anna, secondaryContactIds: [id] });
  return anna;
};
const changed = { ok: false, errorCode: "group_changed" };

describe("a contact that was merged, archived or deleted since the search", () => {
  beforeEach(() => {
    resetCoreTables();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  /** What happens to a contact of the group after the search: to the one that is kept, or to the last other one. */
  const changes: { what: string; change: (kept: string, last: string) => void; errorCode?: string }[] = [
    { what: "the kept one merged elsewhere", change: (kept) => mergeElsewhere(kept) },
    { what: "the kept one archived", change: (kept) => archiveContact(kept, "test") },
    { what: "the kept one deleted", change: (kept) => deleteContact(kept), errorCode: "not_found" },
    { what: "another one merged elsewhere", change: (_, last) => mergeElsewhere(last) },
    { what: "another one archived", change: (_, last) => archiveContact(last, "test") },
    {
      what: "another one renamed to somebody else, then archived",
      change: (_, last) => {
        updateContact(last, { name: "Bob Hill", firstName: "Bob", lastName: "Hill" });
        archiveContact(last, "test");
      },
    },
    { what: "another one deleted", change: (_, last) => deleteContact(last) },
  ];
  const everyWay = (["one card", "Merge all", "schedule"] as const).flatMap((from) => [2, 3].map((size) => ({ from, size })));

  it.each(everyWay.flatMap((way) => changes.map((change) => ({ ...way, ...change }))))("$from, $size contacts, $what", async ({ from, size, change, errorCode = "group_changed" }) => {
    const [kept, ...others] = ["A. Hill", "Alice Hill", "Alice Hill"].slice(0, size).map((name) => add(name, "hill@example.com")) as [string, ...string[]];
    change(kept, others.at(-1)!);
    const before = [kept, ...others].map(where);

    const group = { primaryContactId: kept, secondaryContactIds: others };
    const refused = { ok: false, errorCode };
    if (from === "one card") {
      expect(await runDedupeMerge({ groups: [group] })).toMatchObject({ merged: 0, failed: 1, groups: [refused] });
    } else {
      const startedBy = from === "schedule" ? "schedule" : "panel";
      expect(await runDedupeMerge({ groups: [group, pair("one@example.com")], startedBy })).toMatchObject({ merged: 1, failed: 1, groups: [refused, { ok: true }] });
    }
    // Nobody of the group went anywhere.
    expect([kept, ...others].map(where)).toEqual(before);
  });

  it("the schedule: while it waits for RealTimeX between its search and its merges", async () => {
    const { primaryContactId, secondaryContactIds: [other] } = pair("one@example.com");
    // The schedule keeps the one with the higher score.
    db.update(contacts).set({ enrichmentScore: 90 }).where(eq(contacts.id, primaryContactId)).run();
    const template = createTemplate({ name: "Deduplicate", templateType: "pruning", config: JSON.stringify({ tiers: [1] }) });
    vi.stubEnv("RTX_APP_ID", "signals-test");
    vi.spyOn(provisioning, "ensureRtxWorkspace").mockResolvedValue("signals");
    vi.spyOn(sessions, "appendRtxThreadMessage").mockResolvedValue(undefined as never);
    let anna = "";
    vi.spyOn(threads, "getOrCreateTemplateThread").mockImplementation(async () => {
      anna = mergeElsewhere(primaryContactId);
      return { threadSlug: "thread" } as never;
    });

    expect(await runScheduledDedupeMerge({ templateId: template.id })).toMatchObject({ threadPath: "/workspace/signals/t/thread", merged: 0, failed: 1 });
    expect(resolveSurvivingContactId(primaryContactId)).toBe(anna);
    expect(isLive(other!)).toBe(true);
  });

  it.each(everyWay)("$from, $size contacts, the same merge again is only reported", async ({ from, size }) => {
    const [kept, ...others] = Array.from({ length: size }, () => add("Ann Lee", "ann@example.com")) as [string, ...string[]];
    const group = { primaryContactId: kept, secondaryContactIds: others };
    let times = 0;
    const again = () => runDedupeMerge({ groups: from === "one card" ? [group] : [group, pair(`pair-${times++}@example.com`)], foundWith: { tiers: [1] }, startedBy: from === "schedule" ? "schedule" : "panel" });
    const extra = from === "one card" ? 0 : 1;
    mergeContacts({ primaryContactId: kept, secondaryContactIds: others.slice(1) });
    // A part of it was done.
    expect(await again()).toMatchObject({ merged: 1 + extra, alreadyMerged: size - 2, failed: 0 });
    expect(await again()).toMatchObject({ merged: extra, alreadyMerged: size - 1, failed: 0 });
    // Now the kept one went on to somebody else, so it isn't the same merge any more.
    mergeElsewhere(kept);
    expect(await again()).toMatchObject({ merged: extra, alreadyMerged: 0, groups: [changed, ...(extra ? [{ ok: true }] : [])] });
  });

  it("groups that overlap in one request don't pass anybody on", async () => {
    const [ann, both, lee] = [["ann@example.com"], ["ann@example.com", "lee@example.com"], ["lee@example.com"]].map(([first, second]) => {
      const id = add("Ann Lee", first);
      if (second) createContactChannel({ contactId: id, channelType: "email", value: second, source: "test" });
      return id;
    });
    // The search shows all three as one group, so neither half is what it shows.
    const halves = [{ primaryContactId: ann!, secondaryContactIds: [both!] }, { primaryContactId: both!, secondaryContactIds: [lee!] }];
    expect(await runDedupeMerge({ groups: halves })).toMatchObject({ merged: 0, failed: 2, groups: [changed, changed] });
    const twice = [{ primaryContactId: ann!, secondaryContactIds: [both!, lee!] }, { primaryContactId: both!, secondaryContactIds: [lee!, add("Bob Hill")] }];
    expect(await runDedupeMerge({ groups: twice })).toMatchObject({ merged: 2, failed: 1, groups: [{ ok: true }, changed] });
    expect(resolveSurvivingContactId(twice[1]!.secondaryContactIds[1]!)).toBe(twice[1]!.secondaryContactIds[1]!);
  });

  it("reads a group with more contacts than SQLite takes values", async () => {
    const rows = Array.from({ length: 33_000 }, (_, i) => ({ id: `many-${i}`, name: "Ann Lee" }));
    for (let at = 0; at < rows.length; at += 1000) db.insert(contacts).values(rows.slice(at, at + 1000)).run();
    archiveContact("many-32999", "test");
    expect(await runDedupeMerge({ groups: [{ primaryContactId: "many-0", secondaryContactIds: rows.slice(1).map(({ id }) => id) }] })).toMatchObject({ merged: 0, groups: [changed] });
  }, 60_000);
});

describe("a contact that can be somebody else since the search", () => {
  const HOME = "home@example.com";
  const bringCard = (given: string, extra: Partial<GoogleCard> = {}) => googleWays(google)[0]!.bring({ shown: `${given} Hill`, given, family: "Hill", emails: [HOME], company: "Newco", id: given, ...extra });
  const name = (id: string) => getContactById(id)!.name;

  beforeEach(() => {
    resetGoogleTables();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  // For the unsure card somebody else has the address from the start, so a person decides about each two.
  const ways = ["one card", "unsure card", "Merge all", "schedule"] as const;
  type Way = (typeof ways)[number];
  const isAlone = (from: Way) => from.endsWith("card");
  /** Searches, lets something happen, and merges what was found: this group alone, all, or as the schedule. */
  async function searchThenMerge(from: Way, happens: () => unknown, contactIds: string[]) {
    if (from !== "schedule") {
      const groups = (await buildDedupeReview({ tiers: [1] })).groups.map((group) => ({ ...group, isClear: !needsOwnDecision(group) }));
      await happens();
      return runDedupeMerge({ groups: from === "Merge all" ? groups : groups.filter(({ members }) => members.every((member) => contactIds.includes(member.contactId))) });
    }
    const template = createTemplate({ name: "Deduplicate", templateType: "pruning", config: JSON.stringify({ tiers: [1] }) });
    vi.stubEnv("RTX_APP_ID", "signals-test");
    vi.spyOn(provisioning, "ensureRtxWorkspace").mockResolvedValue("signals");
    vi.spyOn(sessions, "appendRtxThreadMessage").mockResolvedValue(undefined as never);
    vi.spyOn(threads, "getOrCreateTemplateThread").mockImplementation(async () => {
      await happens();
      return { threadSlug: "thread" } as never;
    });
    return (await runScheduledDedupeMerge({ templateId: template.id }))!;
  }

  type Change = [what: string, happens: (ids: { alice: string; nameless: string }) => unknown];
  const others: Change[] = [
    ["an import names it", async ({ nameless }) => {
      await bringCard("Bob");
      expect(name(nameless)).toBe("Bob Hill");
    }],
    ["another person was merged into it", ({ nameless }) => mergeContacts({ primaryContactId: nameless, secondaryContactIds: [add("Bob Hill")] })],
    ["another person was merged into it through somebody", ({ nameless }) => {
      const between = add("Unknown");
      mergeContacts({ primaryContactId: between, secondaryContactIds: [add("Bob Hill")] });
      mergeContacts({ primaryContactId: nameless, secondaryContactIds: [between] });
    }],
    ["it got another name as an alias", ({ nameless }) => updateContact(nameless, { aliases: JSON.stringify(["Bob Hill"]) })],
    ["another person was merged into the one with a name", ({ alice }) => {
      mergeContacts({ primaryContactId: alice, secondaryContactIds: [add("Bob Hill")] });
      expect(getContactById(alice)).toMatchObject({ name: "Alice Hill", firstName: "Alice", lastName: "Hill" });
    }],
    ["another first name was entered", ({ alice }) => {
      db.update(contacts).set({ firstName: "Bob", lastName: "Hill" }).where(eq(contacts.id, alice)).run();
      expect(name(alice)).toBe("Alice Hill");
    }],
    ["it doesn't have the address any more", ({ nameless }) => db.delete(contactChannels).where(and(eq(contactChannels.contactId, nameless), eq(contactChannels.valueNormalized, HOME))).run()],
  ];
  const sameAsBefore: Change[] = [
    ["a new company, title and picture", ({ alice }) => updateContact(alice, { company: "Newco", title: "CEO", avatarUrl: "https://example.com/a.png" })],
    ["another address and a phone number", ({ nameless }) => {
      createContactChannel({ contactId: nameless, channelType: "email", value: "new@example.com", source: "test" });
      createContactChannel({ contactId: nameless, channelType: "phone", value: "+1 555 0100", source: "test" });
    }],
    ["an import that enters the first and last name of the same name", async ({ alice }) => {
      expect(getContactById(alice)).toMatchObject({ firstName: null, lastName: null });
      await bringCard("Alice");
      expect(getContactById(alice)).toMatchObject({ name: "Alice Hill", firstName: "Alice", lastName: "Hill", company: "Newco" });
    }],
  ];
  const couple = (from?: Way) => {
    if (from === "unsure card") add("Carl Hill", HOME);
    return { alice: add("Alice Hill", HOME), nameless: add(HOME, HOME), ann: pair("one@example.com") };
  };

  it.each(ways.flatMap((from) => others.map(([what, happens]) => ({ from, what, happens }))))("$from: $what", async ({ from, happens }) => {
    const { ann, ...ids } = couple(from);
    const result = await searchThenMerge(from, () => happens(ids), Object.values(ids));
    expect(result).toMatchObject({ merged: isAlone(from) ? 0 : 1, failed: 1, groups: expect.arrayContaining([expect.objectContaining(changed)]) });
    expect([isLive(ids.alice), isLive(ids.nameless)]).toEqual([true, true]);
    expect(isLive(ann.primaryContactId) && isLive(ann.secondaryContactIds[0]!)).toBe(isAlone(from));
  });

  it.each(ways.flatMap((from) => sameAsBefore.map(([what, happens]) => ({ from, what, happens }))))("$from, still merged: $what", async ({ from, happens }) => {
    const { ann: _, ...ids } = couple(from);
    db.update(contacts).set({ firstName: null, lastName: null }).where(eq(contacts.id, ids.alice)).run();
    expect(await searchThenMerge(from, () => happens(ids), Object.values(ids))).toMatchObject({ merged: isAlone(from) ? 1 : 2, failed: 0 });
    expect(isLive(ids.alice)).not.toBe(isLive(ids.nameless));
  });

  // Nothing changes in the group itself, but a new search is no longer sure.
  const outsiders: Change[] = [
    ["somebody else gets the address", () => createContactChannel({ contactId: add("Bob Hill"), channelType: "email", value: HOME, source: "test" })],
    ["it gets an address that somebody else has", ({ nameless }) => {
      add("Bob Hill", "bob@example.com");
      createContactChannel({ contactId: nameless, channelType: "email", value: "bob@example.com", source: "test" });
    }],
  ];
  it.each(ways.filter((from) => from !== "unsure card").flatMap((from) => outsiders.map(([what, happens]) => ({ from, what, happens }))))("$from: $what", async ({ from, happens }) => {
    const { ann, ...ids } = couple(from);
    const result = await searchThenMerge(from, () => happens(ids), Object.values(ids));
    expect(result).toMatchObject({ merged: isAlone(from) ? 0 : 1, failed: 1, groups: expect.arrayContaining([expect.objectContaining(changed)]) });
    expect([isLive(ids.alice), isLive(ids.nameless)]).toEqual([true, true]);
    expect([ann.primaryContactId, ...ann.secondaryContactIds].filter(isLive)).toHaveLength(isAlone(from) ? 2 : 1);
  });

  it("one card that the search wasn't sure about is merged as somebody decided, whoever else comes to the address", async () => {
    const [alice, bob] = [add("Alice Hill", HOME), add("Bob Hill", HOME)];
    expect(await searchThenMerge("one card", () => add("Carl Hill", HOME), [alice, bob])).toMatchObject({ merged: 1, failed: 0 });
    expect(isLive(alice)).not.toBe(isLive(bob));
  });

  it.each(ways.filter((from) => from !== "unsure card"))("%s: one of them doesn't have the account any more", async (from) => {
    const ids = ["Alice Hill", "Bob Stone"].map((who, i) => {
      const id = add(who);
      createIdentity({ contactId: id, platform: "x", platformUserId: `u${i}`, platformHandle: "@alice" });
      return id;
    });
    const loses = () => db.update(contactIdentities).set({ platformHandle: "@bob" }).where(eq(contactIdentities.contactId, ids[1]!)).run();
    expect(await searchThenMerge(from, loses, ids)).toMatchObject({ merged: 0, failed: 1, groups: [changed] });
    expect(ids.every(isLive)).toBe(true);
  });

  it.each(ways.filter((from) => from !== "unsure card"))("%s: both got the same other name", async (from) => {
    const { ann: _, ...ids } = couple();
    // They are found as one person again, but as another one than was shown.
    const renames = () => Object.values(ids).forEach((id) => updateContact(id, { name: "Bob Hill", firstName: "Bob", lastName: "Hill" }));
    expect(await searchThenMerge(from, renames, Object.values(ids))).toMatchObject({ failed: 1, groups: expect.arrayContaining([expect.objectContaining(changed)]) });
    expect(Object.values(ids).every(isLive)).toBe(true);
  });

  it("the same request again is only reported, and merges nobody who came in the meantime", async () => {
    const { alice } = couple();
    const { groups } = await buildDedupeReview({ tiers: [1] });
    expect(await runDedupeMerge({ groups })).toMatchObject({ merged: 2, failed: 0 });
    mergeContacts({ primaryContactId: alice, secondaryContactIds: [add("Zoe Adler")] });
    expect(await runDedupeMerge({ groups })).toMatchObject({ merged: 0, alreadyMerged: 2, failed: 0 });
  });

  it("without a state only looks whether they are there, as for whoever decides without a search", async () => {
    const { alice, nameless } = couple();
    updateContact(nameless, { name: "Bob Hill", firstName: "Bob", lastName: "Hill" });
    expect(await runDedupeMerge({ groups: [{ primaryContactId: alice, secondaryContactIds: [nameless] }] })).toMatchObject({ merged: 1, failed: 0 });
  });
});
