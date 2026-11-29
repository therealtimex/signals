import { beforeEach, describe, expect, it } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { getContactById } from "@/lib/db/queries/contacts";
import {
  createContactEmployment,
  listContactEmployments,
} from "@/lib/db/queries/contact-employments";
import { createOrg } from "@/lib/db/queries/orgs";
import { TITLE_NOT_STORED_WARNING } from "@/lib/agents/tools/enrich-contact";
import type { EnrichContactResult } from "@/lib/agents/types";
import { resetCoreTables } from "@/test/db";

type GetContact = Record<string, unknown>;

const WITH_IDENTITY = (handle: string) => ({
  platform: "x",
  platformUserId: handle,
  platformHandle: handle,
});

async function createContact(input: Record<string, unknown>): Promise<string> {
  const created = (await invokeAgentTool("create_contact", input)) as { id: string };
  return created.id;
}

async function enrich(input: Record<string, unknown>): Promise<EnrichContactResult> {
  return (await invokeAgentTool("enrich_contact", input)) as EnrichContactResult;
}

async function getContact(contactId: string): Promise<GetContact> {
  return (await invokeAgentTool("get_contact", { contactId })) as GetContact;
}

function parseList(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  }
  return [];
}

/**
 * Read-back guard (#573): every name enrich_contact reports in fieldsUpdated must be readable
 * back with the value that was sent. get_contact doesn't return metadata, so that one is read
 * from the stored row.
 */
async function expectFieldsUpdatedReadBack(
  contactId: string,
  input: Record<string, unknown>,
  result: EnrichContactResult,
): Promise<void> {
  const got = await getContact(contactId);
  const direct: Record<string, string> = {
    company: "company",
    title: "title",
    email: "primaryEmail",
    phone: "primaryPhone",
    headline: "headline",
    location: "location",
    website: "website",
    bio: "bio",
  };
  for (const field of result.fieldsUpdated) {
    if (field in direct) {
      expect(got[direct[field]], `fieldsUpdated lists ${field}`).toBe(input[field]);
    } else if (field === "tags" || field === "aliases") {
      expect(parseList(got[field]), `fieldsUpdated lists ${field}`).toEqual(
        expect.arrayContaining(input[field] as unknown[]),
      );
    } else if (field === "metadata") {
      const stored = JSON.parse(getContactById(contactId)?.metadata ?? "{}") as Record<string, unknown>;
      expect(stored, "fieldsUpdated lists metadata").toMatchObject(
        input.metadata as Record<string, unknown>,
      );
    } else {
      throw new Error(`read-back guard has no rule for fieldsUpdated entry "${field}"`);
    }
  }
}

describe("enrich_contact title without a company (#573)", () => {
  beforeEach(() => {
    resetCoreTables();
  });

  it("doesn't report or store a title when the contact has no employment, and says why", async () => {
    const contactId = await createContact({ ...WITH_IDENTITY("jaypham"), name: "Jay Pham" });
    const input = {
      contactId,
      title: "UX/UI Product Designer",
      location: "Ho Chi Minh City",
      tags: ["designer"],
    };

    const result = await enrich(input);

    expect(result.fieldsUpdated).not.toContain("title");
    expect(result.fieldsUpdated).toEqual(expect.arrayContaining(["location", "tags"]));
    expect(result.warnings).toEqual([TITLE_NOT_STORED_WARNING]);
    expect((await getContact(contactId)).title).toBeNull();
    expect(listContactEmployments(contactId)).toHaveLength(0);
    await expectFieldsUpdatedReadBack(contactId, input, result);
  });

  it("stores a title that comes with a company, unchanged", async () => {
    const contactId = await createContact({ name: "Jane Doe" });
    const input = { contactId, company: "Acme", title: "VP Sales" };

    const result = await enrich(input);

    expect(result.fieldsUpdated).toEqual(expect.arrayContaining(["company", "title"]));
    expect(result.warnings).toBeUndefined();
    const got = await getContact(contactId);
    expect(got.company).toBe("Acme");
    expect(got.title).toBe("VP Sales");
    await expectFieldsUpdatedReadBack(contactId, input, result);
  });

  it("fills the title on an existing current employment without a company in the call", async () => {
    const contactId = await createContact({ name: "Kim Lee", company: "Globex" });
    const input = { contactId, title: "Head of Partnerships" };

    const result = await enrich(input);

    expect(result.fieldsUpdated).toContain("title");
    expect(result.warnings).toBeUndefined();
    const got = await getContact(contactId);
    expect(got.company).toBe("Globex");
    expect(got.title).toBe("Head of Partnerships");
    await expectFieldsUpdatedReadBack(contactId, input, result);
  });

  it("leaves a past employment untouched when only a past employment exists", async () => {
    const contactId = await createContact({ name: "Sam Tran" });
    const org = createOrg({ name: "Initech", source: "test" });
    const past = createContactEmployment({
      contactId,
      orgId: org.id,
      title: "Engineer",
      isCurrent: false,
      source: "test",
    });
    const input = { contactId, title: "Founder" };

    const result = await enrich(input);

    expect(result.fieldsUpdated).not.toContain("title");
    expect(result.warnings).toEqual([TITLE_NOT_STORED_WARNING]);
    const rows = listContactEmployments(contactId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: past.id, title: "Engineer", isCurrent: false });
    expect((await getContact(contactId)).title).toBeNull();
  });

  it("reports only fields that read back, for a full enrichment with and without a company", async () => {
    const full = {
      title: "Growth Lead",
      email: "lin@example.com",
      phone: "+84 90 123 4567",
      headline: "Growth at scale",
      location: "Hanoi",
      website: "https://lin.example.com",
      bio: "Builds GTM teams.",
      tags: ["gtm", "hackwithbay"],
      aliases: ["Lin N"],
      metadata: { cohort: "HackwithBay 4.0" },
    };

    const withoutCompanyId = await createContact({ ...WITH_IDENTITY("lin"), name: "Lin Nguyen" });
    const withoutCompanyInput = { contactId: withoutCompanyId, ...full };
    const withoutCompany = await enrich(withoutCompanyInput);
    expect(withoutCompany.fieldsUpdated).not.toContain("title");
    await expectFieldsUpdatedReadBack(withoutCompanyId, withoutCompanyInput, withoutCompany);

    const withCompanyId = await createContact({ ...WITH_IDENTITY("minhvo"), name: "Minh Vo" });
    const withCompanyInput = { contactId: withCompanyId, company: "Umbrella", ...full };
    const withCompany = await enrich(withCompanyInput);
    expect(withCompany.fieldsUpdated).toEqual(
      expect.arrayContaining(["company", "title", "headline", "location", "website", "bio"]),
    );
    expect(withCompany.warnings).toBeUndefined();
    await expectFieldsUpdatedReadBack(withCompanyId, withCompanyInput, withCompany);
  });

  it("doesn't report profile fields for a contact with no platform identity, and says why", async () => {
    const contactId = await createContact({ name: "No Identity" });
    const input = {
      contactId,
      company: "Hooli",
      title: "CTO",
      headline: "Builder",
      location: "Da Nang",
      website: "https://hooli.example",
      bio: "Ships things.",
    };

    const result = await enrich(input);

    expect(result.fieldsUpdated).toEqual(expect.arrayContaining(["company", "title"]));
    for (const field of ["headline", "location", "website", "bio"]) {
      expect(result.fieldsUpdated).not.toContain(field);
    }
    expect(result.warnings).toEqual([
      "headline, location, website, bio not stored: contact has no platform identity; add one with upsert_contact_identity",
    ]);
    await expectFieldsUpdatedReadBack(contactId, input, result);
  });
});
