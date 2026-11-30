import { beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/lib/db/client";
import { graphEdges } from "@/lib/db/schema";
import { createContact, updateContact } from "@/lib/db/queries/contacts";
import { createContactEmployment, listContactEmployments } from "@/lib/db/queries/contact-employments";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { logInteraction } from "@/lib/db/queries/interactions";
import { createIdentity } from "@/lib/db/queries/identities";
import { createOrg } from "@/lib/db/queries/orgs";
import { assemblePersonaEvidence } from "@/lib/db/queries/persona-evidence";
import { assembleAgentGrounding } from "@/lib/db/queries/simulations";
import { getContactExploreCard } from "@/lib/db/queries/contact-explore";
import { resetCoreTables } from "@/test/db";

/**
 * A legacy company write now keeps the previous employer as a past employment, and its
 * `works_at` edge stays with `is_current: false`. Every reader that picks one org for a contact
 * must pick the current employer, even when the past edge was written first or seen last.
 */
function contactWithPastEdgeFirst(handle: string): string {
  const contact = createContact({ name: `Primary ${handle}`, platform: "x", platformUserId: handle });
  createIdentity({
    contactId: contact.id,
    platform: "x",
    platformUserId: nanoid(),
    platformHandle: `@${handle}2`,
  });
  // Globex first, so its works_at edge is the first row an unordered read returns.
  const globex = createOrg({ name: "Globex", source: "test" });
  createContactEmployment({
    contactId: contact.id,
    orgId: globex.id,
    title: "CTO",
    isCurrent: true,
    source: "test",
  });
  updateContact(contact.id, { company: "Acme", title: "VP Sales" });

  // The past Globex edge was seen most recently.
  db.update(graphEdges)
    .set({ lastSeenAt: Math.floor(Date.now() / 1000) + 86_400 })
    .where(
      and(
        eq(graphEdges.srcId, contact.id),
        eq(graphEdges.edgeType, "works_at"),
        eq(graphEdges.dstId, globex.id),
      ),
    )
    .run();
  return contact.id;
}

describe("primary org readers prefer the current works_at edge", () => {
  beforeEach(() => {
    resetCoreTables();
  });

  it("persona evidence names the current employer", () => {
    const contactId = contactWithPastEdgeFirst("primary_persona");
    const bundle = assemblePersonaEvidence(contactId);
    expect(bundle.evidence.org?.name).toBe("Acme");
    expect(bundle.evidence.contact.company).toBe("Acme");
  });

  it("simulation grounding names the current employer", () => {
    const contactId = contactWithPastEdgeFirst("primary_sim");
    const grounding = assembleAgentGrounding(contactId) as {
      org: { name: string } | null;
      contact: { company: string | null };
    };
    expect(grounding.org?.name).toBe("Acme");
    expect(grounding.contact.company).toBe("Acme");
  });

  it("the explore card shows the current employer", () => {
    const contactId = contactWithPastEdgeFirst("primary_explore");
    expect(getContactExploreCard(contactId)?.org?.name).toBe("Acme");
  });

  it("no reader falls back to a former employer once the contact has no current one", async () => {
    const contact = createContact({ name: "Primary Cleared", platform: "x", platformUserId: "primary_cleared" });
    const globex = createOrg({ name: "Globex", source: "test" });
    const initech = createOrg({ name: "Initech", source: "test" });
    createContactEmployment({
      contactId: contact.id,
      orgId: initech.id,
      title: "Engineer",
      isCurrent: false,
      source: "test",
    });
    createContactEmployment({
      contactId: contact.id,
      orgId: globex.id,
      title: "CTO",
      isCurrent: true,
      source: "test",
    });
    await invokeAgentTool("update_contact", { contactId: contact.id, company: "Acme" });
    await invokeAgentTool("update_contact", { contactId: contact.id, company: "" });
    // Persona evidence needs evidence besides an org: three shared interactions are enough.
    for (const summary of ["Met at a meetup", "Followed up", "Intro call"]) {
      logInteraction({ contactId: contact.id, interactionType: "note", summary, scope: "shared", source: "test" });
    }

    // History is kept, and nothing is current.
    expect(listContactEmployments(contact.id).map((row) => row.isCurrent)).toEqual([false, false, false]);
    expect.soft(getContactExploreCard(contact.id)?.org).toBeNull();
    expect.soft((assembleAgentGrounding(contact.id) as { org: unknown }).org).toBeNull();
    expect.soft(assemblePersonaEvidence(contact.id).evidence.org).toBeNull();
  });
});
