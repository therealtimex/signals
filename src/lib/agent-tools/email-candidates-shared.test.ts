/** Candidates for an agent are made from shared entries (#385). */
import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { generateOrgEmailCandidates, getOrgEmailIntelligence } from "@/lib/contacts/email-patterns/intelligence";
import { db } from "@/lib/db/client";
import { createContactChannel } from "@/lib/db/queries/contact-channels";
import { createContactEmployment } from "@/lib/db/queries/contact-employments";
import { createContact } from "@/lib/db/queries/contacts";
import { listOrgPeople, type OrgPersonRow } from "@/lib/db/queries/org-people";
import { createOrg } from "@/lib/db/queries/orgs";
import { contactEmailCandidates, orgEmailPatterns } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";

type Entry = { value: string; isVerified?: boolean; scope?: "shared" | "local_only" };
const PREDICTED = "jordan@acme.example";

function setup(entry: Entry | null, jobScope: "shared" | "local_only" = "shared") {
  resetCoreTables();
  const person = createContact({ name: "Jordan Lee" });
  const org = createOrg({ name: "Acme", domain: "acme.example" });
  createContactEmployment({ contactId: person.id, orgId: org.id, scope: jobScope, source: "test" });
  if (entry) createContactChannel({ contactId: person.id, channelType: "email", scope: "local_only", source: "test", ...entry });
  db.insert(orgEmailPatterns).values({
    id: "pattern", orgId: org.id, pattern: "{first}", rank: 1, confidence: "medium", score: 1, matchCount: 2,
    sampleCount: 2, isSelected: true, source: "manual:override", evaluatedAt: 1,
  }).run();
  return { person, org };
}

/** What the reading and the generating tools answer, without ids and times. */
async function answers({ person, org }: ReturnType<typeof setup>) {
  const all = {
    before: await invokeAgentTool("get_org_email_intelligence", { orgId: org.id }),
    generated: await invokeAgentTool("generate_org_email_candidates", { orgId: org.id, contactIds: [person.id] }),
    again: await invokeAgentTool("generate_org_email_candidates", { orgId: org.id }),
    listed: await invokeAgentTool("list_email_candidates", { contactId: person.id }),
    after: await invokeAgentTool("get_org_email_intelligence", { orgId: org.id }),
  };
  const ids = [person.id, org.id, ...db.select().from(contactEmailCandidates).all().map((row) => row.id)];
  return ids.reduce((text, id, index) => text.replaceAll(id, `id-${index}`), JSON.stringify(all))
    .replace(/("(?:generatedAt|createdAt|updatedAt)\\?":)\d+/g, "$1 0").replace(/"id":"[\w-]{21}"/g, '"id":"row"');
}

describe("candidates for an agent", () => {
  beforeEach(resetCoreTables);

  it.each<[string, Entry]>([
    ["the predicted address", { value: PREDICTED }],
    ["the predicted address, verified", { value: PREDICTED, isVerified: true }],
    ["another address at the company", { value: "jl@acme.example" }],
    ["another address at the company, verified", { value: "jl@acme.example", isVerified: true }],
  ])("the same answers with and without a private entry: %s", async (_name, entry) => {
    const none = await answers(setup(null));
    expect(none).toContain(PREDICTED);
    expect(await answers(setup(entry))).toBe(none);
  });

  it("a shared address counts", async () => {
    for (const [entry, reason] of [
      [{ value: PREDICTED, scope: "shared" }, "already_on_record"],
      [{ value: "jl@acme.example", isVerified: true, scope: "shared" }, "verified_email_exists"],
    ] as const) {
      const { person, org } = setup(entry);
      expect(await invokeAgentTool("generate_org_email_candidates", { orgId: org.id, contactIds: [person.id] }))
        .toMatchObject({ created: 0, skipped: [{ contactId: person.id, reason }] });
    }
  });

  it("only a shared job counts", async () => {
    const { person, org } = setup(null, "local_only");
    expect(await invokeAgentTool("generate_org_email_candidates", { orgId: org.id, contactIds: [person.id] }))
      .toMatchObject({ created: 0, updated: 0, skipped: [] });
    expect(db.select().from(contactEmailCandidates).where(eq(contactEmailCandidates.contactId, person.id)).all()).toEqual([]);
  });

  it.each([
    ["a private job", "local_only", null, 0],
    ["a shared job", "shared", null, 1],
    ["both at the same company", "local_only", { scope: "shared", isCurrent: true }, 1],
    ["a private job and a shared former one", "local_only", { scope: "shared", isCurrent: false }, 0],
  ] as const)("the five tools that list candidates, with %s", async (_name, scope, other, shown) => {
    const { person, org } = setup(null, scope);
    if (other) createContactEmployment({ contactId: person.id, orgId: org.id, title: "Cook", source: "test", ...other });
    const second = createOrg({ name: "Tea House" });
    createContactEmployment({ contactId: person.id, orgId: second.id, source: "test" });
    expect(generateOrgEmailCandidates(org.id).created).toBe(1);
    type Rows = { data: unknown[]; total: number };
    type Intelligence = ReturnType<typeof getOrgEmailIntelligence>;
    for (const [flag, count] of [[{}, shown], [{ includeLocalOnly: true }, 1]] as const) {
      for (const by of [{ contactId: person.id }, { orgId: org.id }]) {
        expect(await invokeAgentTool("list_email_candidates", { ...by, ...flag }) as Rows).toMatchObject({ total: count });
      }
      const read = await invokeAgentTool("get_org_email_intelligence", { orgId: org.id, ...flag }) as Intelligence;
      expect(read.candidates).toHaveLength(count);
      expect(read.candidateCounts.predicted).toBe(count);

      const contact = await invokeAgentTool("get_contact", { contactId: person.id, ...flag }) as { emailCandidates: unknown[] };
      expect(contact.emailCandidates).toHaveLength(count);
      const found = await invokeAgentTool("query_contacts", { contactId: person.id, ...flag }) as { contacts: typeof contact[] };
      expect(found.contacts.map((row) => row.emailCandidates.length)).toEqual([count]);
      // At a second company, where the job is shared.
      const listed = await invokeAgentTool("list_org_contacts", { orgId: second.id, ...flag }) as { people: OrgPersonRow[] };
      expect(listed.people.map((row) => row.emailStatus)).toEqual([
        count ? { status: "predicted", address: PREDICTED } : { status: "none", address: null },
      ]);
    }
    // The pages of the app show the person their own data.
    expect(getOrgEmailIntelligence(org.id).candidates).toHaveLength(1);
    expect(listOrgPeople(second.id).data.map((row) => row.emailStatus.address)).toEqual([PREDICTED]);
  });

  it("the company page works from every entry", () => {
    const { person, org } = setup({ value: "jl@acme.example", isVerified: true }, "local_only");
    expect(generateOrgEmailCandidates(org.id)).toEqual({
      created: 0, updated: 0, skipped: [{ contactId: person.id, reason: "verified_email_exists" }],
    });
  });
});
