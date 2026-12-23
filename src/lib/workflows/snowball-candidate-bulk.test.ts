import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { GET, PATCH } from "@/app/api/snowball-candidates/route";
import { db } from "@/lib/db/client";
import { contacts, snowballCandidates } from "@/lib/db/schema";
import { getContactById } from "@/lib/db/queries/contacts";
import { createOrgIdentity } from "@/lib/db/queries/org-identities";
import { createOrg } from "@/lib/db/queries/orgs";
import { createWorkflowRun } from "@/lib/db/queries/workflows";
import {
  promoteSnowballCandidates,
  reviewSnowballCandidates,
  snowballCandidatePromotionBlocker,
} from "@/lib/workflows/snowball-candidate-bulk";
import { promoteSnowballCandidate } from "@/lib/workflows/snowball-candidate-promote";
import {
  countSelectableSnowballCandidates,
  countSnowballCandidateFailureReasons,
  getSnowballCandidate,
  listSnowballCandidates,
  recordSnowballCandidateFailure,
  snowballCandidateVersion,
  updateSnowballCandidateReviewStatus,
} from "@/lib/workflows/snowball-candidates";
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

const target = (id: string) => ({ id, version: snowballCandidateVersion(getSnowballCandidate(id)!) });
const statusOf = (id: string) => getSnowballCandidate(id)?.status;
const contactCount = () => db.select().from(contacts).all().length;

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
      expect(listSnowballCandidates({ failureReason: reason }).total).toBe(count);
    }
  });

  it("keeps pages apart when a bulk action gave every row the same time", () => {
    const ids = Array.from({ length: 60 }, (_, index) => quarantine(`p${index}`));
    reviewSnowballCandidates("dismiss", ids.map((id) => ({ id })), 500);
    for (const filter of [{ status: "dismissed" as const }, {}]) {
      const seen = [1, 2, 3].flatMap((page) =>
        listSnowballCandidates({ ...filter, page, pageSize: 25 }).data.map(({ id }) => id)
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
    expect(countSelectableSnowballCandidates({ failureReason: "profile_name_mismatch" })).toBe(59);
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

  it("makes two contacts for one name on two profiles", () => {
    const ids = [quarantine("jane-1", { name: "Jane Doe" }), quarantine("jane-2", { name: "Jane Doe" })];
    const results = promoteSnowballCandidates(ids.map(target));
    expect(results.map(({ outcome }) => outcome)).toEqual(["promoted", "promoted"]);
    expect(contactCount()).toBe(2);
  });

  it("leaves dismissed, changed and company-held rows, and goes on after them", () => {
    const org = createOrg({ name: "Held Org" });
    createOrgIdentity({
      orgId: org.id,
      platform: "linkedin",
      platformUserId: "held",
      platformHandle: "held",
      platformUrl: "https://www.linkedin.com/in/held/",
    });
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

  it("reports a changed row of the same profile as added together, because promotion closes it", () => {
    const first = quarantine("cat", { name: "Cat Doe" });
    const otherRun = newRun();
    const second = quarantine("cat", { name: "Cat D.", run: otherRun });
    const selected = [second, first].map(target);
    quarantine("cat", { name: "Cat D.", run: otherRun, now: 300 });

    expect(promoteSnowballCandidates(selected)).toMatchObject([
      { id: second, outcome: "promoted_together", togetherWith: "Cat Doe", status: "promoted" },
      { id: first, outcome: "promoted" },
    ]);
    expect(contactCount()).toBe(1);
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
    const org = createOrg({ name: "Held Org" });
    createOrgIdentity({
      orgId: org.id,
      platform: "linkedin",
      platformUserId: "held",
      platformHandle: "held",
      platformUrl: "https://www.linkedin.com/in/held/",
    });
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
      expect(snowballCandidatePromotionBlocker(getSnowballCandidate(id)!)).toBe(blocker);
      const promote = () => promoteSnowballCandidate(id, { confirmed: true });
      if (blocker) expect(promote).toThrow();
      else expect(promote).not.toThrow();
    }
  });
});
