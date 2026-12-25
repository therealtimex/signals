import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, inArray } from "drizzle-orm";
import Database from "better-sqlite3";
import { db, dbPath } from "@/lib/db/client";
import { archiveContact, createContact, deleteContact, getContactById, restoreContact, updateContact } from "@/lib/db/queries/contacts";
import { createContactChannel } from "@/lib/db/queries/contact-channels";
import { createIdentity } from "@/lib/db/queries/identities";
import { createOrg } from "@/lib/db/queries/orgs";
import { createContactEmployment } from "@/lib/db/queries/contact-employments";
import { getWorkflowRun, listWorkflowSteps } from "@/lib/db/queries/workflows";
import { contactChannels, contactIdentities, contacts, workflowRuns } from "@/lib/db/schema";
import { needsOwnDecision } from "@/lib/workflows/dedupe-template";
import { resetCoreTables } from "@/test/db";
import { crowded, store } from "@/test/duplicate-search/crowded";
import { findAround } from "./around";
import * as detect from "./detect";
import { searchDuplicates } from "./detect";
import { inSlices } from "./in-slices";
import { mergeContacts, resolveSurvivingContactId } from "./merge";
import { runDedupeMerge } from "./run-merge";
import { readAccountHolders, readHoldersOfFewNames, readNames, readNewHolders } from "./scan-facts";
import { runScheduledDedupeMerge } from "./scheduled-merge";

function seedSharedEmailPair(): { primaryId: string; secondaryId: string } {
  const rich = createContact({ name: "Sam Altman" });
  const thin = createContact({ name: "S. Altman" });
  for (const contact of [rich, thin]) {
    createContactChannel({
      contactId: contact.id,
      channelType: "email",
      value: "sam@openai.com",
      source: "test",
    });
  }
  db.update(contacts).set({ enrichmentScore: 80 }).where(eq(contacts.id, rich.id)).run();
  return { primaryId: rich.id, secondaryId: thin.id };
}

describe("runScheduledDedupeMerge", () => {
  beforeEach(() => {
    resetCoreTables();
  });

  it("leaves no run behind when there is nothing to merge", async () => {
    createContact({ name: "Ada Lovelace" });
    createContact({ name: "Grace Hopper" });

    await expect(runScheduledDedupeMerge()).resolves.toBeNull();
  });

  it("merges tier 1 duplicates and records the sweep as a run", async () => {
    const { primaryId, secondaryId } = seedSharedEmailPair();

    const result = (await runScheduledDedupeMerge())!;

    expect(result.merged).toBe(1);
    expect(getContactById(secondaryId)?.metadata).toContain("mergedIntoContactId");
    const run = getWorkflowRun(result.workflowRunId!)!;
    expect(run.status).toBe("completed");
    // Afterwards it can be told from a merge in the review panel.
    expect(JSON.parse(run.config!)).toMatchObject({ source: "dedupe-schedule" });
    expect(JSON.parse(getContactById(secondaryId)!.metadata!)).toMatchObject({ archiveReason: "Scheduled dedupe" });
  });

  it("never merges a tier 2 group, whatever the payload asks for", async () => {
    // Same name at the same org, no shared email or handle — a judgment call, so the sweep
    // must leave it for the review panel.
    const org = createOrg({ name: "OpenAI", source: "test" });
    const a = createContact({ name: "Greg Brockman" });
    const b = createContact({ name: "Greg Brockman" });
    for (const contact of [a, b]) {
      createContactEmployment({ contactId: contact.id, orgId: org.id, source: "test" });
    }

    await expect(
      runScheduledDedupeMerge({ tiers: [1, 2, 3], minConfidence: 0 })
    ).resolves.toBeNull();
    expect(getContactById(b.id)?.metadata ?? "{}").not.toContain("mergedIntoContactId");
  });

  it("clamps the sweep size", async () => {
    seedSharedEmailPair();

    const result = (await runScheduledDedupeMerge({ limit: 10_000 }))!;

    expect(result.groups).toHaveLength(1);
  });

  const family = (count: number, email: string) =>
    Array.from({ length: count }, () => createContact({ name: "Ann Lee", email }).id);
  const messageOf = (runId: string) =>
    listWorkflowSteps(runId).filter(({ tool }) => tool === "find_duplicate_contacts").map(({ output }) => JSON.parse(output!).message);

  it("leaves groups of more than 10 contacts for a person, and says how many", async () => {
    family(10, "ten@example.com");
    const eleven = family(11, "eleven@example.com");

    const result = (await runScheduledDedupeMerge())!;

    expect(result).toMatchObject({ merged: 9, failed: 0 });
    expect(eleven.every((id) => !getContactById(id)!.metadata?.includes("mergedIntoContactId"))).toBe(true);
    expect(messageOf(result.workflowRunId!)).toEqual([
      "21 contacts compared. 2 groups found, 1 merged, 1 left. 1 group of more than 10 contacts left for a person to look at.",
    ]);
    expect(JSON.parse(getWorkflowRun(result.workflowRunId!)!.result!)).toMatchObject({ merged: 9, search: { searched: 21, notSearched: 0, found: 2, large: 1 } });
    // Only the large group is left, and a night without a merge leaves no run.
    expect(await runScheduledDedupeMerge()).toBeNull();
  });

  it("compares the oldest 5,000 contacts unless it is told to take all", async () => {
    const { secondaryId } = seedSharedEmailPair();
    db.update(contacts).set({ createdAt: 9_000_000_000 }).where(eq(contacts.id, secondaryId)).run();
    const others = Array.from({ length: 5000 }, (_, i) => ({ id: `other-${i}`, name: "Unknown", createdAt: 1000 }));
    for (let at = 0; at < others.length; at += 1000) db.insert(contacts).values(others.slice(at, at + 1000)).run();

    // 5,000 others are older than both of the pair.
    expect(await runScheduledDedupeMerge()).toBeNull();
    expect(await runScheduledDedupeMerge({ allContacts: "yes" })).toBeNull();

    const early = family(2, "early@example.com");
    db.update(contacts).set({ createdAt: 1 }).where(inArray(contacts.id, early)).run();
    // Right before the merge it compares the oldest again, too, and this one isn't among them.
    family(1, "early@example.com");
    const part = (await runScheduledDedupeMerge())!;
    expect(messageOf(part.workflowRunId!)).toEqual([
      "5,000 contacts compared, the oldest ones at this moment. 5 newer contacts not compared. 1 group found, 1 merged, 0 left.",
    ]);
    const whole = (await runScheduledDedupeMerge({ allContacts: true }))!;
    expect(messageOf(whole.workflowRunId!)).toEqual(["5,004 contacts compared. 2 groups found, 2 merged, 0 left."]);
  });
});

