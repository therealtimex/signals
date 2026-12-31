import { eq, inArray } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { PATCH as patchOne } from "@/app/api/snowball-candidates/[id]/route";
import { GET, PATCH } from "@/app/api/snowball-candidates/route";
import QuarantinePage from "@/app/dashboard/quarantine/page";
import type { QuarantineCandidateItem, QuarantinePageStats } from "@/app/dashboard/quarantine/types";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { mergeContacts } from "@/lib/contacts/dedupe/merge";
import { db } from "@/lib/db/client";
import { archiveContact, createContact, getContactById } from "@/lib/db/queries/contacts";
import { createIdentity } from "@/lib/db/queries/identities";
import { createWorkflowRun } from "@/lib/db/queries/workflows";
import { contactIdentities, contacts, snowballCandidates } from "@/lib/db/schema";
import {
  getSnowballCandidate,
  listRunSnowballCandidates,
  markMatchingSnowballCandidatesPromoted,
  recordSnowballCandidateFailure,
  recordUnopenedSnowballCandidate,
  summarizeSnowballCandidates,
} from "@/lib/workflows/snowball-candidates";
import { resetCoreTables } from "@/test/db";

const newRun = () =>
  createWorkflowRun({ workflowType: "search", status: "completed", trigger: "template" });

/** A run of its own finds this profile. */
function find(slug: string, at: number, input: {
  run?: ReturnType<typeof newRun>;
  name?: string;
  company?: string | null;
  title?: string | null;
  reason?: string;
  host?: string;
} = {}): string {
  return recordSnowballCandidateFailure({
    run: input.run ?? newRun(),
    candidateName: input.name ?? slug,
    candidateCompany: input.company === undefined ? "Acme" : input.company,
    candidateTitle: input.title,
    profileUrl: `https://${input.host ?? "www.linkedin.com"}/in/${slug}/`,
    reason: input.reason ?? "profile_name_mismatch",
    message: "Not verified",
    now: at,
  })!.id;
}

async function page(params: Record<string, string> = {}) {
  const { props } = await QuarantinePage({ searchParams: Promise.resolve(params) });
  return props as {
    candidates: QuarantineCandidateItem[];
    total: number;
    stats: QuarantinePageStats;
    selectableTotal: number;
    reasonCounts: Array<{ reason: string; count: number }>;
  };
}
const names = async (params?: Record<string, string>) =>
  (await page(params)).candidates.map(({ proposedName }) => proposedName);

const bulk = async (body: unknown) => (await (await PATCH(new Request("http://signals.local/api/snowball-candidates", {
  method: "PATCH",
  body: JSON.stringify(body),
}))).json() as { results: Array<Record<string, unknown>> }).results;

const single = (id: string, body: unknown) => patchOne(
  new Request("http://signals.local", { method: "PATCH", body: JSON.stringify(body) }),
  { params: Promise.resolve({ id }) },
);

type ToolRow = Record<string, unknown> & { id: string };
const list = async (input: Record<string, unknown> = {}) =>
  await invokeAgentTool("list_snowball_candidates", input) as { total: number; data: ToolRow[] };
const update = async (action: string, candidateIds: string[]) =>
  await invokeAgentTool("update_snowball_candidates", { action, candidateIds }) as {
    counts: Record<string, number>;
    results: Array<Record<string, unknown>>;
  };

const statusOf = (id: string) => getSnowballCandidate(id)?.status;

function contactWith(handle: string, name = "Known Person"): string {
  const { id } = createContact({ name });
  createIdentity({
    contactId: id, platform: "linkedin", platformUserId: handle, platformHandle: handle,
    platformUrl: `https://www.linkedin.com/in/${handle}/`,
  });
  return id;
}

beforeEach(() => resetCoreTables());

