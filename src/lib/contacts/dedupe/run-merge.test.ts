import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db/client";
import { archiveContact, createContact, deleteContact, getContactById, updateContact } from "@/lib/db/queries/contacts";
import { createTemplate } from "@/lib/db/queries/workflow-templates";
import { contacts } from "@/lib/db/schema";
import * as provisioning from "@/lib/rtx/cli-provisioning";
import * as sessions from "@/lib/rtx/runtime-sessions";
import * as threads from "@/lib/rtx/template-thread";
import { resetCoreTables } from "@/test/db";
import { mergeContacts, resolveSurvivingContactId } from "./merge";
import { runDedupeMerge } from "./run-merge";
import { runScheduledDedupeMerge } from "./scheduled-merge";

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
    const again = () => runDedupeMerge({ groups: from === "one card" ? [group] : [group, pair("one@example.com")], startedBy: from === "schedule" ? "schedule" : "panel" });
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
    const [nameless, alice, bob] = ["Unknown", "Alice Hill", "Bob Hill"].map((name) => add(name, "hill@example.com"));
    const groups = [{ primaryContactId: alice!, secondaryContactIds: [nameless!] }, { primaryContactId: nameless!, secondaryContactIds: [bob!] }];
    expect(await runDedupeMerge({ groups })).toMatchObject({ merged: 1, failed: 1, groups: [{ ok: true }, changed] });
    expect(resolveSurvivingContactId(bob!)).toBe(bob);
  });

  it("reads a group with more contacts than SQLite takes values", async () => {
    const rows = Array.from({ length: 33_000 }, (_, i) => ({ id: `many-${i}`, name: "Ann Lee" }));
    for (let at = 0; at < rows.length; at += 1000) db.insert(contacts).values(rows.slice(at, at + 1000)).run();
    archiveContact("many-32999", "test");
    expect(await runDedupeMerge({ groups: [{ primaryContactId: "many-0", secondaryContactIds: rows.slice(1).map(({ id }) => id) }] })).toMatchObject({ merged: 0, groups: [changed] });
  }, 60_000);
});
