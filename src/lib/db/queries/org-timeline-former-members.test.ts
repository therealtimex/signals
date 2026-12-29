import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { contactEmployments, orgs } from "@/lib/db/schema";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { createContact } from "@/lib/db/queries/contacts";
import { createContactEmployment } from "@/lib/db/queries/contact-employments";
import { logInteraction } from "@/lib/db/queries/interactions";
import { createOrg } from "@/lib/db/queries/orgs";
import type { Org } from "@/lib/db/types";
import { listOrgTimeline } from "./org-activities";
import { resetCoreTables } from "@/test/db";

/**
 * A former employee's interactions show on the old org's timeline only up to the stint's end
 * (`occurredAt <= endedAt`), or up to the row's last change when no end is known. A current
 * employee is unbounded. Interactions logged on the org itself always show.
 */
function note(contactId: string, occurredAt: number, summary: string, orgId?: string): void {
  logInteraction({
    contactId,
    orgId,
    interactionType: "note",
    summary,
    occurredAt,
    scope: "shared",
    source: "test",
  });
}

function timelineSummaries(org: Org): string[] {
  return listOrgTimeline(org.id, { pageSize: 50 })
    .data.filter((row) => row.kind === "interaction")
    .map((row) => row.summary ?? "");
}

function stint(contactId: string, org: Org, opts: { isCurrent: boolean; endedAt: number | null }): void {
  createContactEmployment({
    contactId,
    orgId: org.id,
    title: "Engineer",
    isCurrent: opts.isCurrent,
    endedAt: opts.endedAt,
    scope: "shared",
    source: "test",
  });
}

describe("org timeline bounds a former member by the stint's end", () => {
  let globex: Org;
  let pat: string;

  beforeEach(() => {
    resetCoreTables();
    globex = createOrg({ name: "Globex", source: "test" });
    pat = createContact({ name: "Pat Former" }).id;
    note(pat, 1_500, "while there");
    note(pat, 2_000, "on the last day");
    note(pat, 2_500, "after leaving");
  });

  it("shows a former member's interactions up to endedAt, inclusive", () => {
    stint(pat, globex, { isCurrent: false, endedAt: 2_000 });

    expect(timelineSummaries(globex)).toEqual(["on the last day", "while there"]);
  });

  it("shows them up to the row's last change when it has no endedAt", () => {
    stint(pat, globex, { isCurrent: false, endedAt: null });
    db.update(contactEmployments).set({ updatedAt: 2_000 }).run();

    expect(timelineSummaries(globex)).toEqual(["on the last day", "while there"]);
  });

  it("leaves a member who is current at the org unbounded, even with an ended earlier stint", () => {
    stint(pat, globex, { isCurrent: false, endedAt: 2_000 });
    stint(pat, globex, { isCurrent: true, endedAt: null });

    expect(timelineSummaries(globex)).toEqual(["after leaving", "on the last day", "while there"]);
  });

  it("bounds by the latest end when a member had several stints there", () => {
    stint(pat, globex, { isCurrent: false, endedAt: 2_000 });
    stint(pat, globex, { isCurrent: false, endedAt: 3_000 });
    note(pat, 3_500, "after the second stint");

    expect(timelineSummaries(globex)).toEqual(["after leaving", "on the last day", "while there"]);
  });

  it("always shows an interaction logged on the org itself", () => {
    stint(pat, globex, { isCurrent: false, endedAt: 2_000 });
    note(pat, 2_600, "logged on Globex", globex.id);

    expect(timelineSummaries(globex)).toEqual(["logged on Globex", "on the last day", "while there"]);
  });

  it("after a company move, the old org stops at the move and the new org shows what follows", async () => {
    const mover = createContact({ name: "Riley Mover", company: "Initech", title: "CTO" }).id;
    const before = Math.floor(Date.now() / 1000) - 3_600;
    note(mover, before, "before the move");

    await invokeAgentTool("update_contact", { contactId: mover, company: "Acme" });
    note(mover, Math.floor(Date.now() / 1000) + 3_600, "after the move");

    const orgByName = (name: string) => db.select().from(orgs).where(eq(orgs.name, name)).get()!;
    const oldOrg = orgByName("Initech");
    const newOrg = orgByName("Acme");
    const summaries = (orgId: string) =>
      listOrgTimeline(orgId, { pageSize: 50 })
        .data.filter((row) => row.kind === "interaction" && row.contact?.id === mover)
        .map((row) => row.summary);

    expect(summaries(oldOrg.id)).toEqual(["before the move"]);
    expect(summaries(newOrg.id)).toContain("after the move");
  });
});