describe("#919 one card for a LinkedIn profile that several runs found", () => {
  it("shows it once, with the newest find and all its runs, and counts it once", async () => {
    const runs = [newRun(), newRun(), newRun()];
    const ids = runs.map((run, index) => find("Lan-Tran", 100 + index, { run, name: `Lan ${index}` }));
    find("other", 50);

    const { candidates, total, stats, selectableTotal, reasonCounts } = await page();
    expect(candidates.map(({ id }) => id)).toEqual([ids[2], expect.any(String)]);
    expect(candidates[0]).toMatchObject({
      proposedName: "Lan 2",
      attemptCount: 3,
      foundInRuns: [
        { workflowRunId: runs[2].id, at: 102 },
        { workflowRunId: runs[1].id, at: 101 },
        { workflowRunId: runs[0].id, at: 100 },
      ],
    });
    expect(candidates[0].failureHistory.map(({ at }) => at)).toEqual([100, 101, 102]);
    expect([total, stats.identity_unverified, selectableTotal]).toEqual([2, 2, 2]);
    expect(reasonCounts).toEqual([{ reason: "profile_name_mismatch", count: 2 }]);
    // Each run still finds the card under its own filter.
    for (const run of runs) expect(await names({ workflowRunId: run.id })).toEqual(["Lan 2"]);
  });

  it("shows what the last finished check found, not a newer one that could not finish", async () => {
    find("ann", 100, { name: "Ann Found", title: "Founder" });
    find("ann", 200, { name: "Ann Later", reason: "profile_unavailable" });
    recordUnopenedSnowballCandidate({
      run: newRun(), candidateName: "Ann Last", profileUrl: "https://www.linkedin.com/in/ann/",
      reason: "check_paused", now: 300,
    });
    expect(await names()).toEqual(["Ann Found"]);
    expect(await names({ status: "unfinished" })).toEqual([]);
    expect(await names({ search: "ann last" })).toEqual(["Ann Found"]);
    expect((await page()).stats).toMatchObject({ identity_unverified: 1, unfinished: 0 });
    // The attempts and the history are those of all runs, and so is the last time.
    expect((await page()).candidates).toMatchObject([{ attemptCount: 2, lastAttemptAt: 300 }]);
  });

  it("takes company and title from one other find when the shown one has neither", async () => {
    find("ann", 100, { company: "Oldest", title: "Baker" });
    find("ann", 200, { company: "Older", title: null });
    const newest = find("ann", 300, { company: null, title: null });
    const [card] = (await page()).candidates;
    expect(card).toMatchObject({ id: newest, proposedCompany: "Older", proposedTitle: null });
    expect(await names({ search: "older" })).toEqual(["ann"]);
    expect(await names({ search: "OLDEST" })).toEqual(["ann"]);
    expect(await names({ search: "unheard of" })).toEqual([]);

    // A promotion of many adds what the card showed.
    const [result] = await bulk({
      action: "promote", confirmed: true, candidates: [{ id: card.id, version: card.version }],
    });
    expect(result).toMatchObject({ outcome: "promoted", alsoPromoted: [] });
    expect(getContactById(result.contactId as string)).toMatchObject({ company: "Older" });
  });
});

