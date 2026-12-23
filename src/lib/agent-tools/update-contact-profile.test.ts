import { beforeEach, describe, expect, it } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { createContact, getContactById } from "@/lib/db/queries/contacts";
import { createIdentity, getIdentityById } from "@/lib/db/queries/identities";
import { resetCoreTables } from "@/test/db";

const FIELDS = [
  ["headline", "headline", "New headline"],
  ["location", "location", "Hue"],
  ["website", "websiteUrl", "https://new.example"],
  ["bio", "bio", "New bio"],
] as const;

type UpdateResult = { warnings?: string[]; funnelStage?: string };

describe("update_contact profile fields (#754)", () => {
  beforeEach(() => {
    resetCoreTables();
  });

  for (const [field, column, value] of FIELDS) {
    it(`stores ${field} on the contact's account, without a warning`, async () => {
      const contact = createContact({ name: "Test Person" });
      const identity = createIdentity({ contactId: contact.id, platform: "x", platformUserId: `t-${field}`, isPrimary: 1 });
      const result = (await invokeAgentTool("update_contact", { contactId: contact.id, [field]: value })) as UpdateResult;

      expect(result).not.toHaveProperty("warnings");
      expect(getContactById(contact.id)?.[field]).toBe(value);
      expect(getIdentityById(identity.id)?.[column]).toBe(value);
    });

    it(`warns when ${field} has no account to hold it, and saves the rest`, async () => {
      const contact = createContact({ name: "Test Person" });
      const result = (await invokeAgentTool("update_contact", {
        contactId: contact.id,
        [field]: value,
        funnelStage: "engaged",
      })) as UpdateResult;

      expect(result.funnelStage).toBe("engaged");
      expect(result.warnings).toEqual([
        `${field} not stored: contact has no platform identity; add one with upsert_contact_identity`,
      ]);
      expect(getContactById(contact.id)).toMatchObject({ [field]: null, funnelStage: "engaged" });
    });

    for (const [label, empty] of [["empty text", ""], ["only spaces", " \n "], ["null", null]] as const) {
      it(`clears ${field} with ${label}`, async () => {
        const contact = createContact({ name: "Test Person" });
        const identity = createIdentity({
          contactId: contact.id, platform: "x", platformUserId: `c-${field}-${label}`, isPrimary: 1, [column]: "Old",
        });
        const result = (await invokeAgentTool("update_contact", { contactId: contact.id, [field]: empty })) as UpdateResult;
        expect(result).not.toHaveProperty("warnings");
        expect(getIdentityById(identity.id)?.[column]).toBeNull();
      });
    }
  }

  it("changes only the account the value is shown from", async () => {
    const contact = createContact({ name: "Test Person" });
    const primary = createIdentity({ contactId: contact.id, platform: "x", platformUserId: "two-x", isPrimary: 1 });
    const shown = createIdentity({ contactId: contact.id, platform: "linkedin", platformUserId: "two-li", bio: "Shown bio" });
    const before = getIdentityById(primary.id);
    await invokeAgentTool("update_contact", { contactId: contact.id, bio: "Typed bio" });
    expect(getIdentityById(primary.id)).toEqual(before);
    expect(getIdentityById(shown.id)?.bio).toBe("Typed bio");
  });

  it("keeps the tags warning next to the profile warning", async () => {
    const contact = createContact({ name: "Test Person" });
    const result = (await invokeAgentTool("update_contact", {
      contactId: contact.id, bio: "New bio", headline: "New headline", tags: "gtm, ops",
    })) as UpdateResult;
    expect(result.warnings).toHaveLength(2);
    expect(result.warnings?.join("\n")).toContain("headline, bio not stored");
  });
});

describe("a profile value of only spaces is empty in the other tools too (#754)", () => {
  beforeEach(() => {
    resetCoreTables();
  });

  for (const [field, column, value] of FIELDS) {
    it(`upsert_contact_identity stores no ${column} of only spaces`, async () => {
      const contact = createContact({ name: "Test Person" });
      const account = { contactId: contact.id, platform: "x", platformUserId: "spaces" };
      await invokeAgentTool("upsert_contact_identity", { ...account, [column]: "  " });
      const [identity] = getContactById(contact.id)!.identities;
      expect(identity[column]).toBeNull();

      await invokeAgentTool("upsert_contact_identity", { ...account, [column]: value });
      expect(getIdentityById(identity.id)?.[column]).toBe(value);
      await invokeAgentTool("upsert_contact_identity", { ...account, [column]: "  " });
      expect(getIdentityById(identity.id)?.[column]).toBeNull();
    });

    it(`enrich_contact skips a ${field} of only spaces`, async () => {
      const contact = createContact({ name: "Test Person" });
      const send = () => invokeAgentTool("enrich_contact", { contactId: contact.id, [field]: "  " });
      expect(await send()).not.toHaveProperty("warnings");

      const identity = createIdentity({ contactId: contact.id, platform: "x", platformUserId: "spaces", isPrimary: 1 });
      expect(await send()).toMatchObject({ fieldsUpdated: [] });
      expect(getIdentityById(identity.id)?.[column]).toBeNull();
    });

    it(`create_contact on a known contact skips a ${field} of only spaces`, async () => {
      const contact = createContact({ name: "Test Person", email: "person@example.com" });
      const identity = createIdentity({ contactId: contact.id, platform: "x", platformUserId: "spaces", isPrimary: 1 });
      const result = await invokeAgentTool("create_contact", {
        name: "Test Person", email: "person@example.com", [field]: "  ",
      });
      expect(result).toMatchObject({ id: contact.id, isExisting: true });
      expect(getIdentityById(identity.id)?.[column]).toBeNull();
    });
  }
});
