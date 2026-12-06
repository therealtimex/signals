import { beforeEach, describe, expect, it } from "vitest";
import { archiveContact, createContact, getContactById } from "@/lib/db/queries/contacts";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { resetCoreTables } from "@/test/db";

/**
 * #622: a contact imported with a name and company but no platform identity is invisible to the
 * identity-keyed agent path, so an agent that finds the same person on a platform created a second
 * contact silently. The agent path now reuses the contact when the name and current company pick
 * exactly one, and otherwise flags the same-name contacts as `possibleDuplicates` without ever
 * attaching the identity to one of them on a name alone.
 */

type Candidate = { id: string; name: string; company: string | null };
type CreateResult = {
  id: string;
  isExisting: boolean;
  possibleDuplicates?: Candidate[];
  message?: string;
};
type ClaimResult = {
  claimed: boolean;
  claimant?: { kind: string; contactId?: string };
  possibleDuplicates?: Candidate[];
};

/** The CLI import's create: a name and a company, no identity. */
async function imported(name: string, company?: string): Promise<string> {
  const result = (await invokeAgentTool("create_contact", company ? { name, company } : { name })) as CreateResult;
  expect(result.isExisting).toBe(false);
  return result.id;
}

function identityKeys(contactId: string): string[] {
  return (getContactById(contactId)?.identities ?? []).map((i) => `${i.platform}:${i.platformUserId}`);
}

function ids(candidates: Candidate[] | undefined): string[] {
  return (candidates ?? []).map((c) => c.id).sort();
}

