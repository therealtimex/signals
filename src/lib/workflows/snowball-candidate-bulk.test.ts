import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { GET, PATCH } from "@/app/api/snowball-candidates/route";
import QuarantinePage from "@/app/dashboard/quarantine/page";
import { buildPromotePreview } from "@/app/dashboard/quarantine/quarantine-utils";
import type { QuarantineCandidateItem } from "@/app/dashboard/quarantine/types";
import { db } from "@/lib/db/client";
import { contacts, snowballCandidates } from "@/lib/db/schema";
import { archiveContact, getContactById } from "@/lib/db/queries/contacts";
import { createOrgIdentity } from "@/lib/db/queries/org-identities";
import { createOrg } from "@/lib/db/queries/orgs";
import { createWorkflowRun } from "@/lib/db/queries/workflows";
import {
  previewSnowballCandidatePromotions,
  promoteSnowballCandidates,
  reviewSnowballCandidates,
} from "@/lib/workflows/snowball-candidate-bulk";
import { promoteSnowballCandidate } from "@/lib/workflows/snowball-candidate-promote";
import {
  countSnowballCandidateFailureReasons,
  getSnowballCandidate,
  listSelectableSnowballCandidates,
  listSnowballCards,
  recordSnowballCandidateFailure,
  updateSnowballCandidateReviewStatus,
} from "@/lib/workflows/snowball-candidates";
import { readSnowballCardsOf } from "@/lib/workflows/snowball-candidate-cards";
import { resetCoreTables } from "@/test/db";

function newRun() {
  return createWorkflowRun({ workflowType: "search", status: "completed", trigger: "template" });
}

let run: ReturnType<typeof newRun>;

function quarantine(slug: string, input: {
  name?: string;
  company?: string;
  reason?: string;
  profileUrl?: string;
  run?: ReturnType<typeof newRun>;
  now?: number;
} = {}): string {
  return recordSnowballCandidateFailure({
    run: input.run ?? run,
    candidateName: input.name ?? slug,
    candidateCompany: input.company ?? "Acme",
    profileUrl: input.profileUrl ?? `https://www.linkedin.com/in/${slug}/`,
    reason: input.reason ?? "profile_name_mismatch",
    message: "Not verified",
    now: input.now ?? 100,
  })!.id;
}

const target = (id: string) => ({ id, version: readSnowballCardsOf([id]).get(id)!.version });
const statusOf = (id: string) => getSnowballCandidate(id)?.status;
const contactCount = () => db.select().from(contacts).all().length;

function holdByCompany(handle: string) {
  createOrgIdentity({
    orgId: createOrg({ name: "Held Org" }).id,
    platform: "linkedin",
    platformUserId: handle,
    platformHandle: handle,
    platformUrl: `https://www.linkedin.com/in/${handle}/`,
  });
}

async function select(query: string) {
  const response = await GET(new Request(`http://signals.local/api/snowball-candidates?${query}`));
  return (await response.json() as {
    candidates: Array<{ id: string; status: string; version: string }>;
  }).candidates;
}

function patch(body: unknown) {
  return PATCH(new Request("http://signals.local/api/snowball-candidates", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }));
}

/** The cards with these rows as the page shows them now. */
async function onPage(ids: string[]) {
  const page = await QuarantinePage({ searchParams: Promise.resolve({ status: "all" }) });
  const { candidates } = page.props as { candidates: QuarantineCandidateItem[] };
  const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]));
  return ids.map((id) => byId.get(id)!);
}

/** The confirmation's text for these rows, ticked in this order on the real page. */
async function confirmationFor(ids: string[]) {
  const { ready, ...rest } = buildPromotePreview(await onPage(ids));
  return { rows: ready.map(({ candidate: _candidate, ...text }) => JSON.stringify(text)), ...rest };
}

beforeEach(() => {
  resetCoreTables();
  run = newRun();
});

