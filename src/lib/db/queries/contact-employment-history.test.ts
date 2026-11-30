import { beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { db } from "@/lib/db/client";
import { graphEdges } from "@/lib/db/schema";
import { getContactById, updateContact } from "@/lib/db/queries/contacts";
import {
  createContactEmployment,
  listContactEmployments,
  updateContactEmployment,
} from "@/lib/db/queries/contact-employments";
import { createOrg } from "@/lib/db/queries/orgs";
import type { ContactEmployment, Org } from "@/lib/db/types";
import { resetCoreTables } from "@/test/db";

/**
 * A legacy `company` write never deletes employment history: the previous current employment
 * becomes past, past rows are left exactly as they were, and only the current employer reads as
 * `company`/`title`.
 */

type History = {
  contactId: string;
  globex: Org;
  initech: Org;
  /** Current at Globex, unless the fixture was built with `globexCurrent: false`. */
  globexRow: ContactEmployment;
  /** Always past. */
  initechRow: ContactEmployment;
};

async function contactWithHistory(opts: { handle: string; globexCurrent: boolean }): Promise<History> {
  const created = (await invokeAgentTool("create_contact", {
    name: `History ${opts.handle}`,
    platform: "x",
    platformUserId: opts.handle,
    platformHandle: opts.handle,
  })) as { id: string };
  const globex = createOrg({ name: "Globex", source: "test" });
  const initech = createOrg({ name: "Initech", source: "test" });
  const initechRow = createContactEmployment({
    contactId: created.id,
    orgId: initech.id,
    title: "Engineer",
    startedAt: 1_500_000_000,
    endedAt: 1_600_000_000,
    isCurrent: false,
    source: "test",
  });
  const globexRow = createContactEmployment({
    contactId: created.id,
    orgId: globex.id,
    title: "CTO",
    startedAt: 1_600_000_000,
    isCurrent: opts.globexCurrent,
    source: "test",
  });
  return { contactId: created.id, globex, initech, globexRow, initechRow };
}

function rowsById(contactId: string): Map<string, ContactEmployment> {
  return new Map(listContactEmployments(contactId).map((row) => [row.id, row]));
}

function worksAtByOrg(contactId: string): Map<string, { is_current: boolean; title: string | null }> {
  const edges = db
    .select()
    .from(graphEdges)
    .where(
      and(
        eq(graphEdges.srcType, "contact"),
        eq(graphEdges.srcId, contactId),
        eq(graphEdges.edgeType, "works_at"),
      ),
    )
    .all();
  return new Map(
    edges.map((edge) => [
      edge.dstId,
      JSON.parse(edge.properties ?? "{}") as { is_current: boolean; title: string | null },
    ]),
  );
}

/** The past Initech row is byte-for-byte what the fixture wrote. */
function expectInitechUntouched(history: History): void {
  expect(rowsById(history.contactId).get(history.initechRow.id)).toEqual(history.initechRow);
}

/** Acme is the single current employment; Globex is kept as past with its title. */
function expectAcmeCurrentGlobexPast(history: History, acmeTitle: string | null): void {
  const rows = listContactEmployments(history.contactId);
  expect(rows).toHaveLength(3);
  const current = rows.filter((row) => row.isCurrent);
  expect(current).toHaveLength(1);
  expect(current[0]?.title).toBe(acmeTitle);
  expect(current[0]?.orgId).not.toBe(history.globex.id);
  expect(rowsById(history.contactId).get(history.globexRow.id)).toMatchObject({
    orgId: history.globex.id,
    title: "CTO",
    startedAt: 1_600_000_000,
    isCurrent: false,
  });
  expectInitechUntouched(history);
}

async function expectReadsAsAcme(history: History, title: string | null): Promise<void> {
  const got = (await invokeAgentTool("get_contact", { contactId: history.contactId })) as {
    company: string | null;
    title: string | null;
    employments: Array<{ orgName: string; isCurrent: boolean }>;
  };
  expect(got.company).toBe("Acme");
  expect(got.title).toBe(title);
  // Past employments stay readable where they already were.
  expect(got.employments).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ orgName: "Globex", isCurrent: false }),
      expect.objectContaining({ orgName: "Initech", isCurrent: false }),
      expect.objectContaining({ orgName: "Acme", isCurrent: true }),
    ]),
  );

  const edges = worksAtByOrg(history.contactId);
  expect(edges.get(history.globex.id)?.is_current).toBe(false);
  expect(edges.get(history.initech.id)?.is_current).toBe(false);
  const current = [...edges.values()].filter((edge) => edge.is_current);
  expect(current).toEqual([expect.objectContaining({ is_current: true, title })]);
}