describe("#919 a decision counts for the profile", () => {
  it("dismisses and reopens the rows of every run, for one and for many", async () => {
    const ids = [100, 200, 300].map((at) => find("ann", at));
    for (const decide of [
      async (action: string) => { await single(ids[2], { action }); },
      async (action: string) => {
        const [{ id, version }] = (await page({ status: "all" })).candidates;
        expect(await bulk({ action, candidates: [{ id, version }] }))
          .toMatchObject([{ outcome: action === "dismiss" ? "dismissed" : "reopened" }]);
      },
    ]) {
      await decide("dismiss");
      expect(ids.map(statusOf)).toEqual(["dismissed", "dismissed", "dismissed"]);
      expect(await names()).toEqual([]);
      await decide("reopen");
      expect(ids.map(statusOf)).toEqual(ids.map(() => "identity_unverified"));
      expect(await names()).toEqual(["ann"]);
    }
  });

  it("keeps a dismissed person dismissed when a run finds them again, and says when", async () => {
    const run = newRun();
    const first = find("ann", 100, { run });
    await single(first, { action: "dismiss" });
    // The same run checks again, then another run finds the person.
    find("ann", 200, { run });
    expect(statusOf(first)).toBe("dismissed");
    const later = Math.floor(Date.now() / 1_000) + 60;
    const again = find("ann", later, { name: "Ann Again" });

    expect((await page()).stats).toMatchObject({ identity_unverified: 0, dismissed: 1 });
    expect(await names()).toEqual([]);
    const [card] = (await page({ status: "dismissed" })).candidates;
    expect(card).toMatchObject({ id: again, status: "dismissed", foundAgainAt: later });
    expect(card.promotion).toEqual({ blocker: "dismissed" });

    // An agent dismisses the later row, and the first run checks once more: both change nothing about it.
    await update("dismiss", [again]);
    find("ann", later + 60, { run });
    const [last] = (await page({ status: "dismissed" })).candidates;
    expect(last).toMatchObject({ foundAgainAt: later + 60 });
    expect(last.version).not.toBe(card.version);

    expect(await bulk({ action: "reopen", candidates: [{ id: last.id, version: last.version }] }))
      .toMatchObject([{ outcome: "reopened", status: "identity_unverified" }]);
    expect([first, again].map(statusOf)).toEqual(["identity_unverified", "identity_unverified"]);
    expect((await page()).candidates).toMatchObject([{ foundAgainAt: null }]);
  });

  it("says that the same run found a dismissed person again", async () => {
    const run = newRun();
    await single(find("ann", 100, { run }), { action: "dismiss" });
    const later = Math.floor(Date.now() / 1_000) + 60;
    find("ann", later, { run });
    expect((await page({ status: "dismissed" })).candidates).toMatchObject([{ foundAgainAt: later }]);
  });

  it("doesn't call a find new that was dismissed itself, by a person earlier or by an agent now", async () => {
    // Two cards of one person, each dismissed, as the version before left them.
    const twice = [find("ann", 50), find("ann", 200)];
    twice.forEach((id, index) => db.update(snowballCandidates).set({ status: "dismissed", updatedAt: [100, 300][index] })
      .where(eq(snowballCandidates.id, id)).run());
    expect((await page({ status: "dismissed" })).candidates).toMatchObject([{ foundInRuns: [{ at: 200 }, { at: 50 }], foundAgainAt: null }]);
    find("ann", 400);
    expect((await page({ status: "dismissed" })).candidates).toMatchObject([{ foundAgainAt: 400 }]);

    const first = find("bob", 50);
    db.update(snowballCandidates).set({ status: "dismissed", updatedAt: 100 }).where(eq(snowballCandidates.id, first)).run();
    const again = find("bob", 200);
    expect(await names({ status: "dismissed", search: "bob" })).toEqual(["bob"]);
    await update("dismiss", [again]);
    expect((await page({ status: "dismissed", search: "bob" })).candidates).toMatchObject([{ foundAgainAt: null }]);
  });

  it("doesn't call an older find a new one when only one row was dismissed before", async () => {
    find("ann", 100);
    const newer = find("ann", 200);
    db.update(snowballCandidates).set({ status: "dismissed", updatedAt: 300 })
      .where(eq(snowballCandidates.id, newer)).run();
    expect((await page({ status: "dismissed" })).candidates).toMatchObject([{ id: newer, foundAgainAt: null }]);
    find("ann", 400);
    expect((await page({ status: "dismissed" })).candidates).toMatchObject([{ foundAgainAt: 400 }]);
  });

  it("makes no open card for a promoted person, and shows the row that was promoted", async () => {
    const first = find("ann", 100);
    await single(first, { action: "promote", confirmed: true, name: "Ann Confirmed" });
    find("ann", 200, { name: "Ann Again" });
    expect((await page()).stats).toMatchObject({ identity_unverified: 0, promoted: 1, known: 0 });
    expect((await page({ status: "promoted" })).candidates)
      .toMatchObject([{ id: first, proposedName: "Ann Confirmed", status: "promoted" }]);
    expect((await page({ status: "all" })).selectableTotal).toBe(0);
  });

  const promoteAs = async (id: string, slug: string, more: Record<string, unknown> = {}) => {
    const response = await single(id, {
      action: "promote", confirmed: true, profileUrl: `https://www.linkedin.com/in/${slug}/`, ...more,
    });
    expect(response.status).toBe(200);
    return (await response.json() as { promotedContactId: string }).promotedContactId;
  };
  const addressOf = (id: string) => {
    const { profileKey, profileUrl } = getSnowballCandidate(id)!;
    return [profileKey, profileUrl];
  };

  it("makes one promoted card of a person's finds when the address is corrected while promoting", async () => {
    const ids = [find("ann-wrong", 100), find("ann-wrong", 150, { company: null }), find("ann-wrong", 200)];
    await promoteAs(ids[2], "Ann-Right");
    expect(ids.map(statusOf)).toEqual(["promoted", "promoted", "promoted"]);
    for (const id of ids) expect(addressOf(id)).toEqual(["linkedin.com/in/ann-right", "https://www.linkedin.com/in/Ann-Right/"]);
    expect((await page()).stats).toMatchObject({ identity_unverified: 0, promoted: 1, known: 0 });
    // The wrong address is free again for the person it belongs to.
    const other = find("ann-wrong", 300);
    expect((await page()).candidates).toMatchObject([{ id: other }]);
  });

  it("leaves somebody else at the wrong address open, to be promoted later", async () => {
    const namesake = find("ann-doe", 100, { name: "Ann Doe", company: "Beta" });
    const another = find("ann-doe", 120, { name: "Bob Roe" });
    const ann = find("ann-doe", 200, { name: "Ann D.", company: "Acme" });
    // The name and the company that the person confirmed count.
    const contactId = await promoteAs(ann, "ann-doe-acme", { name: "Ann Doe" });
    expect([namesake, another, ann].map(statusOf)).toEqual(["identity_unverified", "identity_unverified", "promoted"]);
    expect((await page()).stats).toMatchObject({ identity_unverified: 1, promoted: 1 });

    const later = await promoteAs(namesake, "ann-doe");
    expect(later).not.toBe(contactId);
    expect(getContactById(later)).toMatchObject({ name: "Ann Doe", company: "Beta" });
    expect((await page()).stats).toMatchObject({ identity_unverified: 0, promoted: 2 });
  });

  it("closes all open finds when only the case of the address changes", async () => {
    const ids = [find("ann-doe", 100, { name: "A. Doe", company: "Beta" }), find("ann-doe", 200)];
    await promoteAs(ids[1], "Ann-Doe");
    expect(ids.map(statusOf)).toEqual(["promoted", "promoted"]);
    expect(addressOf(ids[1])).toEqual(["linkedin.com/in/ann-doe", "https://www.linkedin.com/in/Ann-Doe/"]);
  });

  it("doesn't hide somebody else when the run already has a row with the right address", async () => {
    const run = newRun();
    const right = find("ann-right", 100, { run, name: "Ann Doe" });
    const wrong = find("ann-wrong", 110, { run, name: "Ann Doe" });
    const namesake = find("ann-wrong", 90, { name: "Ann Doe", company: "Beta" });
    await promoteAs(wrong, "ann-right");
    expect([right, wrong, namesake].map(statusOf)).toEqual(["promoted", "promoted", "identity_unverified"]);
    // One run can't have two rows with the same key, so only the address of this one changes.
    expect(addressOf(wrong)).toEqual(["linkedin.com/in/ann-wrong", "https://www.linkedin.com/in/ann-right/"]);
    // The page and the numbers of the run count Ann as promoted, whatever happens to the other person.
    const peopleOf = () => Object.fromEntries(listRunSnowballCandidates(run.id, 10).map(({ id, person }) => [id, person.status]));
    expect(peopleOf()).toEqual({ [right]: "promoted", [wrong]: "promoted" });
    expect(summarizeSnowballCandidates(run.id)).toMatchObject({ total: 2, promoted: 2, awaitingVerification: 0 });
    expect((await page()).candidates).toMatchObject([{ id: namesake, proposedCompany: "Beta" }]);
    // Also when that run checks the wrong address once more.
    find("ann-wrong", 120, { run, name: "Ann Doe" });
    expect((await page()).candidates).toMatchObject([{ id: namesake }]);
    // When the other person is a contact, Ann's row still names Ann's.
    const contactId = getSnowballCandidate(wrong)!.promotedContactId;
    const other = contactWith("ann-wrong");
    expect((await list()).data).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: wrong, status: "promoted", profileStatus: "known", contactId }),
      expect.objectContaining({ id: namesake, profileStatus: "known", contactId: other }),
    ]));
    db.delete(contacts).where(eq(contacts.id, other)).run();
    expect((await list({ onePerProfile: true, status: "identity_unverified" })).data).toMatchObject([{ id: namesake, profileStatus: "open" }]);
    await promoteAs(namesake, "ann-wrong");
    expect((await page({ status: "promoted" })).candidates.map(({ id }) => id).sort()).toEqual([right, namesake].sort());
  });

  it("doesn't hide others at an address that is no profile", async () => {
    const run = newRun();
    find("ann-right", 100, { run });
    const search = find("ann", 110, { run });
    const other = find("bob", 90);
    db.update(snowballCandidates).set({
      profileKey: "linkedin.com/search/results/people", profileUrl: "https://linkedin.com/search/results/people",
    }).where(inArray(snowballCandidates.id, [search, other])).run();
    await promoteAs(search, "ann-right");
    expect([search, other].map(statusOf)).toEqual(["promoted", "identity_unverified"]);
    expect((await page()).candidates).toMatchObject([{ id: other }]);
  });

  it("doesn't hide others behind a row that 0.2.48 promoted with a corrected address", async () => {
    const run = newRun();
    find("ann-right", 100, { run });
    const wrong = find("ann-wrong", 110, { run });
    const other = find("ann-wrong", 200, { name: "Bob Roe" });
    await promoteAs(wrong, "ann-right");
    // That version left the address of the row as it was; only the account has the confirmed one.
    db.update(snowballCandidates).set({ profileUrl: "https://www.linkedin.com/in/ann-wrong/" })
      .where(eq(snowballCandidates.id, wrong)).run();
    expect((await page()).candidates).toMatchObject([{ id: other }]);
    db.update(contactIdentities).set({ platformData: "{" }).run();
    expect((await page()).stats).toMatchObject({ identity_unverified: 0, promoted: 2 });
  });

  /** A run opened this address, LinkedIn showed the profile of the account, and the check passed. */
  const verify = (id: string, contactId: string) => {
    const { profileUrl, proposedName, proposedCompany } = getSnowballCandidate(id)!;
    const { id: identityId } = db.select().from(contactIdentities).where(eq(contactIdentities.contactId, contactId)).get()!;
    expect(markMatchingSnowballCandidatesPromoted({
      profileUrl, candidateName: proposedName, candidateCompany: proposedCompany, contactId, identityId,
    })).toEqual([id]);
  };

  it("keeps a person promoted whom a run verified through an address that LinkedIn forwards", async () => {
    verify(find("ann-old", 100), contactWith("ann-present"));
    find("ann-old", 200);
    expect((await page()).stats).toMatchObject({ identity_unverified: 0, promoted: 1, known: 0 });
  });

  it("keeps them promoted there, too, when a person had corrected the address of another find", async () => {
    const contactId = await promoteAs(find("ann-wrong", 100), "ann-present");
    verify(find("ann-old", 200), contactId);
    find("ann-old", 300);
    expect((await page()).stats).toMatchObject({ identity_unverified: 0, promoted: 2, known: 0 });
  });

  it("doesn't hide somebody else when the person had been promoted before", async () => {
    // The account names the first row that was promoted to it, not the one below.
    await promoteAs(find("ann-right", 50), "ann-right");
    const run = newRun();
    find("ann-right", 100, { run });
    const wrong = find("ann-wrong", 110, { run, name: "Ann Doe" });
    const other = find("ann-wrong", 90, { name: "Bob Roe" });
    await promoteAs(wrong, "ann-right");
    expect((await page()).candidates).toMatchObject([{ id: other }]);
    find("ann-wrong", 120, { run, name: "Ann Doe" });
    expect((await page()).candidates).toMatchObject([{ id: other }]);
  });

  it("keeps a person promoted whose account has a new address later", async () => {
    const contactId = await promoteAs(find("ann", 100), "ann");
    db.update(contactIdentities).set({ platformUserId: "ann-new", platformHandle: "ann-new", platformUrl: "https://www.linkedin.com/in/ann-new/" })
      .where(eq(contactIdentities.contactId, contactId)).run();
    find("ann", 200);
    expect((await page()).stats).toMatchObject({ identity_unverified: 0, promoted: 1, known: 0 });
  });

  it.each([
    ["linkedin.com/in/john%2ddoe", "https://www.linkedin.com/in/john%2Ddoe/"],
    ["vn.linkedin.com/in/john-doe", "http://vn.linkedin.com/in/john-doe"],
    ["linkedin.com/in/john-doe/en", "https://linkedin.com/in/john-doe/en"],
  ])("closes all open finds of %s, which is the same profile", async (profileKey, profileUrl) => {
    const ids = [find("x", 100, { company: "Beta" }), find("x", 200)];
    db.update(snowballCandidates).set({ profileKey, profileUrl }).where(inArray(snowballCandidates.id, ids)).run();
    await promoteAs(ids[1], "John-Doe");
    expect(ids.map(statusOf)).toEqual(["promoted", "promoted"]);
  });

  it("makes one promoted card of the finds with a country's address, too", async () => {
    const run = newRun();
    const usual = find("ann", 50, { run });
    // The first row's run has the usual address already, so this one keeps its key.
    const ids = [find("ann", 100, { run, host: "vn.linkedin.com" }), find("ann", 200, { host: "vn.linkedin.com", company: "Beta" }), find("ann", 300, { host: "vn.linkedin.com" })];
    await single(ids[2], { action: "promote", confirmed: true });
    expect([usual, ...ids].map(statusOf)).toEqual(["promoted", "promoted", "promoted", "promoted"]);
    expect(ids.map((id) => addressOf(id)[0])).toEqual(["vn.linkedin.com/in/ann", "linkedin.com/in/ann", "linkedin.com/in/ann"]);
    // That row stays settled: a new find with the country's address has nothing to decide.
    find("ann", 400, { host: "vn.linkedin.com" });
    expect((await page()).stats).toMatchObject({ identity_unverified: 0, promoted: 2, known: 0 });
  });

  it("shows the promoted row whose contact is in use", async () => {
    const promote = async (id: string) =>
      (await (await single(id, { action: "promote", confirmed: true })).json() as { promotedContactId: string }).promotedContactId;
    const deleted = await promote(find("ann", 100));
    db.delete(contacts).where(eq(contacts.id, deleted)).run();
    const second = find("ann", 200, { reason: "profile_unavailable" });
    const contactId = await promote(second);
    expect((await page({ status: "promoted" })).candidates).toMatchObject([{ id: second, promotedContactId: contactId }]);
    expect((await list({ onePerProfile: true })).data).toMatchObject([{ id: second, contactId }]);
  });

  it.each(["archived", "deleted"])("is open again for a new find when the promoted person's contact was %s", async (how) => {
    const first = find("ann", 100);
    const response = await single(first, { action: "promote", confirmed: true });
    const { promotedContactId: contactId } = await response.json() as { promotedContactId: string };
    if (how === "archived") archiveContact(contactId, "test");
    else db.delete(contacts).where(eq(contacts.id, contactId)).run();
    expect((await page()).stats).toMatchObject({ identity_unverified: 0, promoted: 1 });

    const again = find("ann", 200);
    expect((await page()).candidates).toMatchObject([{ id: again, status: "identity_unverified" }]);
    expect((await page()).stats).toMatchObject({ identity_unverified: 1, promoted: 0 });
    const [{ id, version }] = (await page()).candidates;
    expect(await bulk({ action: "dismiss", candidates: [{ id, version }] })).toMatchObject([{ outcome: "dismissed" }]);
    expect([first, again].map(statusOf)).toEqual(["promoted", "dismissed"]);
    expect((await page()).stats).toMatchObject({ promoted: 0, dismissed: 1 });
  });

  it("leaves a card alone when a run added a find after the person looked", async () => {
    const seen = find("ann", 100);
    const [{ id, version }] = (await page()).candidates;
    const late = recordUnopenedSnowballCandidate({
      run: newRun(), candidateName: "Ann", profileUrl: "https://www.linkedin.com/in/ann/",
      reason: "check_paused", now: 100,
    })!.id;
    for (const action of ["dismiss", "promote"]) {
      expect(await bulk({ action, confirmed: true, candidates: [{ id, version }] }))
        .toMatchObject([{ id: seen, outcome: "changed", status: "identity_unverified" }]);
    }
    expect([seen, late].map(statusOf)).toEqual(["identity_unverified", "identity_unverified"]);
  });

  it("selects cards, not rows", async () => {
    [100, 200].forEach((at) => find("ann", at));
    find("bob", 300);
    const response = await GET(new Request("http://signals.local/api/snowball-candidates?status=all"));
    const { candidates } = await response.json() as { candidates: Array<{ id: string }> };
    expect(candidates).toHaveLength(2);
    await bulk({ action: "dismiss", candidates });
    expect(db.select().from(snowballCandidates).all().map(({ status }) => status))
      .toEqual(["dismissed", "dismissed", "dismissed"]);
  });
});