describe("agent create and match path flags a likely duplicate by name (#622)", () => {
  beforeEach(() => {
    resetCoreTables();
  });

  it("flags the imported contact when the agent finds the same person on a platform without a company", async () => {
    const importedId = await imported("Đinh Văn An", "Đông Á Bank");

    const claim = (await invokeAgentTool("resolve_platform_claim", {
      platform: "x",
      platformUserId: "dinhvanan",
      name: "Dinh Van An",
    })) as ClaimResult;
    expect(claim.claimed).toBe(false);
    expect(claim.possibleDuplicates).toEqual([{ id: importedId, name: "Đinh Văn An", company: "Đông Á Bank" }]);

    const created = (await invokeAgentTool("create_contact", {
      name: "Dinh Van An",
      platform: "x",
      platformUserId: "dinhvanan",
    })) as CreateResult;
    // A name alone never merges: a new contact, flagged, with the identity on the new one only.
    expect(created.id).not.toBe(importedId);
    expect(created.isExisting).toBe(false);
    expect(created.possibleDuplicates).toEqual([{ id: importedId, name: "Đinh Văn An", company: "Đông Á Bank" }]);
    expect(created.message).toContain(importedId);
    expect(identityKeys(importedId)).toEqual([]);
    expect(identityKeys(created.id)).toEqual(["x:dinhvanan"]);
  });

  it("reuses the imported contact when the name and current company pick it (0.2.26 behaviour kept)", async () => {
    const importedId = await imported("Đinh Văn An", "Đông Á Bank");

    const created = (await invokeAgentTool("create_contact", {
      name: "Dinh Van An",
      company: "Dong A Bank",
      platform: "x",
      platformUserId: "dinhvanan",
    })) as CreateResult;
    expect(created).toMatchObject({ id: importedId, isExisting: true });
    expect(created.possibleDuplicates).toBeUndefined();
    expect(identityKeys(importedId)).toEqual(["x:dinhvanan"]);

    const claim = (await invokeAgentTool("resolve_platform_claim", {
      platform: "x",
      platformUserId: "dinhvanan",
      name: "Dinh Van An",
    })) as ClaimResult;
    expect(claim).toMatchObject({ claimed: true, claimant: { kind: "contact", contactId: importedId } });
    expect(claim.possibleDuplicates).toBeUndefined();
  });

  it("does not attach the identity to either of two contacts with the same name and company", async () => {
    // Two people of one name at one company. create_contact would reuse the first for the second,
    // so both are written with the query layer directly.
    const first = createContact({ name: "Nguyễn Minh Anh", company: "Sao Mai Corp" }).id;
    const second = createContact({ name: "Nguyen Minh Anh", company: "Sao Mai" }).id;
    expect(second).not.toBe(first);
    expect([getContactById(first)?.company, getContactById(second)?.company]).toEqual(["Sao Mai Corp", "Sao Mai"]);

    const created = (await invokeAgentTool("create_contact", {
      name: "nguyen minh anh",
      company: "Sao Mai Corp",
      platform: "linkedin",
      platformUserId: "nguyen-minh-anh",
    })) as CreateResult;
    expect([first, second]).not.toContain(created.id);
    expect(created.isExisting).toBe(false);
    expect(ids(created.possibleDuplicates)).toEqual([first, second].sort());
    expect(identityKeys(first)).toEqual([]);
    expect(identityKeys(second)).toEqual([]);
    expect(identityKeys(created.id)).toEqual(["linkedin:nguyen-minh-anh"]);
  });

  it("does not attach the identity to a same-name contact at a different current company", async () => {
    const importedId = await imported("Trần Thị Bích", "Hải Âu Logistics");

    const created = (await invokeAgentTool("create_contact", {
      name: "Tran Thi Bich",
      company: "Vietcombank",
      platform: "x",
      platformUserId: "tranthibich",
    })) as CreateResult;
    expect(created.id).not.toBe(importedId);
    expect(created.isExisting).toBe(false);
    expect(created.possibleDuplicates).toEqual([
      { id: importedId, name: "Trần Thị Bích", company: "Hải Âu Logistics" },
    ]);
    expect(identityKeys(importedId)).toEqual([]);
  });

  it("matches names across case, whitespace, diacritics and Đ, and not a different name", async () => {
    const importedId = await imported("Đỗ Quang Huy");
    for (const name of ["  DO   quang HUY ", "Đỗ Quang Huy", "đỗ quang huy", "Dr. Do Quang Huy"]) {
      const claim = (await invokeAgentTool("resolve_platform_claim", {
        platform: "x",
        platformUserId: "nobody-yet",
        name,
      })) as ClaimResult;
      expect(ids(claim.possibleDuplicates), name).toEqual([importedId]);
    }
    for (const name of ["Do Quang Hung", "O Quang Huy"]) {
      const claim = (await invokeAgentTool("resolve_platform_claim", {
        platform: "x",
        platformUserId: "nobody-yet",
        name,
      })) as ClaimResult;
      expect(claim.possibleDuplicates, name).toBeUndefined();
    }
  });

  it("keys mixed-script and non-Latin names the same way query_contacts does", async () => {
    const mixed = await imported("张伟 David Chen");
    const cjk = await imported("张伟");
    const flagged = async (name: string) =>
      ids(
        ((await invokeAgentTool("resolve_platform_claim", { platform: "x", platformUserId: "u", name })) as ClaimResult)
          .possibleDuplicates,
      );
    expect(await flagged("David Chen")).toEqual([mixed]);
    expect(await flagged("张伟")).toEqual([cjk]);
    expect(await flagged("李伟")).toEqual([]);
  });

  it("ignores archived contacts and never flags without a name", async () => {
    const archived = await imported("Lê Hoàng Nam", "Sao Mai");
    archiveContact(archived, "test");

    const claim = (await invokeAgentTool("resolve_platform_claim", {
      platform: "x",
      platformUserId: "lehoangnam",
      name: "Le Hoang Nam",
    })) as ClaimResult;
    expect(claim).toEqual({ claimed: false });

    await imported("Phạm Văn Đức");
    const noName = (await invokeAgentTool("resolve_platform_claim", {
      platform: "x",
      platformUserId: "phamvanduc",
    })) as ClaimResult;
    expect(noName).toEqual({ claimed: false });
  });

  it("does not flag when an identity or email already chose the contact", async () => {
    const importedId = await imported("Võ Thanh Tùng", "Sao Mai");
    const other = await imported("Vo Thanh Tung", "Hai Au");
    await invokeAgentTool("upsert_contact_identity", { contactId: importedId, platform: "x", platformUserId: "vtt" });

    const byIdentity = (await invokeAgentTool("create_contact", {
      name: "Vo Thanh Tung",
      platform: "x",
      platformUserId: "vtt",
    })) as CreateResult;
    expect(byIdentity).toMatchObject({ id: importedId, isExisting: true });
    expect(byIdentity.possibleDuplicates).toBeUndefined();
    expect(identityKeys(other)).toEqual([]);
  });
});