describe("Quarantine filter and counts", () => {
  it("counts each reason under the other active filters", () => {
    quarantine("ann");
    quarantine("bob", { company: "Beta" });
    quarantine("cat", { reason: "profile_unavailable" });
    updateSnowballCandidateReviewStatus(quarantine("dan"), "dismissed");

    expect(countSnowballCandidateFailureReasons({ status: "identity_unverified" })).toEqual([
      { reason: "profile_name_mismatch", count: 2 },
      { reason: "profile_unavailable", count: 1 },
    ]);
    // The reason that is already picked doesn't hide the others.
    expect(countSnowballCandidateFailureReasons({
      status: "identity_unverified",
      search: "beta",
      ...{ failureReason: "profile_unavailable" },
    })).toEqual([{ reason: "profile_name_mismatch", count: 1 }]);
    for (const { reason, count } of countSnowballCandidateFailureReasons()) {
      expect(listSnowballCards({ failureReason: reason }).total).toBe(count);
    }
  });

  it("keeps pages apart when a bulk action gave every row the same time", () => {
    const ids = Array.from({ length: 60 }, (_, index) => quarantine(`p${index}`));
    reviewSnowballCandidates("dismiss", ids.map((id) => ({ id })), 500);
    for (const filter of [{ status: "dismissed" as const }, {}]) {
      const seen = [1, 2, 3].flatMap((page) =>
        listSnowballCards({ ...filter, page, pageSize: 25 }).data.map(({ id }) => id)
      );
      expect(new Set(seen)).toEqual(new Set(ids));
    }
  });
});

describe("Selecting every row that matches", () => {
  it("returns the rows of all pages for the page's own filter, without promoted ones", async () => {
    const ids = Array.from({ length: 60 }, (_, index) => quarantine(`p${index}`));
    quarantine("other", { reason: "profile_unavailable" });
    promoteSnowballCandidate(ids[0], { confirmed: true });
    const dismissed = ids[1];
    updateSnowballCandidateReviewStatus(dismissed, "dismissed");

    const open = await select("reason=profile_name_mismatch");
    expect(new Set(open.map(({ id }) => id))).toEqual(new Set(ids.slice(2)));
    const all = await select("status=all&reason=profile_name_mismatch");
    expect(new Set(all.map(({ id }) => id))).toEqual(new Set(ids.slice(1)));
    expect(listSelectableSnowballCandidates({ failureReason: "profile_name_mismatch" })).toHaveLength(59);
    expect(await select("status=promoted")).toEqual([]);
  });

  it("leaves a row that arrives between the count and the action alone", async () => {
    const ids = Array.from({ length: 30 }, (_, index) => quarantine(`p${index}`));
    const counted = await select("");
    expect(counted).toHaveLength(30);

    const late = quarantine("late", { now: 200 });
    const response = await patch({
      action: "dismiss",
      candidates: counted.map(({ id, version }) => ({ id, version })),
    });
    const { results } = await response.json() as { results: Array<{ outcome: string }> };
    expect(results).toHaveLength(30);
    expect(results.every(({ outcome }) => outcome === "dismissed")).toBe(true);
    expect(ids.every((id) => statusOf(id) === "dismissed")).toBe(true);
    expect(statusOf(late)).toBe("identity_unverified");
  });
});