describe("#919 a person who is on a contact", () => {
  it.each([
    ["the handle in another case", "Ann-Doe", "www.linkedin.com"],
    ["the address of a country", "ann-doe", "vn.linkedin.com"],
  ])("leaves the open lists, with %s", async (_name, handle, host) => {
    const contactId = contactWith(handle);
    find("ann-doe", 100, { host });
    find("bob", 200);
    const open = await page();
    expect(open.candidates.map(({ proposedName }) => proposedName)).toEqual(["bob"]);
    expect(open.stats).toMatchObject({ identity_unverified: 1, known: 1 });
    expect((await page({ status: "known" })).candidates)
      .toMatchObject([{ proposedName: "ann-doe", knownContact: { id: contactId, name: "Known Person" } }]);
    expect(await names({ status: "all" })).toEqual(["bob", "ann-doe"]);
  });

  it.each([
    ["https://linkedin.com/in/Ann-Doe", "ann-doe"],
    ["https://www.linkedin.com/in/ann-doe/", "ann-doe"],
    ["https://www.linkedin.com/in/nguy%E1%BB%85n-an", "nguy%E1%BB%85n-an"],
    ["https://www.linkedin.com/in/nguyễn-an/", "nguy%E1%BB%85n-an"],
  ])("is known by the address of an account that has LinkedIn's internal ID: %s", async (platformUrl, slug) => {
    const { id } = createContact({ name: "Synced" });
    createIdentity({ contactId: id, platform: "linkedin", platformUserId: "AbC123xyz", platformHandle: "/in/x", platformUrl });
    find(slug, 100);
    find("somebody-else", 200);
    expect(await names()).toEqual(["somebody-else"]);
    const [card] = (await page({ status: "known" })).candidates;
    expect(card).toMatchObject({ knownContact: { id }, promotion: { blocker: "in_contacts" } });
  });

  it("counts them under the other filters of an open list", async () => {
    const run = newRun();
    for (const slug of ["ann-doe", "eve-roe"]) contactWith(slug);
    find("ann-doe", 100, { run });
    find("eve-roe", 200, { reason: "profile_unavailable" });
    find("bob", 300, { run });
    const matches = async (params: Record<string, string>) => {
      const { props } = await QuarantinePage({ searchParams: Promise.resolve(params) });
      return (props as { knownMatches: number }).knownMatches;
    };
    expect(await matches({})).toBe(2);
    expect(await matches({ status: "unfinished" })).toBe(2);
    expect(await matches({ workflowRunId: run.id })).toBe(1);
    expect(await matches({ search: "eve" })).toBe(1);
    expect(await matches({ search: "bob" })).toBe(0);
    expect(await matches({ reason: "profile_name_mismatch" })).toBe(1);
  });

  it("is known by an account that has no address, with the handle in another case", async () => {
    const { id } = createContact({ name: "No address" });
    createIdentity({ contactId: id, platform: "linkedin", platformUserId: "Ann-Doe", platformUrl: null });
    find("ann-doe", 100);
    expect((await page({ status: "known" })).candidates).toMatchObject([{ knownContact: { id } }]);
  });

  it("isn't known by a company's address, a part of an address, or an account on X", async () => {
    const { id } = createContact({ name: "Other" });
    createIdentity({ contactId: id, platform: "linkedin", platformUserId: "AbC1", platformUrl: "https://www.linkedin.com/company/ann" });
    createIdentity({ contactId: id, platform: "linkedin", platformUserId: "AbC2", platformUrl: "https://www.linkedin.com/in/ann-doe" });
    createIdentity({ contactId: id, platform: "linkedin", platformUserId: "AbC3", platformUrl: null });
    createIdentity({ contactId: id, platform: "x", platformUserId: "ann", platformHandle: "ann", platformUrl: "https://x.com/ann" });
    find("ann", 100);
    find("doe", 200);
    expect(await names()).toEqual(["doe", "ann"]);
  });

  it("is open while the contact is archived or the account is not in use", async () => {
    const contactId = contactWith("ann");
    find("ann", 100);
    expect(await names()).toEqual([]);
    db.update(contactIdentities).set({ isActive: 0 }).where(eq(contactIdentities.contactId, contactId)).run();
    expect(await names()).toEqual(["ann"]);
    db.update(contactIdentities).set({ isActive: 1 }).where(eq(contactIdentities.contactId, contactId)).run();
    expect(await names()).toEqual([]);
    archiveContact(contactId, "test");
    expect(await names()).toEqual(["ann"]);
  });

  it("names the contact that is left after merges", async () => {
    const [first, second, third] = [contactWith("ann", "First"), createContact({ name: "Second" }).id, createContact({ name: "Third" }).id];
    mergeContacts({ primaryContactId: second, secondaryContactIds: [first] });
    mergeContacts({ primaryContactId: third, secondaryContactIds: [second] });
    // An account that stayed on a contact which was merged away.
    db.update(contactIdentities).set({ contactId: first }).where(eq(contactIdentities.platformUserId, "ann")).run();
    find("ann", 100);
    expect((await page({ status: "known" })).candidates).toMatchObject([{ knownContact: { id: third, name: "Third" } }]);
    archiveContact(third, "test");
    expect(await names()).toEqual(["ann"]);
  });

  it("stays dismissed or promoted when that was decided", async () => {
    await single(find("ann", 100), { action: "dismiss" });
    contactWith("ann");
    await single(find("bob", 100), { action: "promote", confirmed: true });
    expect((await page()).stats).toMatchObject({ dismissed: 1, promoted: 1, known: 0 });
  });
});

