import { beforeEach, describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import {
  createContact,
  listContacts,
  updateContact,
  deleteContact,
  archiveContact,
  restoreContact,
  countContacts,
  countArchivedContacts,
  countContactsByCreatedWorkflowRun,
} from "@/lib/db/queries/contacts";
import { createIdentity } from "@/lib/db/queries/identities";
import { CreatedSourceDetailFilterError } from "@/lib/db/creation-sources";
import { db } from "@/lib/db/client";
import { contacts } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";

describe("contacts queries", () => {
  beforeEach(() => {
    resetCoreTables();
  });

  it("creates a contact and parses first/last name", () => {
    const contact = createContact({
      name: "Ada Lovelace",
      platform: "x",
      platformUserId: "ada-1",
    });

    expect(contact.name).toBe("Ada Lovelace");
    expect(contact.firstName).toBe("Ada");
    expect(contact.lastName).toBe("Lovelace");
    expect(contact.enrichmentScore).toBeGreaterThan(0);
  });

  it("lists contacts with search filter", () => {
    createContact({ name: "Alpha", platform: "x", platformUserId: "a" });
    createContact({ name: "Beta", platform: "x", platformUserId: "b" });

    const result = listContacts({ search: "alp" });
    expect(result.total).toBe(1);
    expect(result.data[0]?.name).toBe("Alpha");
  });

  it("resolves a contact by its exact platform identity claim", () => {
    const target = createContact({ name: "Sam Altman" });
    createIdentity({ contactId: target.id, platform: "x", platformUserId: "sama" });
    const decoy = createContact({ name: "Sam Decoy" });
    createIdentity({ contactId: decoy.id, platform: "x", platformUserId: "sama-decoy" });

    const result = listContacts({ platform: "x", platformUserId: "sama" });

    expect(result.total).toBe(1);
    expect(result.data[0]?.id).toBe(target.id);
  });

  it("requires platform and platformUserId to match the same identity row", () => {
    const contact = createContact({ name: "Cross Claim" });
    createIdentity({ contactId: contact.id, platform: "linkedin", platformUserId: "sama" });

    expect(listContacts({ platform: "x", platformUserId: "sama" }).total).toBe(0);
    expect(listContacts({ platform: "linkedin", platformUserId: "sama" }).total).toBe(1);
  });

  it("hides an archived claim holder by default but returns it with includeArchived", () => {
    // #202 finding 1: the claim guard has no archived filter, so a claim lookup
    // that hides archived contacts disagrees with it. Claim resolution now lives in
    // resolvePlatformClaim; this pins the db-level archived boundary it relies on.
    const owner = createContact({ name: "Archived Owner" });
    createIdentity({ contactId: owner.id, platform: "x", platformUserId: "sama" });
    archiveContact(owner.id, "test");

    expect(listContacts({ platform: "x", platformUserId: "sama" }).total).toBe(0);

    const withArchived = listContacts({
      platform: "x",
      platformUserId: "sama",
      includeArchived: true,
    });
    expect(withArchived.total).toBe(1);
    expect(withArchived.data[0]?.id).toBe(owner.id);
  });

  it("matches platformUserId exactly rather than by substring", () => {
    const contact = createContact({ name: "Prefix Owner" });
    createIdentity({ contactId: contact.id, platform: "x", platformUserId: "samantha" });

    expect(listContacts({ platform: "x", platformUserId: "sama" }).total).toBe(0);
  });

  it("sorts contacts by enrichment score ascending", () => {
    const low = createContact({ name: "Low Score", platform: "x", platformUserId: "low" });
    const high = createContact({ name: "High Score", platform: "x", platformUserId: "high" });

    db.update(contacts).set({ enrichmentScore: 10 }).where(eq(contacts.id, low.id)).run();
    db.update(contacts).set({ enrichmentScore: 90 }).where(eq(contacts.id, high.id)).run();

    const result = listContacts({
      sort: "enrichmentScore",
      order: "asc",
      pageSize: 10,
    });

    expect(result.data[0]?.id).toBe(low.id);
    expect(result.data[1]?.id).toBe(high.id);
  });

  it("gives the self contact its place by enrichment score, and the first one by date (#933)", () => {
    const self = createContact({ name: "Self", platform: "x", platformUserId: "self" });
    const other = createContact({ name: "Other", platform: "x", platformUserId: "other" });

    updateContact(self.id, { isSelf: true });
    db.update(contacts).set({ enrichmentScore: 95, createdAt: 1 }).where(eq(contacts.id, self.id)).run();
    db.update(contacts).set({ enrichmentScore: 5, createdAt: 2 }).where(eq(contacts.id, other.id)).run();

    expect(listContacts({ sort: "enrichmentScore", order: "asc" }).data.map(({ id }) => id)).toEqual([other.id, self.id]);
    expect(listContacts().data.map(({ id }) => id)).toEqual([self.id, other.id]);
  });

  it("updates contact and recomputes display name from name parts", () => {
    const created = createContact({
      name: "Old Name",
      firstName: "Old",
      lastName: "Name",
      platform: "x",
      platformUserId: "u1",
    });

    const updated = updateContact(created.id, { firstName: "New", lastName: "Person" });
    expect(updated?.name).toBe("New Person");
    // The form for editing sends a name of its own as well. The two parts count.
    expect(updateContact(created.id, { name: "New Reed", firstName: "Ida", lastName: "Reed" })?.name).toBe("Ida Reed");
  });

  it("archives and restores a contact", () => {
    const created = createContact({
      name: "Archive Me",
      platform: "x",
      platformUserId: "arch",
    });

    const archived = archiveContact(created.id, "inactive", "run-1");
    expect(JSON.parse(archived!.metadata!).archived).toBe(1);

    const visible = listContacts();
    expect(visible.total).toBe(0);

    const restored = restoreContact(created.id);
    expect(JSON.parse(restored!.metadata ?? "{}").archived).toBeUndefined();
    expect(listContacts().total).toBe(1);
  });

  it("clears merge-tombstone keys on restore", () => {
    const created = createContact({ name: "Merged Away" });
    // Shape written by mergeContacts (src/lib/contacts/dedupe/merge.ts).
    db.update(contacts)
      .set({
        metadata: JSON.stringify({
          archived: 1,
          archivedAt: 1_700_000_000,
          archiveReason: "Merged into contact other",
          mergedIntoContactId: "other",
          mergedAt: 1_700_000_000,
          mergeWorkflowRunId: "run-9",
          keepMe: true,
        }),
      })
      .where(eq(contacts.id, created.id))
      .run();

    const restored = restoreContact(created.id);
    const metadata = JSON.parse(restored?.metadata ?? "{}");

    // Leaving these behind resurrects the row as a live contact that
    // mergeContacts still short-circuits on, so it could never be re-merged.
    expect(metadata.mergedIntoContactId).toBeUndefined();
    expect(metadata.mergedAt).toBeUndefined();
    expect(metadata.mergeWorkflowRunId).toBeUndefined();
    expect(metadata.archived).toBeUndefined();
    expect(metadata.keepMe).toBe(true);
  });

  it("deletes a contact", () => {
    const created = createContact({
      name: "Delete Me",
      platform: "x",
      platformUserId: "del",
    });

    expect(deleteContact(created.id)).toBe(true);
    expect(listContacts().total).toBe(0);
    expect(deleteContact(created.id)).toBe(false);
  });

  it("counts active and archived contacts", () => {
    createContact({
      name: "Active",
      platform: "x",
      platformUserId: "active",
    });
    const archived = createContact({
      name: "Archived",
      platform: "x",
      platformUserId: "archived",
    });

    archiveContact(archived.id, "test");

    expect(countContacts()).toBe(2);
    expect(countArchivedContacts()).toBe(1);
  });

  it("stamps birth provenance on createContact", () => {
    const contact = createContact(
      { name: "Provenance" },
      { tag: "import:x_archive", workflowRunId: "run-archive-1" },
    );

    expect(contact.createdSource).toBe("import");
    expect(contact.createdSourceDetail).toBe("import:x_archive");
    expect(contact.createdWorkflowRunId).toBe("run-archive-1");
    expect(contact.createdTemplateId).toBeNull();
  });

  it("does not mutate birth provenance on updateContact", () => {
    const created = createContact(
      { name: "Immutable Birth" },
      { tag: "agent:create_contact", workflowRunId: "run-1", templateId: "tmpl-1" },
    );

    const updated = updateContact(created.id, {
      name: "Renamed",
      createdSource: "manual",
      createdSourceDetail: "manual:create_contact",
      createdWorkflowRunId: "other-run",
      createdTemplateId: "other-template",
    } as Parameters<typeof updateContact>[1]);

    expect(updated?.name).toBe("Renamed");
    expect(updated?.createdSource).toBe("agent");
    expect(updated?.createdSourceDetail).toBe("agent:create_contact");
    expect(updated?.createdWorkflowRunId).toBe("run-1");
    expect(updated?.createdTemplateId).toBe("tmpl-1");
  });

  it("filters contacts by createdSourceDetail suffix alias x_archive", () => {
    const archive = createContact({ name: "Archive" }, "import:x_archive");
    createContact({ name: "API" }, "api:create_contact");

    const result = listContacts({ createdSourceDetail: "x_archive" });
    expect(result.total).toBe(1);
    expect(result.data[0]?.id).toBe(archive.id);
  });

  it("rejects ambiguous createdSourceDetail suffix filters", () => {
    expect(() => listContacts({ createdSourceDetail: "create_contact" })).toThrow(
      CreatedSourceDetailFilterError,
    );
  });

  it("counts contacts by created workflow run id", () => {
    createContact({ name: "Run A" }, { tag: "agent:create_contact", workflowRunId: "run-a" });
    createContact({ name: "Run B" }, { tag: "agent:create_contact", workflowRunId: "run-b" });

    expect(countContactsByCreatedWorkflowRun("run-a")).toBe(1);
    expect(countContactsByCreatedWorkflowRun("run-b")).toBe(1);
    expect(countContactsByCreatedWorkflowRun("missing")).toBe(0);
  });

  it("handles relationship_goal creation, default status, updates, and filtering", () => {
    const contact = createContact({
      name: "Özkan Taşlı",
      relationshipGoal: "follow_back",
    });

    expect(contact.relationshipGoal).toBe("follow_back");
    expect(contact.relationshipGoalStatus).toBe("not_started");
    expect(contact.relationshipGoalUpdatedAt).toBeGreaterThan(0);

    const updated = updateContact(contact.id, {
      relationshipGoalStatus: "in_progress",
    });
    expect(updated?.relationshipGoal).toBe("follow_back");
    expect(updated?.relationshipGoalStatus).toBe("in_progress");

    createContact({ name: "Other Contact", relationshipGoal: "repost_amplification" });

    const followBackResults = listContacts({ relationshipGoal: "follow_back" });
    expect(followBackResults.total).toBe(1);
    expect(followBackResults.data[0]?.name).toBe("Özkan Taşlı");

    const inProgressResults = listContacts({ relationshipGoalStatus: "in_progress" });
    expect(inProgressResults.total).toBe(1);
    expect(inProgressResults.data[0]?.name).toBe("Özkan Taşlı");
  });

  it("filters contacts with an assigned relationship goal", () => {
    createContact({ name: "No Goal" });
    const withGoal = createContact({
      name: "Goal Holder",
      relationshipGoal: "warm_conversation",
    });

    const result = listContacts({ hasRelationshipGoal: true });
    expect(result.total).toBe(1);
    expect(result.data[0]?.id).toBe(withGoal.id);
  });

  it("searches company and identity handles", () => {
    const rampContact = createContact({
      name: "Blake Martin",
      employments: [{ orgName: "Ramp", title: "Marketing", isCurrent: true }],
    });
    createContact({ name: "Other Person" });

    const byCompany = listContacts({ search: "Ramp" });
    expect(byCompany.total).toBe(1);
    expect(byCompany.data[0]?.id).toBe(rampContact.id);

    const handleContact = createContact({ name: "Handle Match" });
    createIdentity({
      contactId: handleContact.id,
      platform: "x",
      platformUserId: "unique-handle-42",
      platformHandle: "unique_handle_42",
    });

    const byHandle = listContacts({ search: "unique_handle" });
    expect(byHandle.total).toBe(1);
    expect(byHandle.data[0]?.id).toBe(handleContact.id);
  });
});