describe("Bulk dismiss and reopen", () => {
  it("reports promoted, unknown and already dismissed rows next to the ones it changed", () => {
    const [open, promoted, dismissed] = [quarantine("ann"), quarantine("bob"), quarantine("cat")];
    promoteSnowballCandidate(promoted, { confirmed: true, now: 200 });
    updateSnowballCandidateReviewStatus(dismissed, "dismissed", 200);
    const promotedBefore = getSnowballCandidate(promoted);
    const dismissedBefore = getSnowballCandidate(dismissed);

    const targets = [open, promoted, "missing", dismissed, open].map((id) => ({ id }));
    expect(reviewSnowballCandidates("dismiss", targets, 300)).toEqual([
      { id: open, name: "ann", status: "dismissed", outcome: "dismissed" },
      { id: promoted, name: "bob", status: "promoted", outcome: "already_promoted" },
      { id: "missing", name: null, status: null, outcome: "not_found" },
      { id: dismissed, name: "cat", status: "dismissed", outcome: "unchanged" },
    ]);
    expect(getSnowballCandidate(open)).toMatchObject({ status: "dismissed", updatedAt: 300 });
    expect(getSnowballCandidate(promoted)).toEqual(promotedBefore);
    expect(getSnowballCandidate(dismissed)).toEqual(dismissedBefore);

    expect(reviewSnowballCandidates("reopen", targets, 400).map(({ outcome }) => outcome))
      .toEqual(["reopened", "already_promoted", "not_found", "reopened"]);
    expect(statusOf(open)).toBe("identity_unverified");
    expect(getSnowballCandidate(promoted)).toEqual(promotedBefore);
  });

  it("reports a row that changed after it was selected and does not overwrite it", async () => {
    const [checkedAgain, promoted, same] = [quarantine("ann"), quarantine("bob"), quarantine("cat")];
    const selected = [checkedAgain, promoted, same].map(target);
    quarantine("ann", { reason: "profile_unavailable" }); // Same second, another check.
    promoteSnowballCandidate(promoted, { confirmed: true, now: 100 });

    const response = await patch({ action: "dismiss", candidates: selected });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ results: [
      { id: checkedAgain, outcome: "changed", status: "identity_unverified" },
      { id: promoted, outcome: "already_promoted", status: "promoted" },
      { id: same, outcome: "dismissed" },
    ] });
    expect(statusOf(checkedAgain)).toBe("identity_unverified");
    expect(statusOf(promoted)).toBe("promoted");
  });

  it("refuses an empty, an oversized and a malformed request", async () => {
    const id = quarantine("ann");
    const many = (length: number) =>
      Array.from({ length }, (_, index) => ({ id: `x${index}`, version: "v" }));
    for (const body of [
      { action: "dismiss", candidates: [] },
      { action: "dismiss", candidates: many(1_001) },
      { action: "dismiss", candidates: [{ id }] },
      { action: "promote", candidates: [target(id)] },
      { action: "promote", confirmed: true, candidates: many(101) },
      { action: "delete", candidates: [target(id)] },
      null,
    ]) {
      expect((await patch(body)).status).toBe(400);
    }
    expect(statusOf(id)).toBe("identity_unverified");
  });
});