describe("legacy company writes keep employment history", () => {
  beforeEach(() => {
    resetCoreTables();
  });

  it("update_contact {company} ends current Globex, keeps past Initech, and makes Acme current", async () => {
    const history = await contactWithHistory({ handle: "hist_update", globexCurrent: true });

    await invokeAgentTool("update_contact", {
      contactId: history.contactId,
      company: "Acme",
      title: "VP Sales",
    });

    expectAcmeCurrentGlobexPast(history, "VP Sales");
    await expectReadsAsAcme(history, "VP Sales");
  });

  it("enrich_contact {company} on a contact with only past employments keeps them", async () => {
    const history = await contactWithHistory({ handle: "hist_enrich", globexCurrent: false });

    const result = (await invokeAgentTool("enrich_contact", {
      contactId: history.contactId,
      company: "Acme",
      title: "VP Sales",
    })) as { fieldsUpdated: string[] };

    expect(result.fieldsUpdated).toEqual(expect.arrayContaining(["company", "title"]));
    expectAcmeCurrentGlobexPast(history, "VP Sales");
    await expectReadsAsAcme(history, "VP Sales");
  });

  it("enrich_contact {company} is a no-op while a current employment exists (fill gaps)", async () => {
    const history = await contactWithHistory({ handle: "hist_fill", globexCurrent: true });
    const before = listContactEmployments(history.contactId);

    const result = (await invokeAgentTool("enrich_contact", {
      contactId: history.contactId,
      company: "Acme",
    })) as { fieldsUpdated: string[] };

    expect(result.fieldsUpdated).not.toContain("company");
    expect(listContactEmployments(history.contactId)).toEqual(before);
  });

  it("create_contact match-and-fill with a company keeps the matched contact's history", async () => {
    const history = await contactWithHistory({ handle: "hist_match", globexCurrent: false });

    const matched = (await invokeAgentTool("create_contact", {
      name: "History hist_match",
      platform: "x",
      platformUserId: "hist_match",
      platformHandle: "hist_match",
      company: "Acme",
      title: "VP Sales",
    })) as { id: string; isExisting?: boolean };

    expect(matched.id).toBe(history.contactId);
    expect(matched.isExisting).toBe(true);
    expectAcmeCurrentGlobexPast(history, "VP Sales");
    await expectReadsAsAcme(history, "VP Sales");
  });

  it("clearing company keeps every row and leaves none current", async () => {
    const history = await contactWithHistory({ handle: "hist_clear", globexCurrent: true });

    await invokeAgentTool("update_contact", { contactId: history.contactId, company: "" });

    const rows = listContactEmployments(history.contactId);
    expect(rows.map((row) => row.id).sort()).toEqual(
      [history.globexRow.id, history.initechRow.id].sort(),
    );
    expect(rows.filter((row) => row.isCurrent)).toHaveLength(0);
    expect(rowsById(history.contactId).get(history.globexRow.id)).toMatchObject({
      title: "CTO",
      isCurrent: false,
    });
    expectInitechUntouched(history);

    const got = getContactById(history.contactId);
    expect(got?.company).toBeNull();
    expect(got?.title).toBeNull();
    const edges = worksAtByOrg(history.contactId);
    expect([...edges.values()].every((edge) => edge.is_current === false)).toBe(true);
  });

  it("reuses the current row when company names the current employer", async () => {
    const history = await contactWithHistory({ handle: "hist_same", globexCurrent: true });

    updateContact(history.contactId, { company: "Globex", title: "CEO" });

    const rows = listContactEmployments(history.contactId);
    expect(rows).toHaveLength(2);
    expect(rowsById(history.contactId).get(history.globexRow.id)).toMatchObject({
      title: "CEO",
      isCurrent: true,
    });
    expectInitechUntouched(history);
  });

  it("keeps the current title when company names the current employer and title isn't sent", async () => {
    const history = await contactWithHistory({ handle: "hist_same_ct", globexCurrent: true });

    await invokeAgentTool("update_contact", { contactId: history.contactId, company: "Globex" });

    expect(rowsById(history.contactId).get(history.globexRow.id)).toMatchObject({
      title: "CTO",
      isCurrent: true,
    });
    const got = (await invokeAgentTool("get_contact", { contactId: history.contactId })) as {
      company: string | null;
      title: string | null;
    };
    expect([got.company, got.title]).toEqual(["Globex", "CTO"]);
    expect(worksAtByOrg(history.contactId).get(history.globex.id)).toMatchObject({
      is_current: true,
      title: "CTO",
    });
    expectInitechUntouched(history);

    // A whitespace-only title is absent input here too.
    await invokeAgentTool("update_contact", { contactId: history.contactId, company: "Globex", title: "  " });
    expect(rowsById(history.contactId).get(history.globexRow.id)?.title).toBe("CTO");
  });

  it("still clears the current title for an explicit empty title with the current employer", async () => {
    const history = await contactWithHistory({ handle: "hist_same_clr", globexCurrent: true });

    await invokeAgentTool("update_contact", { contactId: history.contactId, company: "Globex", title: "" });

    expect(rowsById(history.contactId).get(history.globexRow.id)).toMatchObject({
      title: null,
      isCurrent: true,
    });
  });

  it("starts a new employer with no title when only company is sent", async () => {
    const history = await contactWithHistory({ handle: "hist_new_nt", globexCurrent: true });

    await invokeAgentTool("update_contact", { contactId: history.contactId, company: "Acme" });

    expectAcmeCurrentGlobexPast(history, null);
    expect(rowsById(history.contactId).get(history.globexRow.id)?.title).toBe("CTO");
  });

  it("starts a new current stint when company names a past employer, leaving the past stint", async () => {
    const history = await contactWithHistory({ handle: "hist_return", globexCurrent: true });

    updateContact(history.contactId, { company: "Initech", title: "Principal" });

    const rows = listContactEmployments(history.contactId);
    expect(rows).toHaveLength(3);
    const current = rows.filter((row) => row.isCurrent);
    expect(current).toHaveLength(1);
    expect(current[0]).toMatchObject({ orgId: history.initech.id, title: "Principal" });
    expect(current[0]?.id).not.toBe(history.initechRow.id);
    expectInitechUntouched(history);
    expect(getContactById(history.contactId)?.company).toBe("Initech");
  });

  it("a title alone never lands on a past employment", async () => {
    const history = await contactWithHistory({ handle: "hist_title", globexCurrent: false });
    const before = listContactEmployments(history.contactId);

    updateContact(history.contactId, { title: "Founder" });

    expect(listContactEmployments(history.contactId)).toEqual(before);
    expect(getContactById(history.contactId)?.title).toBeNull();
  });

  it("leaves the current title alone for a whitespace-only title without a company", async () => {
    const history = await contactWithHistory({ handle: "hist_blank_only", globexCurrent: true });

    updateContact(history.contactId, { title: "   " });
    expect(rowsById(history.contactId).get(history.globexRow.id)?.title).toBe("CTO");

    // An explicit null is still a request to clear the title.
    updateContact(history.contactId, { title: null });
    expect(rowsById(history.contactId).get(history.globexRow.id)?.title).toBeNull();
    expectInitechUntouched(history);
  });

  it("update_contact {title: \"\"} still clears the current title (the agent's only way to)", async () => {
    const history = await contactWithHistory({ handle: "hist_clr_title", globexCurrent: true });

    await invokeAgentTool("update_contact", { contactId: history.contactId, title: "" });

    const got = (await invokeAgentTool("get_contact", { contactId: history.contactId })) as {
      company: string | null;
      title: string | null;
    };
    expect(got.company).toBe("Globex");
    expect(got.title).toBeNull();
    expect(rowsById(history.contactId).get(history.globexRow.id)).toMatchObject({
      title: null,
      isCurrent: true,
    });
    expectInitechUntouched(history);

    // A whitespace-only title through the agent tool is absent input, not a clear.
    await invokeAgentTool("update_contact", { contactId: history.contactId, title: "Head of X" });
    await invokeAgentTool("update_contact", { contactId: history.contactId, title: "   " });
    expect(rowsById(history.contactId).get(history.globexRow.id)?.title).toBe("Head of X");
  });

  it("treats a whitespace-only title with a company as absent", async () => {
    const history = await contactWithHistory({ handle: "hist_blank", globexCurrent: false });

    const result = (await invokeAgentTool("enrich_contact", {
      contactId: history.contactId,
      company: "Acme",
      title: "   ",
    })) as { fieldsUpdated: string[] };

    expect(result.fieldsUpdated).toContain("company");
    expect(result.fieldsUpdated).not.toContain("title");
    expectAcmeCurrentGlobexPast(history, null);

    updateContact(history.contactId, { company: "Acme", title: "  " });
    const current = listContactEmployments(history.contactId).filter((row) => row.isCurrent);
    expect(current).toHaveLength(1);
    expect(current[0]?.title).toBeNull();
  });
});