describe("#919 the agent tools", () => {
  it("list rows as before, and say how the person stands", async () => {
    const [first, second] = [find("ann", 100), find("ann", 200)];
    const contactId = contactWith("bob");
    const known = find("bob", 300);
    const rows = await list();
    expect(rows.total).toBe(3);
    expect(rows.data).toMatchObject([
      { id: known, status: "identity_unverified", profileStatus: "known", contactId, otherCandidateIds: [] },
      { id: second, profileStatus: "open", contactId: null, otherCandidateIds: [first], otherCandidateCount: 1 },
      { id: first, profileStatus: "open", otherCandidateIds: [second] },
    ]);

    const people = await list({ onePerProfile: true });
    expect(people.total).toBe(2);
    expect(people.data.map(({ id }) => id)).toEqual([known, second]);
    // People to decide: those on a contact are left out.
    expect((await list({ onePerProfile: true, status: "identity_unverified" })).data.map(({ id }) => id))
      .toEqual([second]);
    for (const row of [...rows.data, ...people.data]) {
      expect(row).not.toHaveProperty("version");
      expect(row).not.toHaveProperty("knownContact");
      expect(row).not.toHaveProperty("foundInRuns");
    }
  });

  it("name at most 20 other rows, and how many there are", async () => {
    const ids = Array.from({ length: 25 }, (_, index) => find("ann", 100 + index));
    const [person] = (await list({ onePerProfile: true })).data;
    expect(person).toMatchObject({ id: ids[24], otherCandidateCount: 24, otherCandidateIds: ids.slice(4, 24).reverse() });
  });

  it("decide for the profile, with one result for each ID and the others named", async () => {
    const [first, second, third] = [100, 200, 300].map((at) => find("ann", at));
    expect(await update("dismiss", [first, second])).toMatchObject({
      counts: { dismissed: 2 },
      results: [
        { candidateId: first, outcome: "dismissed", alsoChanged: [third] },
        { candidateId: second, outcome: "dismissed", alsoChanged: [third] },
      ],
    });
    expect([first, second, third].map(statusOf)).toEqual(["dismissed", "dismissed", "dismissed"]);
    expect((await update("dismiss", [third])).counts).toEqual({ unchanged: 1 });
    // A later find is open as a row; a call for the row that is dismissed already closes it, too.
    const late = find("ann", 400);
    expect((await update("dismiss", [first])).results)
      .toEqual([{ candidateId: first, name: "ann", status: "dismissed", outcome: "dismissed", alsoChanged: [late] }]);
    expect((await update("reopen", [late])).results).toMatchObject([{ outcome: "reopened" }]);
    expect([first, late].map(statusOf)).toEqual(["identity_unverified", "identity_unverified"]);
  });

  it("still dismiss the open row of a person who was promoted in another run", async () => {
    const promoted = find("ann", 100);
    await single(promoted, { action: "promote", confirmed: true });
    const open = find("ann", 200);
    const { data } = await list();
    const contactId = getSnowballCandidate(promoted)!.promotedContactId;
    expect(contactId).toEqual(expect.any(String));
    expect(data).toMatchObject([
      { id: promoted, status: "promoted", profileStatus: "promoted", contactId },
      { id: open, status: "identity_unverified", profileStatus: "promoted", contactId },
    ]);
    expect((await update("dismiss", [open, promoted])).results)
      .toMatchObject([{ outcome: "dismissed" }, { outcome: "already_promoted" }]);
    expect([promoted, open].map(statusOf)).toEqual(["promoted", "dismissed"]);
    expect((await page()).stats).toMatchObject({ promoted: 1, dismissed: 0 });
  });
});