describe("Bulk promote", () => {
  it("handles a good, an incomplete, a promoted row and two rows of one person on their own", async () => {
    const good = quarantine("ann", { name: "Ann Good" });
    const incomplete = quarantine("x", {
      name: "No Profile",
      profileUrl: "https://www.linkedin.com/404/",
      reason: "profile_url_invalid",
    });
    const promoted = quarantine("bob", { name: "Bob Before" });
    promoteSnowballCandidate(promoted, { confirmed: true });
    const twin = quarantine("Cat-Doe", { name: "Cat Doe", company: "First" });
    const twinAgain = quarantine("cat-doe", { name: "Catherine Doe", company: "Second", run: newRun() });
    const contactsBefore = contactCount();

    const response = await patch({
      action: "promote",
      confirmed: true,
      candidates: [good, incomplete, promoted, twin, twinAgain].map(target),
    });
    expect(response.status).toBe(200);
    const { results } = await response.json() as {
      results: Array<{ id: string; outcome: string; contactId?: string }>;
    };
    expect(results).toMatchObject([
      { id: good, name: "Ann Good", outcome: "promoted", status: "promoted" },
      { id: incomplete, name: "No Profile", outcome: "left_out", blocker: "profile_address" },
      { id: promoted, name: "Bob Before", outcome: "already_promoted" },
      { id: twin, name: "Cat Doe", outcome: "promoted" },
      { id: twinAgain, outcome: "promoted_together", togetherWith: "Cat Doe", status: "promoted" },
    ]);
    expect(results[4].contactId).toBe(results[3].contactId);
    expect(contactCount()).toBe(contactsBefore + 2);
    expect(statusOf(incomplete)).toBe("identity_unverified");
    expect(getContactById(results[3].contactId!))
      .toMatchObject({ name: "Cat Doe", company: "First" });
  });

  describe("one profile under several address forms", () => {
    const forms = {
      www: "https://www.linkedin.com/in/lan-tran/",
      vn: "https://vn.linkedin.com/in/lan-tran",
      // LinkedIn ignores the case of the handle, and so does the row's key.
      uk: "https://uk.linkedin.com/in/Lan-Tran",
    };
    const orders: Array<Array<keyof typeof forms>> = [
      ["www", "vn"],
      ["vn", "www"],
      ["vn", "uk"],
      ["uk", "vn"],
      ["www", "vn", "uk"],
      ["uk", "www", "vn"],
      ["vn", "uk", "www"],
    ];

    describe.each(["the same run", "different runs"])("from %s", (runs) => {
      it.each(orders.map((order) => [order.join(", "), order] as const))(
        "makes one contact and says so for %s",
        (_name, order) => {
          const ids = order.map((form) => quarantine(form, {
            name: `Lan ${form}`,
            profileUrl: forms[form],
            run: runs === "the same run" ? run : newRun(),
          }));
          const results = promoteSnowballCandidates(ids.map(target));
          expect(results.map(({ outcome }) => outcome))
            .toEqual(["promoted", ...order.slice(1).map(() => "promoted_together")]);
          expect(results.slice(1).every(({ togetherWith }) => togetherWith === `Lan ${order[0]}`))
            .toBe(true);
          expect(new Set(results.map(({ contactId }) => contactId)).size).toBe(1);
          expect(results[0].alsoPromoted).toEqual([]);
          expect(ids.map(statusOf)).toEqual(ids.map(() => "promoted"));
          expect(contactCount()).toBe(1);
        },
      );
    });

    it.each([[["www", "vn"]], [["vn", "www"]]] as const)(
      "promises one contact in the confirmation, in the order %s",
      async (order) => {
        const ids = order.map((form) =>
          quarantine(form, { name: "Lan Tran", profileUrl: forms[form] })
        );
        const { rows } = await confirmationFor(ids);
        expect(rows[1]).not.toContain("another LinkedIn profile");
        expect(rows[1]).toContain("They become one contact");
        expect(rows.join()).not.toContain("This also promotes");
      },
    );

    it.each([[["www", "vn"]], [["vn", "www"]]] as const)(
      "reports a row that changed as what it became, in the order %s",
      (order) => {
        const rows = order.map((form) => ({
          form,
          id: quarantine(form, { name: `Lan ${form}`, profileUrl: forms[form] }),
        }));
        const selected = rows.map(({ id }) => target(id));
        const changed = rows[0];
        quarantine(changed.form, { name: "Changed", profileUrl: forms[changed.form] });

        const results = promoteSnowballCandidates(selected);
        // Promotion closes an open row with the usual address, and leaves another address open.
        expect(results.map(({ outcome }) => outcome))
          .toEqual([changed.form === "www" ? "promoted_together" : "changed", "promoted"]);
        expect(results.map(({ status }) => status)).toEqual(rows.map(({ id }) => statusOf(id)));
        expect(contactCount()).toBe(1);
      },
    );
  });

  it("knows the contact that already has the profile, and whether it is archived", async () => {
    const first = quarantine("lan-tran", { name: "Lan Tran" });
    const contactId = promoteSnowballCandidate(first, { confirmed: true }).promotedContactId!;
    const again = quarantine("lan-tran", {
      name: "Tran Lan",
      profileUrl: "https://vn.linkedin.com/in/lan-tran",
      run: newRun(),
    });
    const fresh = quarantine("ann");
    const { rows } = await confirmationFor([again, fresh]);
    expect(rows[0]).toContain("already on the contact Lan Tran.");
    expect(rows[1]).not.toContain("already on the contact");

    const preview = () => previewSnowballCandidatePromotions(
      [again, fresh].map((id) => getSnowballCandidate(id)!),
    );
    expect(preview()).toMatchObject([
      { blocker: null, contact: { id: contactId, name: "Lan Tran", archived: false } },
      { blocker: null, contact: null },
    ]);
    archiveContact(contactId, "test");
    expect(preview()[0]).toMatchObject({ contact: { id: contactId, archived: true } });

    expect(promoteSnowballCandidates([target(again)])).toMatchObject([{ outcome: "promoted", contactId }]);
    expect(contactCount()).toBe(1);
  });

  it("names the open card that was not selected and is closed too, before and after", async () => {
    const [older, open] = ["Older", "Open"].map((name, index) =>
      quarantine("cat", { name, run: newRun(), now: 100 + index })
    );
    const [ticked, otherCountry] = ["vn", "fr"].map((country) =>
      quarantine("cat", { name: country, profileUrl: `https://${country}.linkedin.com/in/cat` })
    );
    quarantine("someone-else");

    // The rows of the card itself are no others, whichever of them is promoted.
    expect(previewSnowballCandidatePromotions([getSnowballCandidate(open)!])).toMatchObject([{ closes: [] }]);
    const dogs = [100, 200].map((now) => quarantine("dog", { run: newRun(), now }));
    expect(promoteSnowballCandidates([target(dogs[0])])).toMatchObject([{ outcome: "promoted", alsoPromoted: [] }]);
    expect(dogs.map(statusOf)).toEqual(["promoted", "promoted"]);

    // Promotion doesn't close a card with a country's address, so it isn't announced.
    expect((await confirmationFor([open])).rows[0]).not.toContain("This also promotes");
    expect((await confirmationFor([ticked])).rows[0]).toContain(
      "This also promotes 1 other candidate with the same LinkedIn profile: Open.",
    );
    expect(promoteSnowballCandidates([target(ticked)])).toMatchObject([
      { outcome: "promoted", alsoPromoted: [{ id: open, name: "Open" }] },
    ]);
    expect([older, open, ticked, otherCountry].map(statusOf))
      .toEqual(["promoted", "promoted", "promoted", "identity_unverified"]);
  });

  describe("a profile that a company holds, with the handle in another case", () => {
    const spellings = ["Lan-Tran", "lan-tran"];
    const cases = ["lan-tran", "Lan-Tran", "LAN-TRAN"].flatMap((held) =>
      [spellings, [...spellings].reverse()].map((order) => [held, order.join(", "), order] as const)
    );
    // Two cards: rows with one address are one.
    const quarantineAll = (order: readonly string[]) => order.map((slug, index) =>
      quarantine(slug, {
        name: `Lan ${slug}`,
        profileUrl: `https://${["www", "vn"][index]}.linkedin.com/in/${slug}`,
      })
    );
    const expectNothingPromoted = (ids: string[]) => {
      expect(ids.map(statusOf)).toEqual(ids.map(() => "identity_unverified"));
      expect(contactCount()).toBe(0);
    };

    it.each(cases)("held as %s: leaves out both rows in the confirmation, ticked %s", async (held, _name, order) => {
      holdByCompany(held);
      const ids = quarantineAll(order);
      const good = quarantine("ann");

      const { ready, leftOut } = buildPromotePreview(await onPage([...ids, good]));
      expect(ready.map(({ candidate }) => candidate.id)).toEqual([good]);
      expect(leftOut.map(({ candidate, blocker }) => [candidate.id, blocker]))
        .toEqual(ids.map((id) => [id, "company_profile"]));

      const response = await patch({
        action: "promote",
        confirmed: true,
        candidates: ready.map(({ candidate: { id, version } }) => ({ id, version })),
      });
      const { results } = await response.json() as { results: Array<{ id: string; outcome: string }> };
      expect(results).toMatchObject([{ id: good, outcome: "promoted", alsoPromoted: [] }]);
      expect(ids.map(statusOf)).toEqual(["identity_unverified", "identity_unverified"]);
      expect(contactCount()).toBe(1);
    });

    it.each(cases)("held as %s since the confirmation: the server leaves out both rows, sent %s", async (held, _name, order) => {
      const ids = quarantineAll(order);
      const { ready } = buildPromotePreview(await onPage(ids));
      expect(ready).toHaveLength(2);
      holdByCompany(held);

      const response = await patch({
        action: "promote",
        confirmed: true,
        candidates: ready.map(({ candidate: { id, version } }) => ({ id, version })),
      });
      const { results } = await response.json() as { results: unknown[] };
      expect(results).toMatchObject(ids.map((id) => (
        { id, outcome: "left_out", blocker: "company_profile", status: "identity_unverified" }
      )));
      expectNothingPromoted(ids);
    });

    it.each([[spellings], [[...spellings].reverse()]])(
      "leaves out a row that was ticked before the company had the profile, %s",
      async (order) => {
        const ids = quarantineAll(order);
        const [early] = await onPage([ids[0]]);
        holdByCompany("lan-tran");
        const [late] = await onPage([ids[1]]);
        for (const ticked of [[early, late], [late, early]]) {
          const { ready, leftOut } = buildPromotePreview(ticked);
          expect(ready).toEqual([]);
          expect(leftOut.map(({ blocker }) => blocker)).toEqual(["company_profile", "company_profile"]);
        }
      },
    );
  });

  describe("a profile that a contact holds, with the handle in another case", () => {
    function contactWith(slug: string, name: string): string {
      return promoteSnowballCandidate(quarantine(slug, { name, run: newRun() }), { confirmed: true })
        .promotedContactId!;
    }

    it.each([
      [["Lan-Tran", "lan-tran"]],
      [["lan-tran", "Lan-Tran"]],
      [["LAN-TRAN"]],
    ])("adds no second contact for %s", async (order) => {
      const contactId = contactWith("lan-tran", "Lan Known");
      const ids = order.map((slug, index) => quarantine(slug, {
        name: `New ${slug}`,
        profileUrl: `https://${["vn", "fr"][index]}.linkedin.com/in/${slug}`,
      }));

      const { rows, summary } = await confirmationFor(ids);
      expect(rows[0]).toContain("already on the contact Lan Known. No new contact is added.");
      expect(summary).toContain("Nobody is added to Contacts");

      const results = promoteSnowballCandidates(ids.map(target));
      expect(results.map(({ outcome }) => outcome))
        .toEqual(["promoted", ...order.slice(1).map(() => "promoted_together")]);
      expect(results.every((result) => result.contactId === contactId)).toBe(true);
      expect(ids.map(statusOf)).toEqual(ids.map(() => "promoted"));
      expect(contactCount()).toBe(1);
    });

    it("prefers the same spelling, then a contact that isn't archived", () => {
      const lower = contactWith("lan-tran", "Lower");
      const upper = contactWith("Lan-Tran", "Upper");
      expect(upper).not.toBe(lower);
      archiveContact(lower, "test");
      const goesTo = (slug: string) => promoteSnowballCandidates([
        target(quarantine(slug, { run: newRun() })),
      ])[0].contactId;
      expect(goesTo("lan-tran")).toBe(lower);
      expect(goesTo("Lan-Tran")).toBe(upper);
      expect(goesTo("LAN-TRAN")).toBe(upper);
    });
  });

  it("makes two contacts for one name on two profiles", () => {
    const ids = [quarantine("jane-1", { name: "Jane Doe" }), quarantine("jane-2", { name: "Jane Doe" })];
    const results = promoteSnowballCandidates(ids.map(target));
    expect(results.map(({ outcome }) => outcome)).toEqual(["promoted", "promoted"]);
    expect(contactCount()).toBe(2);
  });

  it("leaves dismissed, changed and company-held rows, and goes on after them", () => {
    holdByCompany("held");
    const [dismissed, changed, held, good] =
      [quarantine("ann"), quarantine("bob"), quarantine("held"), quarantine("cat")];
    updateSnowballCandidateReviewStatus(dismissed, "dismissed");
    const selected = [dismissed, changed, held, good].map(target);
    quarantine("bob", { name: "Someone Else" });

    expect(promoteSnowballCandidates(selected)).toMatchObject([
      { outcome: "left_out", blocker: "dismissed" },
      { outcome: "changed" },
      { outcome: "left_out", blocker: "company_profile" },
      { outcome: "promoted" },
    ]);
    expect(contactCount()).toBe(1);
    expect(statusOf(dismissed)).toBe("dismissed");
    expect(statusOf(changed)).toBe("identity_unverified");
  });

  it("promotes neither row of a profile that changed in one run", () => {
    const first = quarantine("cat", { name: "Cat Doe" });
    const otherRun = newRun();
    const second = quarantine("cat", { name: "Cat D.", run: otherRun });
    const selected = [second, first].map(target);
    quarantine("cat", { name: "Cat D.", run: otherRun, now: 300 });

    expect(promoteSnowballCandidates(selected)).toMatchObject([
      { id: second, outcome: "changed", status: "identity_unverified" },
      { id: first, outcome: "changed", status: "identity_unverified" },
    ]);
    expect(contactCount()).toBe(0);
  });

  it("goes on when one row fails unexpectedly", () => {
    const [bad, good] = [quarantine("bad"), quarantine("good")];
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    db.$client.exec(`CREATE TEMP TRIGGER fail_bad BEFORE INSERT ON contacts
      WHEN NEW.name = 'bad' BEGIN SELECT RAISE(ABORT, 'disk trouble'); END`);
    try {
      expect(promoteSnowballCandidates([bad, good].map(target))).toMatchObject([
        { id: bad, outcome: "failed", status: "identity_unverified" },
        { id: good, outcome: "promoted" },
      ]);
      expect(log).toHaveBeenCalledOnce();
    } finally {
      db.$client.exec("DROP TRIGGER fail_bad");
      log.mockRestore();
    }
    expect(contactCount()).toBe(1);
    expect(statusOf(bad)).toBe("identity_unverified");
  });

  it("names a blocker exactly when a single promotion refuses the row", () => {
    holdByCompany("held");
    const dismissed = quarantine("gone");
    updateSnowballCandidateReviewStatus(dismissed, "dismissed");
    const nameless = quarantine("nameless");
    db.update(snowballCandidates).set({ proposedName: "  " })
      .where(eq(snowballCandidates.id, nameless)).run();
    const rows: Array<[string, string | null]> = [
      [quarantine("fine"), null],
      [quarantine("held"), "company_profile"],
      [quarantine("c", { profileUrl: "https://www.linkedin.com/company/acme/" }), "profile_address"],
      [quarantine("h", { profileUrl: "http://example.com/jane" }), "profile_address"],
      [nameless, "name_missing"],
      [dismissed, "dismissed"],
    ];
    for (const [id, blocker] of rows) {
      expect(previewSnowballCandidatePromotions([getSnowballCandidate(id)!])[0].blocker).toBe(blocker);
      const promote = () => promoteSnowballCandidate(id, { confirmed: true });
      if (blocker) expect(promote).toThrow();
      else expect(promote).not.toThrow();
    }
  });
});