describe("a legacy company write records when it ended a stint", () => {
  beforeEach(() => {
    resetCoreTables();
  });

  const nowSeconds = () => Math.floor(Date.now() / 1000);

  it("sets endedAt on the employment a company change ends, and leaves past rows as they were", async () => {
    const history = await contactWithHistory({ handle: "hist_end_move", globexCurrent: true });

    const before = nowSeconds();
    await invokeAgentTool("update_contact", { contactId: history.contactId, company: "Acme", title: "VP" });
    const after = nowSeconds();

    const globex = rowsById(history.contactId).get(history.globexRow.id)!;
    expect(globex.isCurrent).toBe(false);
    expect(globex.endedAt).toBeGreaterThanOrEqual(before);
    expect(globex.endedAt).toBeLessThanOrEqual(after);
    expect(globex.startedAt).toBe(1_600_000_000);
    expectInitechUntouched(history);
    const acme = listContactEmployments(history.contactId).find((row) => row.isCurrent)!;
    expect(acme.endedAt).toBeNull();
  });

  it("sets endedAt on the employment clearing company ends", async () => {
    const history = await contactWithHistory({ handle: "hist_end_clear", globexCurrent: true });

    const before = nowSeconds();
    await invokeAgentTool("update_contact", { contactId: history.contactId, company: "" });

    const globex = rowsById(history.contactId).get(history.globexRow.id)!;
    expect(globex.isCurrent).toBe(false);
    expect(globex.endedAt).toBeGreaterThanOrEqual(before);
    expectInitechUntouched(history);
  });

  it("keeps an endedAt the ended employment already had", async () => {
    const history = await contactWithHistory({ handle: "hist_end_keep", globexCurrent: true });
    updateContactEmployment(history.globexRow.id, { endedAt: 1_650_000_000 });

    await invokeAgentTool("update_contact", { contactId: history.contactId, company: "Acme" });

    expect(rowsById(history.contactId).get(history.globexRow.id)).toMatchObject({
      isCurrent: false,
      endedAt: 1_650_000_000,
    });
  });

  it("get_contact returns each employment's startedAt and endedAt", async () => {
    const history = await contactWithHistory({ handle: "hist_end_read", globexCurrent: true });

    const before = nowSeconds();
    await invokeAgentTool("update_contact", { contactId: history.contactId, company: "Acme" });

    const got = (await invokeAgentTool("get_contact", { contactId: history.contactId })) as {
      employments: Array<{ orgName: string; isCurrent: boolean; startedAt: number | null; endedAt: number | null }>;
    };
    const byOrg = new Map(got.employments.map((row) => [row.orgName, row]));
    expect(byOrg.get("Initech")).toMatchObject({ isCurrent: false, startedAt: 1_500_000_000, endedAt: 1_600_000_000 });
    expect(byOrg.get("Globex")).toMatchObject({ isCurrent: false, startedAt: 1_600_000_000 });
    expect(byOrg.get("Globex")?.endedAt).toBeGreaterThanOrEqual(before);
    expect(byOrg.get("Acme")).toMatchObject({ isCurrent: true, startedAt: null, endedAt: null });
  });

  it("gives a past employment with no end date none, since it didn't end it", async () => {
    const history = await contactWithHistory({ handle: "hist_end_past", globexCurrent: false });

    await invokeAgentTool("update_contact", { contactId: history.contactId, company: "Acme" });
    await invokeAgentTool("update_contact", { contactId: history.contactId, company: "" });

    expect(rowsById(history.contactId).get(history.globexRow.id)).toEqual(history.globexRow);
    expectInitechUntouched(history);
  });
});
