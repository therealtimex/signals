import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { POST as scanRoute } from "@/app/api/contacts/dedupe/scan/route";
import { POST as mergeRoute } from "@/app/api/contacts/dedupe/merge/route";
import { POST as invokeRoute } from "@/app/api/agent-tools/invoke/route";
import { db } from "@/lib/db/client";
import { createContact, getContactById, updateContact } from "@/lib/db/queries/contacts";
import { createContactEmployment } from "@/lib/db/queries/contact-employments";
import { createOrg } from "@/lib/db/queries/orgs";
import { getWorkflowRun, listWorkflowSteps } from "@/lib/db/queries/workflows";
import { createContactChannel } from "@/lib/db/queries/contact-channels";
import { contacts, contentItems, interactions } from "@/lib/db/schema";
import type { DedupeReview } from "@/lib/contacts/dedupe/review";
import { needsOwnDecision } from "@/lib/workflows/dedupe-template";
import { resetCoreTables } from "@/test/db";

function post(url: string, body: unknown): NextRequest {
  return new NextRequest(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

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

describe("dedupe review API", () => {
  beforeEach(() => {
    resetCoreTables();
  });

  it("scans without an agent and returns hydrated groups", async () => {
    const { primaryId } = seedSharedEmailPair();

    const res = await scanRoute(post("http://localhost/api/contacts/dedupe/scan", { tiers: [1] }));
    expect(res.status).toBe(200);

    const { groups } = await res.json();
    expect(groups).toHaveLength(1);
    expect(groups[0].primaryContactId).toBe(primaryId);
    expect(groups[0].members[0].email).toBe("sam@openai.com");
  });

  it("says how many contacts were compared and how many groups there are", async () => {
    seedSharedEmailPair();
    for (const email of ["one@example.com", "two@example.com"]) for (const name of ["Ann Lee", "Ann Lee"]) createContact({ name, email });

    const review = await (await scanRoute(post("http://localhost/api/contacts/dedupe/scan", { tiers: [1], limit: 2 }))).json();

    expect(review).toMatchObject({ found: 3, searched: 6, leftOut: { addresses: 0, contacts: 0 } });
    expect(review.groups).toHaveLength(2);
  });

  it("ends the search when the panel was closed", async () => {
    seedSharedEmailPair();
    const res = await scanRoute(new NextRequest("http://localhost/api/contacts/dedupe/scan", { method: "POST", body: "{}", signal: AbortSignal.abort() }));
    expect((await res.json()).groups).toBeUndefined();
  });

  it("ends the agent tool's search when the request was cut off", async () => {
    seedSharedEmailPair();
    const stop = new AbortController();
    const invoke = async (whenRead: () => void) => {
      const request = new NextRequest("http://localhost/api/agent-tools/invoke", { method: "POST", headers: { host: "localhost" }, body: "{}", signal: stop.signal });
      vi.spyOn(request, "json").mockImplementation(async () => {
        whenRead();
        return { tool: "find_duplicate_contacts" };
      });
      return (await invokeRoute(request)).json();
    };
    expect(await invoke(() => {})).toMatchObject({ success: true, result: { total: 1 } });
    // The request was complete, and then the agent went away.
    expect(await invoke(() => stop.abort())).toMatchObject({ success: false });
  });

  it("rejects an out-of-range confidence", async () => {
    const res = await scanRoute(
      post("http://localhost/api/contacts/dedupe/scan", { minConfidence: 7 })
    );
    expect(res.status).toBe(400);
    expect((await res.json()).errorCode).toBe("validation_error");
  });

  it("compares several groups once more with the tiers of their scan", async () => {
    const [a, b] = ["one@example.com", "two@example.com"].map((email) => [1, 2].map(() => createContact({ name: "Ann Lee", email }).id));
    const groups = [a!, b!].map(([primaryContactId, other]) => ({ primaryContactId, secondaryContactIds: [other] }));
    // Bob has both addresses. By their name alone, tier 2 takes all four Anns for one group.
    const bob = createContact({ name: "Bob Hill", email: "one@example.com" });
    createContactChannel({ contactId: bob.id, channelType: "email", value: "two@example.com", source: "test" });
    const merge = async (tiers?: number[]) => (await mergeRoute(post("http://localhost/api/contacts/dedupe/merge", { groups, tiers }))).json();

    expect(await merge([1, 2, 3])).toMatchObject({ merged: 0, failed: 2, groups: [{ errorCode: "group_changed" }, { errorCode: "group_changed" }] });
    expect(await merge([1])).toMatchObject({ merged: 2, failed: 0 });
  });

  /**
   * Contacts with these addresses, one employer and one thread. Bob has all the addresses, so that all of
   * them are compared together.
   */
  function seedColleagues(all: [name: string, email: string][], isEmployed = true) {
    const org = createOrg({ name: "Acme", source: "test" });
    db.insert(contentItems).values({ id: "thread", contentType: "post", origin: "received", body: "Hello" }).run();
    for (const [name, email] of all) {
      const { id } = createContact({ name, email });
      if (!isEmployed) continue;
      createContactEmployment({ contactId: id, orgId: org.id, source: "test" });
      db.insert(interactions).values({ id: `with-${id}`, contactId: id, interactionType: "comment", occurredAt: 1, source: "test", contentItemId: "thread" }).run();
    }
    const bob = createContact({ name: "Bob Hill" });
    for (const value of new Set(all.map(([, email]) => email))) createContactChannel({ contactId: bob.id, channelType: "email", value, source: "test" });
  }
  /** Two contacts that only one of the panel's three settings shows as a group of their own. */
  const onlyWith: [tiers: number[], seed: () => void][] = [
    // Tier 2 takes the third Ann, too, by her name.
    [[1], () => seedColleagues([["Ann Lee", "one@example.com"], ["Ann Lee", "one@example.com"], ["Ann Lee", "two@example.com"]], false)],
    // Tier 3 takes Ann Moe, too, by the thread.
    [[1, 2], () => seedColleagues([["Ann Lee", "one@example.com"], ["Ann Lee", "two@example.com"], ["Ann Moe", "three@example.com"]])],
    [[1, 2, 3], () => seedColleagues([["Ann Lee", "one@example.com"], ["Ann Moe", "two@example.com"]])],
  ];
  it.each(onlyWith)("a page that doesn't send the tiers can merge what only the setting %j shows", async (tiers, seed) => {
    for (const setting of [[1], [1, 2], [1, 2, 3], undefined]) {
      resetCoreTables();
      db.delete(contentItems).run();
      seed();
      const { groups } = (await (await scanRoute(post("http://localhost/api/contacts/dedupe/scan", { tiers }))).json()) as DedupeReview;
      const [group, ...others] = groups.filter((one) => !needsOwnDecision(one));
      expect(others).toEqual([]);
      expect(group!.members).toHaveLength(2);
      const res = await mergeRoute(post("http://localhost/api/contacts/dedupe/merge", { groups: [{ ...group, isClear: true }], tiers: setting }));
      const isFound = !setting || setting.length === tiers.length;
      expect({ setting, ...(await res.json()) }).toMatchObject({ setting, merged: isFound ? 1 : 0, failed: isFound ? 0 : 1 });
    }
  });

  const pairAt = (email: string, names = ["Ann Lee", "Ann Lee"]) => {
    const [primaryContactId, other] = names.map((name) => createContact({ name, email }).id);
    return { primaryContactId, secondaryContactIds: [other] };
  };
  const wrong: [string, unknown][] = [
    ...[null, "true", 1].map((value): [string, unknown] => ["isClear", value]),
    ...[[], null, "1", ["1"], [4], [1, 1, 2, 3]].map((value): [string, unknown] => ["tiers", value]),
  ];
  it.each(wrong)("a wrong value counts as not sent: %s %j", async (field, value) => {
    for (const emails of [["one@example.com"], ["one@example.com", "two@example.com"]]) {
      resetCoreTables();
      const inGroup = field === "isClear" ? { isClear: value } : {};
      const groups = emails.map((email) => ({ ...pairAt(email), ...inGroup }));
      const res = await mergeRoute(post("http://localhost/api/contacts/dedupe/merge", { groups, ...(field === "tiers" ? { tiers: value } : {}) }));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ merged: emails.length, failed: 0 });
    }
  });

  it("merges several groups that a person decided about only when the request says so", async () => {
    const both = ["one@example.com", "two@example.com"].map((email) => pairAt(email, ["Alice Hill", "Bob Hill"]));
    const merge = async (isClear?: unknown) => (await mergeRoute(post("http://localhost/api/contacts/dedupe/merge", { groups: both.map((group) => ({ ...group, isClear })) }))).json();
    for (const notSaid of [undefined, null, true]) {
      expect(await merge(notSaid)).toMatchObject({ merged: 0, failed: 2, groups: [{ errorCode: "group_changed" }, { errorCode: "group_changed" }] });
    }
    expect(await merge(false)).toMatchObject({ merged: 2, failed: 0 });
  });

  it("compares the other groups of a request with one that a person decided about", async () => {
    const decided = { ...pairAt("one@example.com", ["Alice Hill", "Bob Hill"]), isClear: false };
    const unsure = pairAt("two@example.com", ["Alice Hill", "Bob Hill"]);
    const res = await mergeRoute(post("http://localhost/api/contacts/dedupe/merge", { groups: [decided, unsure] }));
    expect(await res.json()).toMatchObject({ merged: 1, failed: 1, groups: [{ ok: true }, { errorCode: "group_changed" }] });
  });

  it("leaves a group alone that a person decided about when its contacts changed since", async () => {
    pairAt("one@example.com", ["Alice Hill", "Bob Hill"]);
    const { groups } = await (await scanRoute(post("http://localhost/api/contacts/dedupe/scan", { tiers: [1] }))).json();
    updateContact(groups[0].primaryContactId, { name: "Zoe Adler", firstName: "Zoe", lastName: "Adler" });
    const decided = { ...groups[0], isClear: false };
    const res = await mergeRoute(post("http://localhost/api/contacts/dedupe/merge", { groups: [decided, pairAt("two@example.com")] }));
    expect(await res.json()).toMatchObject({ merged: 1, groups: [{ errorCode: "group_changed" }, { ok: true }] });
  });

  it("merges a reviewed group and records it as a run", async () => {
    const { primaryId, secondaryId } = seedSharedEmailPair();

    const res = await mergeRoute(
      post("http://localhost/api/contacts/dedupe/merge", {
        groups: [{ primaryContactId: primaryId, secondaryContactIds: [secondaryId] }],
      })
    );
    expect(res.status).toBe(200);

    const result = await res.json();
    expect(result.merged).toBe(1);
    expect(result.groups[0].result.merged).toEqual([
      expect.objectContaining({ contactId: secondaryId, status: "merged" }),
    ]);
    expect(getContactById(primaryId)).toBeDefined();

    // The panel does its own work, but it reports like the pipeline does: a prune run in
    // the Runs tab, one contact_merge step per group, and no terminal session attached.
    const run = getWorkflowRun(result.workflowRunId)!;
    expect(run.workflowType).toBe("prune");
    expect(run.status).toBe("completed");
    expect(run.successItems).toBe(1);
    const steps = listWorkflowSteps(run.id);
    expect(steps).toHaveLength(1);
    expect(steps[0].stepType).toBe("contact_merge");
    expect(steps[0].tool).toBe("merge_contacts");
  });

  it("leaves no run behind for a dry run", async () => {
    const { primaryId, secondaryId } = seedSharedEmailPair();

    const res = await mergeRoute(
      post("http://localhost/api/contacts/dedupe/merge", {
        groups: [{ primaryContactId: primaryId, secondaryContactIds: [secondaryId] }],
        dryRun: true,
      })
    );

    const result = await res.json();
    expect(result.workflowRunId).toBeNull();
    expect(result.groups[0].result.dryRun).toBe(true);
    // Preview only — the secondary carries no merge tombstone.
    expect(getContactById(secondaryId)?.metadata ?? "{}").not.toContain("mergedIntoContactId");
  });

  it("reports a second merge of the same group as already merged", async () => {
    const { primaryId, secondaryId } = seedSharedEmailPair();
    const body = {
      groups: [{ primaryContactId: primaryId, secondaryContactIds: [secondaryId] }],
    };

    await mergeRoute(post("http://localhost/api/contacts/dedupe/merge", body));
    const res = await mergeRoute(post("http://localhost/api/contacts/dedupe/merge", body));

    expect(res.status).toBe(200);
    const result = await res.json();
    expect(result.alreadyMerged).toBe(1);
    expect(result.groups[0].result.merged[0].status).toBe("already_merged");
  });

  it("reports an unknown primary per group without failing the batch", async () => {
    const { primaryId, secondaryId } = seedSharedEmailPair();

    const res = await mergeRoute(
      post("http://localhost/api/contacts/dedupe/merge", {
        groups: [
          { primaryContactId: "missing", secondaryContactIds: ["also-missing"] },
          { primaryContactId: primaryId, secondaryContactIds: [secondaryId] },
        ],
      })
    );
    expect(res.status).toBe(200);

    const result = await res.json();
    expect(result.failed).toBe(1);
    expect(result.merged).toBe(1);
    expect(result.groups[0]).toMatchObject({ ok: false, errorCode: "not_found" });
    expect(result.groups[1].ok).toBe(true);
  });
});