describe("right before each merge", () => {
  beforeEach(() => {
    resetCoreTables();
  });
  const pair = (email: string) => {
    const [a, b] = [1, 2].map(() => createContact({ name: "Ann Lee", email }).id);
    return { primaryContactId: a!, secondaryContactIds: [b!] };
  };

  it.each(["panel", "schedule"] as const)("compares each of several groups once more, %s", async (startedBy) => {
    const groups = [pair("one@example.com"), pair("two@example.com")];
    // Somebody finds out that this is another person, after the search.
    updateContact(groups[0]!.secondaryContactIds[0]!, { name: "Bob Hill", firstName: "Bob", lastName: "Hill" });

    const result = await runDedupeMerge({ groups, startedBy });

    expect(result).toMatchObject({ merged: 1, failed: 1, groups: [{ ok: false, errorCode: "group_changed" }, { ok: true }] });
    expect(getContactById(groups[0]!.secondaryContactIds[0]!)!.metadata ?? "").not.toContain("mergedIntoContactId");
    // Again it is only reported, as before.
    expect(await runDedupeMerge({ groups, startedBy })).toMatchObject({ merged: 0, alreadyMerged: 1, failed: 1 });
  });

  /** Anna's account is Bob's too, who has another address or none. So she is none of the other two, whatever "A. Hill" says. */
  const hills = () => {
    const email = "home@example.com";
    const [alice, a, anna, bob] = ["Alice Hill", "A. Hill", "Anna Hill", "Bob Hill"].map((name) => createContact({ name, ...(name === "Bob Hill" ? {} : { email }) }).id);
    for (const [i, contactId] of [anna!, bob!].entries()) createIdentity({ contactId, platform: "x", platformUserId: `u${i}`, platformHandle: "thehills" });
    return { primaryContactId: alice!, secondaryContactIds: [a!] };
  };

  it("knows who shares an account with somebody at the address, Merge all", async () => {
    expect(await runDedupeMerge({ groups: [hills(), pair("one@example.com")], foundWith: { tiers: [1] } })).toMatchObject({ merged: 2, failed: 0 });
  });

  it("knows who shares an account with somebody at the address, the schedule", async () => {
    const { primaryContactId, secondaryContactIds } = hills();
    expect(await runScheduledDedupeMerge()).toMatchObject({ merged: 2, failed: 0 });
    expect(resolveSurvivingContactId(primaryContactId)).toBe(resolveSurvivingContactId(secondaryContactIds[0]!));
  });

  it("looks for the same as the search that found the group", async () => {
    const groups = [pair("one@example.com"), pair("two@example.com")];
    // A newer Ann, whom the search of the oldest didn't compare, and one that only tier 2 finds.
    const org = createOrg({ name: "Acme", source: "test" });
    const newer = createContact({ name: "Ann Lee", email: "one@example.com" }).id;
    db.update(contacts).set({ createdAt: 9_000_000_000 }).where(eq(contacts.id, newer)).run();
    const colleague = createContact({ name: "Ann Lee" }).id;
    for (const contactId of [groups[1]!.primaryContactId, colleague]) createContactEmployment({ contactId, orgId: org.id, source: "test" });

    expect(await runDedupeMerge({ groups, foundWith: { tiers: [1], oldest: 5 } })).toMatchObject({ merged: 2, failed: 0 });
  });

  it("the schedule looks for the same as its own search", async () => {
    pair("one@example.com");
    pair("two@example.com");
    // Bob has both addresses, and tier 2 would take all four Anns for one group.
    const bob = createContact({ name: "Bob Hill", email: "one@example.com" });
    createContactChannel({ contactId: bob.id, channelType: "email", value: "two@example.com", source: "test" });
    expect(await runScheduledDedupeMerge()).toMatchObject({ merged: 2, failed: 0 });
  });

  it("the schedule compares a single group too", async () => {
    const group = pair("one@example.com");
    createContact({ name: "Ann Lee", email: "one@example.com" });
    expect(await runDedupeMerge({ groups: [group], startedBy: "schedule", foundWith: { tiers: [1] } })).toMatchObject({ merged: 0, groups: [{ errorCode: "group_changed" }] });
  });

  it("leaves a group alone that got one more contact", async () => {
    const groups = [pair("one@example.com"), pair("two@example.com")];
    createContact({ name: "Ann Lee", email: "one@example.com" });
    expect(await runDedupeMerge({ groups, foundWith: { tiers: [1] } })).toMatchObject({ groups: [{ ok: false, errorCode: "group_changed" }, { ok: true }] });
  });

  it("knows everybody who has had the address for long", async () => {
    const groups = [pair("one@example.com"), pair("two@example.com")];
    // The newest one, because the first at an address is found without the others.
    const third = createContact({ name: "Ann Lee", email: "one@example.com" }).id;
    db.update(contacts).set({ createdAt: 9_000_000_000 }).where(eq(contacts.id, third)).run();
    for (const table of [contacts, contactChannels]) db.update(table).set({ updatedAt: 1000 }).run();
    expect(await runDedupeMerge({ groups, foundWith: { tiers: [1] } })).toMatchObject({ groups: [{ ok: false, errorCode: "group_changed" }, { ok: true }] });
  });

  it("leaves a group alone when one of its contacts is another person now", async () => {
    const groups = [pair("one@example.com"), pair("two@example.com")];
    const third = createContact({ name: "Ann Lee", email: "one@example.com" }).id;
    groups[0]!.secondaryContactIds.push(third);
    updateContact(third, { name: "Bob Hill", firstName: "Bob", lastName: "Hill" });
    // The other two Anns still belong together, but that isn't what was found.
    expect(await runDedupeMerge({ groups, foundWith: { tiers: [1] } })).toMatchObject({ groups: [{ ok: false, errorCode: "group_changed" }, { ok: true }] });
  });

  it("knows whom a contact is linked to after a merge earlier in the batch", async () => {
    const add = (email?: string) => createContact({ name: "Ann Lee", email }).id;
    const [kept, merged, atKept, atMerged, stranger] = [add("kept@example.com"), add("merged@example.com"), add("kept@example.com"), add("merged@example.com"), add()];
    const around = await inSlices(findAround());
    expect(new Set(await inSlices(around([atMerged])))).toEqual(new Set([merged, atMerged]));
    // What the merged one has goes to the kept one.
    mergeContacts({ primaryContactId: kept, secondaryContactIds: [merged] });
    expect(new Set(await inSlices(around([atMerged])))).toEqual(new Set([kept, atKept, atMerged]));
    expect(await inSlices(around([atMerged]))).not.toContain(stranger);
  });

  it("merges every group of a search when nobody changed anything", async () => {
    let merged = 0;
    for (let seed = 1; seed <= 40; seed++) {
      store(crowded(40, seed));
      const { candidates } = await searchDuplicates({ tiers: [1], limit: 100 });
      const groups = candidates.filter((group) => !needsOwnDecision(group));
      if (groups.length < 2) continue;
      const result = await runDedupeMerge({ groups, foundWith: { tiers: [1] } });
      expect({ seed, failed: result.groups.filter(({ ok }) => !ok) }).toEqual({ seed, failed: [] });
      merged += result.merged;
    }
    expect(merged).toBeGreaterThan(100);
  }, 60_000);

  it("merges a group of the oldest when their search still finds it after the merges before", async () => {
    const options = { tiers: [1 as const], minConfidence: 1, oldest: 25 };
    const count = { merged: 0, left: 0 };
    for (let seed = 1; seed <= 60; seed++) {
      const people = crowded(40, seed);
      store(people);
      const { candidates: groups } = await searchDuplicates({ ...options, limit: 100 });
      if (groups.length < 2) continue;
      const expected: boolean[] = [];
      for (const { primaryContactId, secondaryContactIds, members } of groups) {
        const ids = members.map(({ contactId }) => contactId).sort().join();
        const { candidates: now } = await searchDuplicates({ ...options, limit: 100 });
        const isFound = now.some((group) => group.members.map(({ contactId }) => contactId).sort().join() === ids);
        if (isFound) mergeContacts({ primaryContactId, secondaryContactIds });
        expected.push(isFound);
        count[isFound ? "merged" : "left"] += 1;
      }
      store(people);
      const result = await runDedupeMerge({ groups, startedBy: "schedule", foundWith: options });
      expect({ seed, merged: result.groups.map(({ ok }) => ok) }).toEqual({ seed, merged: expected });
    }
    expect(count.merged).toBeGreaterThan(50);
    expect(count.left).toBeGreaterThan(5);
  }, 60_000);

  describe("a merge makes room among the oldest", () => {
    /** Two pairs, and a third contact of the second one that is newer than all others. */
    const annAndSam = (link: "address" | "handle") => {
      const all = [["ann-1", 100], ["ann-2", 101], ["sam-1", 102], ["sam-2", 103], ["sam-3", 5000]] as const;
      db.insert(contacts).values(all.map(([id, createdAt]) => ({ id, name: id.startsWith("ann") ? "Ann Lee" : "Sam Hill", createdAt }))).run();
      for (const [contactId] of all) {
        const who = contactId.slice(0, 3);
        if (link === "address") createContactChannel({ contactId, channelType: "email", value: `${who}@example.com`, source: "test" });
        else createIdentity({ contactId, platform: "x", platformUserId: contactId, platformHandle: who });
      }
      return ["ann", "sam"].map((who) => ({ primaryContactId: `${who}-1`, secondaryContactIds: [`${who}-2`] }));
    };
    const foundWith = { tiers: [1 as const], minConfidence: 1, oldest: 4 };

    it.each(["address", "handle"] as const)("for one more contact of the next group, by %s", async (link) => {
      const groups = annAndSam(link);
      const result = await runDedupeMerge({ groups, startedBy: "schedule", foundWith });
      expect(result).toMatchObject({ merged: 1, failed: 1, groups: [{ ok: true }, { ok: false, errorCode: "group_changed" }] });
      expect(resolveSurvivingContactId("sam-2")).toBe("sam-2");
    });

    it.each(["address", "handle"] as const)("for somebody else, and the contact of the next group stays outside, by %s", async (link) => {
      const groups = annAndSam(link);
      db.insert(contacts).values({ id: "zoe", name: "Zoe Adler", createdAt: 4000 }).run();
      expect(await runDedupeMerge({ groups, startedBy: "schedule", foundWith })).toMatchObject({ merged: 2, failed: 0 });
      expect(resolveSurvivingContactId("sam-3")).toBe("sam-3");
    });

    it.each(["address", "handle"] as const)("of the schedule, and the next run merges the whole group, by %s", async (link) => {
      annAndSam(link);
      const others = Array.from({ length: 4996 }, (_, i) => ({ id: `other-${i}`, name: "Unknown", createdAt: 1000 }));
      for (let at = 0; at < others.length; at += 1000) db.insert(contacts).values(others.slice(at, at + 1000)).run();
      expect(await runScheduledDedupeMerge()).toMatchObject({ merged: 1, failed: 1, groups: [{ ok: true }, { ok: false, errorCode: "group_changed" }] });
      expect(await runScheduledDedupeMerge()).toMatchObject({ merged: 2, failed: 0 });
      expect(["sam-2", "sam-3"].map((id) => resolveSurvivingContactId(id))).toEqual(["sam-1", "sam-1"]);
    }, 30_000);
  });

  it("leaves a very large group alone without an error", async () => {
    const rows = Array.from({ length: 33_000 }, (_, i) => ({ id: `many-${i}`, name: "Ann Lee", createdAt: 1000 }));
    for (let at = 0; at < rows.length; at += 1000) db.insert(contacts).values(rows.slice(at, at + 1000)).run();
    const large = { primaryContactId: "many-0", secondaryContactIds: rows.slice(1).map(({ id }) => id) };
    expect(await runDedupeMerge({ groups: [large, pair("one@example.com")], foundWith: { tiers: [1] } })).toMatchObject({ merged: 1, failed: 1, groups: [{ errorCode: "group_changed" }, { ok: true }] });
  }, 60_000);

  describe("between the comparison and the merge", () => {
    /** Calls `change` when a comparison has ended: the first ones, or from `from` on. */
    const changeAfterLook = (change: () => void, times = 1, from = 1) => {
      const search = detect.search;
      let look = 0;
      return vi.spyOn(detect, "search").mockImplementation(function* (options) {
        const result = yield* search(options);
        look += 1;
        if (look >= from && look < from + times) change();
        return result;
      });
    };
    afterEach(() => vi.restoreAllMocks());

    const changes: [string, (ids: string[]) => void][] = [
      ["a contact is renamed", ([, b]: string[]) => updateContact(b!, { name: "Bob Hill", firstName: "Bob", lastName: "Hill" })],
      ["the kept one is merged", ([a]: string[]) => mergeContacts({ primaryContactId: createContact({ name: "Anna Hill" }).id, secondaryContactIds: [a!] })],
      ["a contact is archived", ([, b]: string[]) => archiveContact(b!, "test")],
      ["somebody new has the address", () => createContact({ name: "Ann Lee", email: "one@example.com" })],
      ["another person was merged into it", ([, b]: string[]) => mergeContacts({ primaryContactId: b!, secondaryContactIds: [createContact({ name: "Zoe Adler" }).id] })],
    ];
    it.each(changes)("%s", async (_, change) => {
      const groups = [pair("one@example.com"), pair("two@example.com")];
      const [a, b] = [groups[0]!.primaryContactId, groups[0]!.secondaryContactIds[0]!];
      changeAfterLook(() => change([a, b]));
      expect(await runDedupeMerge({ groups, foundWith: { tiers: [1] } })).toMatchObject({ groups: [{ ok: false, errorCode: "group_changed" }, { ok: true }] });
      expect(resolveSurvivingContactId(b)).toBe(b);
    });

    /** Alice and a contact without a name are certain, as long as nothing says that it could be Bob. */
    const couple = () => {
      const [alice, nameless] = ["Alice Hill", "Unknown"].map((name) => createContact({ name, email: "home@example.com" }).id);
      return { alice: alice!, nameless: nameless!, bob: createContact({ name: "Bob Hill" }).id };
    };
    let user = 0;
    const account = (contactId: string, platformHandle = "@bob") => createIdentity({ contactId, platform: "x", platformUserId: `account-${user++}`, platformHandle });
    /** What is there before, and what happens then. */
    const links: [string, (ids: ReturnType<typeof couple>) => () => unknown][] = [
      ["it gets the account that Bob has", ({ nameless, bob }) => { account(bob); return () => account(nameless); }],
      ["Bob gets the account that it has, with its number in capitals", ({ nameless, bob }) => {
        const add = (contactId: string, platformUserId: string, platformHandle: string) => createIdentity({ contactId, platform: "x", platformUserId, platformHandle });
        add(nameless, "number-b", "@one");
        return () => add(bob, "NUMBER-B", "@two");
      }],
      ["Bob gets the account that it has", ({ nameless, bob }) => { account(nameless); return () => account(bob); }],
      ["Bob's account gets the handle of its account", ({ nameless, bob }) => {
        account(nameless);
        const { id } = account(bob, "@other");
        return () => db.update(contactIdentities).set({ platformHandle: " @BOB" }).where(eq(contactIdentities.id, id)).run();
      }],
      ["somebody else at the address gets the account that Bob has", ({ bob }) => {
        const other = createContact({ name: "Unknown" }).id;
        account(bob);
        return () => {
          createContactChannel({ contactId: other, channelType: "email", value: "home@example.com", source: "test" });
          account(other);
        };
      }],
      ["somebody else with Bob's account is restored at the address", ({ bob }) => {
        const other = createContact({ name: "Unknown", email: "home@example.com" }).id;
        account(bob);
        account(other);
        archiveContact(other, "test");
        return () => restoreContact(other);
      }],
      ["it gets another address that somebody with Bob's account has", ({ nameless, bob }) => {
        const other = createContact({ name: "Unknown", email: "other@example.com" }).id;
        account(bob);
        account(other);
        return () => createContactChannel({ contactId: nameless, channelType: "email", value: "other@example.com", source: "test" });
      }],
    ];
    const whens = [["one card, after its comparison", 1], ["Merge all, during the first merge", 1], ["Merge all, after its comparison", 2], ["schedule, during the first merge", 1], ["schedule, after its comparison", 2]] as const;
    it.each(whens.flatMap(([when, look]) => links.map(([what, prepare]) => ({ when, look, what, prepare }))))("$when: $what", async ({ when, look, prepare }) => {
      const run = (withChange: boolean) => {
        resetCoreTables();
        const ids = couple();
        const change = prepare(ids);
        // All of this was there long before.
        for (const table of [contacts, contactChannels, contactIdentities]) db.update(table).set({ updatedAt: 1000 }).run();
        const group = { primaryContactId: ids.alice, secondaryContactIds: [ids.nameless], isClear: true };
        if (withChange) changeAfterLook(change, 1, look);
        return runDedupeMerge({ groups: when.startsWith("one card") ? [group] : [pair("one@example.com"), group], startedBy: when.startsWith("schedule") ? "schedule" : "panel", foundWith: { tiers: [1] } });
      };
      const others = when.startsWith("one card") ? 0 : 1;
      expect(await run(false)).toMatchObject({ merged: others + 1, failed: 0 });
      expect((await run(true)).groups).toMatchObject([...(others ? [{ ok: true }] : []), { ok: false, errorCode: "group_changed" }]);
    });

    it("an older contact is restored whom the search of the oldest compares then", async () => {
      const created = (id: string, createdAt: number) => db.update(contacts).set({ createdAt }).where(eq(contacts.id, id)).run();
      const { alice, nameless, bob } = couple();
      const other = createContact({ name: "Unknown", email: "home@example.com" }).id;
      [other, alice, nameless, bob].forEach((id, i) => created(id, 1000 + i));
      created(createContact({ name: "Zoe Adler" }).id, 2000);
      account(bob);
      account(other);
      archiveContact(other, "test");
      changeAfterLook(() => restoreContact(other));
      const result = await runDedupeMerge({ groups: [{ primaryContactId: alice, secondaryContactIds: [nameless], isClear: true }], foundWith: { tiers: [1], oldest: 4 } });
      expect(result).toMatchObject({ merged: 0, groups: [{ errorCode: "group_changed" }] });
    });

    it("a contact that was just merged into is deleted", async () => {
      const groups = ["one@example.com", "two@example.com", "three@example.com"].map(pair);
      changeAfterLook(() => deleteContact(groups[0]!.primaryContactId), 1, 2);
      const result = await runDedupeMerge({ groups, foundWith: { tiers: [1] } });
      expect(result).toMatchObject({ merged: 3, failed: 0 });
      expect(getWorkflowRun(result.workflowRunId!)).toMatchObject({ status: "completed", successItems: 3 });
      expect(listWorkflowSteps(result.workflowRunId!)).toMatchObject(groups.map(({ primaryContactId }, i) => ({ status: "completed", contactId: i === 0 ? null : primaryContactId, input: JSON.stringify({ primaryContactId }) })));
    });

    it("somebody gets an address of a later group", async () => {
      const groups = [pair("one@example.com"), pair("two@example.com"), pair("three@example.com")];
      const ann = createContact({ name: "Ann Lee" }).id;
      changeAfterLook(() => {
        createContact({ name: "Ann Lee", email: "two@example.com" });
        createContactChannel({ contactId: ann, channelType: "email", value: "three@example.com", source: "test" });
      });
      expect(await runDedupeMerge({ groups, foundWith: { tiers: [1] } })).toMatchObject({ groups: [{ ok: true }, { errorCode: "group_changed" }, { errorCode: "group_changed" }] });
    });

    it("somebody gets the address whom the search of the oldest doesn't compare", async () => {
      const groups = [pair("one@example.com"), pair("two@example.com")];
      db.update(contacts).set({ createdAt: 1000 }).run();
      // The first merge makes room for this one only.
      db.insert(contacts).values({ id: "zoe", name: "Zoe Adler", createdAt: 2000 }).run();
      const newer = createContact({ name: "Ann Lee" }).id;
      db.update(contacts).set({ createdAt: 9_000_000_000 }).where(eq(contacts.id, newer)).run();
      changeAfterLook(() => {
        createContactChannel({ contactId: newer, channelType: "email", value: "one@example.com", source: "test" });
        createContact({ name: "Ann Lee", email: "two@example.com" });
      });
      expect(await runDedupeMerge({ groups, foundWith: { tiers: [1], oldest: 4 } })).toMatchObject({ merged: 2, failed: 0 });
    });

    it("another process writes to one of the contacts", async () => {
      const groups = [pair("one@example.com"), pair("two@example.com")];
      const other = new Database(dbPath);
      changeAfterLook(() => other.prepare("UPDATE contacts SET name = 'Bob Hill' WHERE id = ?").run(groups[0]!.primaryContactId));
      expect(await runDedupeMerge({ groups, foundWith: { tiers: [1] } })).toMatchObject({ groups: [{ errorCode: "group_changed" }, { ok: true }] });
      other.close();
    });

    it("another process writes while a merge is checked for the last time", async () => {
      const groups = [pair("one@example.com"), pair("two@example.com")];
      const other = new Database(dbPath, { timeout: 0 });
      const writes: string[] = [];
      // After each comparison: with pauses, then in the transaction of the merge.
      changeAfterLook(() => {
        try {
          other.prepare("UPDATE contacts SET enrichment_score = enrichment_score + 1 WHERE id = ?").run(groups[0]!.primaryContactId);
          writes.push("written");
        } catch (error) {
          writes.push((error as { code: string }).code);
        }
      }, Infinity);
      const result = await runDedupeMerge({ groups, foundWith: { tiers: [1] } });
      other.close();
      expect(result).toMatchObject({ merged: 2, failed: 0 });
      expect(writes).toEqual(["written", "SQLITE_BUSY", "written", "SQLITE_BUSY"]);
      expect(getWorkflowRun(result.workflowRunId!)).toMatchObject({ status: "completed" });
    });

    it("an error ends the run as failed, and what was merged stays merged", async () => {
      const groups = [pair("one@example.com"), pair("two@example.com")];
      changeAfterLook(() => { throw new Error("database is locked"); }, 1, 2);
      await expect(runDedupeMerge({ groups, foundWith: { tiers: [1] } })).rejects.toThrow("database is locked");
      expect(db.select().from(workflowRuns).all()).toMatchObject([{ status: "failed", completedAt: expect.any(Number), errors: JSON.stringify(["database is locked"]) }]);
      expect(groups.map(({ secondaryContactIds: [id] }) => resolveSurvivingContactId(id!) === id)).toEqual([false, true]);
    });

    it("a change that doesn't matter only costs another look", async () => {
      const groups = [pair("one@example.com"), pair("two@example.com")];
      const looks = changeAfterLook(() => createContactChannel({ contactId: groups[0]!.primaryContactId, channelType: "phone", value: "+1 555 0100", source: "test" }));
      expect(await runDedupeMerge({ groups, foundWith: { tiers: [1] } })).toMatchObject({ merged: 2, failed: 0 });
      expect(looks).toHaveBeenCalledTimes(3);
    });

    it("merges although something else is written all the time", async () => {
      const groups = [pair("one@example.com"), pair("two@example.com")];
      const ann = createContact({ name: "Ann Lee" }).id;
      let n = 0;
      const looks = changeAfterLook(() => updateContact(ann, { headline: `Headline ${n++}` }), Infinity);
      expect(await runDedupeMerge({ groups, foundWith: { tiers: [1] } })).toMatchObject({ merged: 2, failed: 0 });
      expect(looks).toHaveBeenCalledTimes(4);
    });

    it("merges a group although one of its contacts is written to all the time", async () => {
      const groups = [pair("one@example.com"), pair("two@example.com")];
      let n = 0;
      const looks = changeAfterLook(() => createContactChannel({ contactId: groups[0]!.primaryContactId, channelType: "phone", value: `+1 555 010${n++}`, source: "test" }), Infinity);
      expect(await runDedupeMerge({ groups, foundWith: { tiers: [1] } })).toMatchObject({ merged: 2, failed: 0 });
      expect(looks).toHaveBeenCalledTimes(4);
    });
  });

  it("reads everybody who just got the address once, however many share it", async () => {
    const ids = Array.from({ length: 600 }, () => createContact({ name: "Ann Lee", email: "none@example.com" }).id);
    const newcomer = createContact({ name: "Bob Hill", email: "none@example.com" }).id;
    expect((await inSlices(readNewHolders(["none@example.com"], 0))).sort()).toEqual([...ids, newcomer].sort());
  });

  it("reads who has an address when the address or the contact is new", async () => {
    const [none, address, contact] = ["one@example.com", "one@example.com", "one@example.com"].map((email) => createContact({ name: "Ann Lee", email }).id);
    db.update(contacts).set({ updatedAt: 1000 }).run();
    db.update(contactChannels).set({ updatedAt: 1000 }).run();
    db.update(contactChannels).set({ updatedAt: 2000 }).where(eq(contactChannels.contactId, address!)).run();
    db.update(contacts).set({ updatedAt: 2000 }).where(eq(contacts.id, contact!)).run();
    const holders = async (since: number) => (await inSlices(readNewHolders(["one@example.com"], since))).sort();
    expect(await holders(2000)).toEqual([address, contact].sort());
    expect(await holders(1000)).toEqual([none, address, contact].sort());
  });

  it("reads who has an address with few names", async () => {
    const [ann, again, bob, gone] = ["Ann Lee", "ann  lee", "Bob Hill", "Zoe Adler"].map((name) => createContact({ name, email: "one@example.com" }).id);
    createContact({ name: "Carl Moss", email: "two@example.com" });
    archiveContact(gone!, "test");
    expect((await inSlices(readHoldersOfFewNames("one@example.com", 2))).sort()).toEqual([ann, again, bob].sort());
    expect(await inSlices(readHoldersOfFewNames("one@example.com", 1))).toEqual([]);
  });

  it("reads who has an account, however its handle is written", async () => {
    const handles = ["bob", " @Bob ", "@@bob", "\tBOB\n", "bob b", "@ bob", "\u212Aim", "@KIM", "Đức", "@đỨc", "duc", "", null];
    const contactId = (at: number) => `holder-${at}`;
    const users = handles.map((_, at) => (at === 1 ? " U0" : at === 10 ? "\tu0" : `u${at}`));
    // More than are looked through at a time, and the ones in question at every end of a page.
    const others = Array.from({ length: 4_996 }, (_, i) => ({ handle: `other ${i}`, at: -1 }));
    const mine = handles.map((handle, at) => ({ handle, at }));
    const rows = [...mine.slice(0, 3), ...others, ...mine.slice(3)];
    db.insert(contacts).values([...handles.map((_, at) => ({ id: contactId(at), name: "Ann Lee" })), { id: contactId(-1), name: "Ann Lee" }]).run();
    for (let from = 0; from < rows.length; from += 1000) {
      db.insert(contactIdentities).values(rows.slice(from, from + 1000).map(({ handle, at }, i) => ({ id: `row-${from + i}`, contactId: contactId(at), platform: "x" as const, platformUserId: at < 0 ? `other-${from + i}` : users[at]!, platformHandle: handle }))).run();
    }
    const holders = async (accounts: string[], names: string[]) => (await inSlices(readAccountHolders(new Set(accounts), new Set(names)))).sort();
    expect(await holders([], ["x:bob"])).toEqual([0, 1, 3].map(contactId));
    expect(await holders([], ["x:@bob"])).toEqual([2].map(contactId));
    expect(await holders([], ["x: bob"])).toEqual([5].map(contactId));
    expect(await holders([], ["x:kim"])).toEqual([6, 7].map(contactId));
    expect(await holders([], ["linkedin:kim"])).toEqual([]);
    expect(await holders([], ["x:đức", "linkedin:bob"])).toEqual([8, 9].map(contactId));
    expect(await holders(["x:u0"], [])).toEqual([0, 1, 10].map(contactId).sort());
    expect(await holders([], [])).toEqual([]);
  });

  it("knows everybody who was merged into a contact, on every page", async () => {
    const [kept, ...others] = Array.from({ length: 1_002 }, () => createContact({ name: "Ann Lee" }).id);
    db.update(contacts).set({ metadata: JSON.stringify({ archived: true, mergedIntoContactId: kept }) }).where(inArray(contacts.id, others)).run();
    const { merged } = await inSlices(readNames([kept!]));
    expect(merged.get(kept!)?.map(({ id }) => id).sort()).toEqual([...others].sort());
  });

  it("a single group is what somebody just decided about", async () => {
    const group = pair("one@example.com");
    updateContact(group.secondaryContactIds[0]!, { name: "Bob Hill", firstName: "Bob", lastName: "Hill" });
    expect(await runDedupeMerge({ groups: [group] })).toMatchObject({ merged: 1, failed: 0 });
  });
});
