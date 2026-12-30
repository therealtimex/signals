import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { DELETE } from "@/app/api/orgs/[id]/contacts/[contactId]/route";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { mergeContacts } from "@/lib/contacts/dedupe/merge";
import { db } from "@/lib/db/client";
import { createOrg } from "@/lib/db/queries/orgs";
import { createContact, deleteContact } from "@/lib/db/queries/contacts";
import { createContactEmployment } from "@/lib/db/queries/contact-employments";
import { logInteraction } from "@/lib/db/queries/interactions";
import { orgs } from "@/lib/db/schema";
import { mergeOrgs } from "@/lib/orgs/dedupe/merge";
import { listOrgTimeline, logOrgActivity } from "./org-activities";
import { resetCoreTables } from "@/test/db";

describe("company activities", () => {
  beforeEach(() => resetCoreTables());

  it("deduplicates cited signals and exposes human-readable provenance", () => {
    const org = createOrg({ name: "Signal Co" });
    const input = {
      orgId: org.id,
      activityType: "funding",
      title: "Raised a round",
      url: "https://news.example/round",
      dedupeKey: "https://news.example/round",
      source: "agent:signal_scan",
    };
    expect(logOrgActivity(input).created).toBe(true);
    expect(logOrgActivity(input).created).toBe(false);
    expect(listOrgTimeline(org.id)).toMatchObject({
      total: 1,
      data: [{ sourceLabel: "Agent scan", sourceDetail: "agent:signal_scan" }],
    });
  });

  describe("the person of a removal (#747)", () => {
    const NOBODY = { contact: null };
    const setUp = (...scopes: ("shared" | "local_only")[]) => {
      const [orgId, contactId] = [createOrg({ name: "Acme" }).id, createContact({ name: "Ida Reed" }).id];
      for (const scope of scopes) createContactEmployment({ contactId, orgId, scope, source: "test" });
      return { orgId, contactId };
    };
    const byAgent = ({ orgId, contactId }: { orgId: string; contactId: string }, more = {}) =>
      invokeAgentTool("unlink_contact_from_org", { orgId, contactId, includeLocalOnly: true, ...more });
    const byPerson = ({ orgId, contactId }: { orgId: string; contactId: string }) =>
      DELETE(new NextRequest("http://localhost/"), { params: Promise.resolve({ id: orgId, contactId }) });
    const names = async (orgId: string) => Promise.all([{}, { includeLocalOnly: true }].map(async (more) =>
      ((await invokeAgentTool("list_org_activity", { orgId, ...more })) as { data: { type: string; contact: { name: string } | null }[] }).data
        .filter(({ type }) => type === "contact_unlinked").map(({ contact }) => contact?.name ?? null)));

    it.each<[string, ("shared" | "local_only")[], typeof byPerson | typeof byAgent, object, (string | null)[][]]>([
      ["a person removes a shared job", ["shared"], byPerson, {}, [["Ida Reed"], ["Ida Reed"]]],
      ["a person removes two jobs, one shown with includeLocalOnly", ["shared", "local_only"], byPerson, {}, [["Ida Reed"], ["Ida Reed"]]],
      ["a person removes a job that is shown with includeLocalOnly", ["local_only"], byPerson, {}, [[], ["Ida Reed"]]],
      ["an agent removes a shared job", ["shared"], byAgent, {}, [["Ida Reed"], ["Ida Reed"]]],
      ["an agent removes a job that is shown with includeLocalOnly", ["local_only"], byAgent, {}, [[], ["Ida Reed"]]],
      ["an agent marks a job as former that is shown with includeLocalOnly", ["local_only"], byAgent, { mode: "mark_former" }, [[], ["Ida Reed"]]],
      ["an agent marks a shared job as former", ["shared"], byAgent, { mode: "mark_former" }, [["Ida Reed"], ["Ida Reed"]]],
      ["an agent rejects the company", ["shared"], byAgent, { reason: "Another Ida" }, [["Ida Reed"], ["Ida Reed"]]],
      ["an agent rejects it without a job", [], byAgent, { reason: "Another Ida" }, [["Ida Reed"], ["Ida Reed"]]],
      ["an agent rejects it over a job that is shown with includeLocalOnly", ["local_only"], byAgent, { reason: "Another Ida" }, [["Ida Reed"], ["Ida Reed"]]],
    ])("%s", async (_what, scopes, remove, more, expected) => {
      const pair = setUp(...scopes);
      await remove(pair, more);
      expect(await names(pair.orgId)).toEqual(expected);
    });

    it.each<[string, typeof byPerson | typeof byAgent, object]>([
      ["a person removes it", byPerson, {}], ["an agent removes it", byAgent, {}], ["an agent marks it as former", byAgent, { mode: "mark_former" }],
    ])("stays as it was when the company becomes part of another one: %s", async (_what, remove, more) => {
      const pair = setUp("shared");
      db.update(orgs).set({ scope: "local_only" }).where(eq(orgs.id, pair.orgId)).run();
      await remove(pair, more);
      const kept = createOrg({ name: "Zenith" }).id;
      mergeOrgs({ primaryOrgId: kept, secondaryOrgIds: [pair.orgId] });
      expect(await names(kept)).toEqual([[], ["Ida Reed"]]);
    });

    it.each<["shared" | "local_only", (string | null)[][]]>([
      ["shared", [["Ida Reed"], ["Ida Reed"]]], ["local_only", [[], ["Ida Reed"]]],
    ])("goes by the job that a mark ended, not by one that had ended before: %s", async (scope, expected) => {
      const pair = setUp();
      createContactEmployment({ ...pair, scope: scope === "shared" ? "local_only" : "shared", title: "Cook", isCurrent: false, source: "test" });
      createContactEmployment({ ...pair, scope, title: "CEO", source: "test" });
      const entries = async (more: object) => ((await invokeAgentTool("list_org_activity", { orgId: pair.orgId, ...more })) as { data: { type: string }[] }).data.filter(({ type }) => type === "contact_unlinked");
      await byAgent(pair, { mode: "mark_former" });
      expect([await entries({}), await entries({ includeLocalOnly: true })].map((list) => list.length)).toEqual(expected.map((list) => list.length));
      expect(await names(pair.orgId)).toEqual(expected);
    });

    it("has the name of the contact that was kept, and none after the contact was deleted", async () => {
      const pair = setUp("shared");
      await byPerson(pair);
      const kept = createContact({ name: "Ida Berg" }).id;
      mergeContacts({ primaryContactId: kept, secondaryContactIds: [pair.contactId] });
      expect(await names(pair.orgId)).toEqual([["Ida Berg"], ["Ida Berg"]]);
      deleteContact(kept);
      expect(await names(pair.orgId)).toEqual([[null], [null]]);
    });

    it("leaves an entry without the mark as it is, and names nobody in another entry", () => {
      const { orgId, contactId } = setUp();
      logOrgActivity({ orgId, contactId, activityType: "contact_unlinked", title: "Person unlinked from company", source: "manual:unlink_contact_from_org", dedupeKey: "old" });
      logOrgActivity({ orgId, contactId, activityType: "contact_linked", title: "Person linked", source: "test", metadata: { namesPerson: true } });
      logInteraction({ contactId, orgId, interactionType: "note", summary: "Met", scope: "shared", source: "test" });
      expect(listOrgTimeline(orgId).data).toMatchObject([NOBODY, NOBODY, NOBODY]);
      expect(listOrgTimeline(orgId, { includeLocalOnly: true, types: ["contact_unlinked"] }).data).toMatchObject([{ contact: { name: "Ida Reed" } }]);
      logOrgActivity({ orgId, contactId, activityType: "contact_unlinked", title: "Person unlinked from company", source: "test", metadata: { namesPerson: true } });
      const { data } = listOrgTimeline(orgId);
      expect(data.filter(({ contact }) => contact).map(({ kind, type }) => [kind, type])).toEqual([["org_activity", "contact_unlinked"]]);
      expect(data).toHaveLength(4);
    });
  });

  it("does not fan shared interactions through local-only employments", () => {
    const org = createOrg({ name: "Private Membership Co" });
    const contact = createContact({ name: "Private Member" });
    createContactEmployment({
      contactId: contact.id, orgId: org.id, scope: "local_only", source: "test",
    });
    logInteraction({
      contactId: contact.id, interactionType: "note", summary: "Shared interaction",
      scope: "shared", source: "test",
    });

    expect(listOrgTimeline(org.id)).toMatchObject({ total: 0, data: [] });
    expect(listOrgTimeline(org.id, { includeLocalOnly: true })).toMatchObject({ total: 1 });
  });
});