it("#919 a run counts its people as they stand now", async () => {
  const run = newRun();
  const earlier = [find("ann", 100), find("bob", 100)];
  ["ann", "bob", "cat", "dan"].forEach((slug) => find(slug, 200, { run }));
  find("eve", 200, { run, reason: "profile_unavailable" });
  contactWith("cat");
  await single(earlier[0], { action: "promote", confirmed: true });
  // Promoting closes the rows that are there. A run that finds the person later has an open one.
  const later = newRun();
  find("ann", 300, { run: later });
  await single(earlier[1], { action: "dismiss" });
  expect(summarizeSnowballCandidates(run.id)).toEqual({
    total: 5, awaitingVerification: 2, checkUnfinished: 1, promoted: 1, dismissed: 1, known: 1,
  });
  expect(summarizeSnowballCandidates(later.id)).toMatchObject({ total: 1, awaitingVerification: 0, known: 1 });
  // Bob was dismissed before this run found them, so nobody has to decide again.
  find("bob", 400, { run: later });
  expect(summarizeSnowballCandidates(later.id)).toMatchObject({ total: 2, awaitingVerification: 0, dismissed: 1, known: 1 });
  // A find that somebody dismissed is dismissed, also when the person is promoted in another run.
  const last = newRun();
  await update("dismiss", [find("ann", 350, { run: last })]);
  expect(summarizeSnowballCandidates(last.id)).toMatchObject({ total: 1, dismissed: 1, known: 0 });
});
