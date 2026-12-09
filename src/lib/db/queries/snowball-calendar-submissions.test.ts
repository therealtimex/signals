import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { resetCoreTables } from "@/test/db";
import { db } from "@/lib/db/client";
import { snowballCalendarSubmissions } from "@/lib/db/schema";
import { reserveCalendarIntent, acceptCalendarIntent, reserveCalendarDeployment, rejectCalendarIntent, retainedCalendarIntent, rejectFinalCalendarIntent, rejectedCalendarProposal, calendarProposalDigest } from "./snowball-calendar-submissions";
import { claimSeedWithSchedule, pruneSnowballSeedLedger, releaseSeedClaim, SNOWBALL_SEED_CLAIM_TTL_MS, SNOWBALL_SEED_DEDUPE_WINDOW_MS } from "./snowball-seed-ledger";

describe("durable Calendar occurrence intent", () => {
  beforeEach(() => { vi.restoreAllMocks(); resetCoreTables(); });
  it("preserves the exact key, due time, template, target and data across TTL and dedupe-window expiry", () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const intent = { dueAt: new Date(now + 60_000).toISOString(), target: { workspaceSlug: "signals", threadSlug: "scheduler" },
      template: { digest: "first-version" }, data: { seedValue: "https://x.com/acme/status/1" } };
    const first = reserveCalendarIntent("hash-one", intent);
    clock.mockReturnValue(now + SNOWBALL_SEED_DEDUPE_WINDOW_MS * 2);
    pruneSnowballSeedLedger();
    const recovered = reserveCalendarIntent("hash-one", { ...intent, dueAt: new Date().toISOString(), template: { digest: "changed-version" } });
    expect(recovered.requestKey).toBe(first.requestKey);
    expect(recovered.intentJson).toBe(first.intentJson);
    expect(JSON.parse(recovered.intentJson)).toEqual({ ...intent, requestKey: first.requestKey });
  });
  it("starts a deliberate new occurrence only after a confirmed receipt and the dedupe window", () => {
    const now = Date.now(); const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const first = reserveCalendarIntent("hash-two", { dueAt: "first-time" });
    acceptCalendarIntent(first.requestKey, "evt-1", "pending_review");
    expect(reserveCalendarIntent("hash-two", { dueAt: "new-time" }).requestKey).toBe(first.requestKey);
    clock.mockReturnValue(now + SNOWBALL_SEED_DEDUPE_WINDOW_MS + 1000);
    const next = reserveCalendarIntent("hash-two", { dueAt: "new-time" });
    expect(next.requestKey).not.toBe(first.requestKey);
    expect(JSON.parse(next.intentJson).dueAt).toBe("new-time");
  });
  it("self-rejection recovery requires the original live claim and preserves the frozen row", () => {
    const now = Date.now(); const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const deployment = reserveCalendarDeployment("owner-deployment", "config-a");
    const definition = { instructions: "A" }, digest = `sha256:${"a".repeat(64)}`;
    const accepted = reserveCalendarIntent("accepted-url", { template: { definition } }, deployment);
    acceptCalendarIntent(accepted.requestKey, "accepted-a", "pending_review", digest);
    const frozen = reserveCalendarIntent("rejected-url", { template: { definition }, predecessorTemplateDigest: digest }, deployment);
    const options = { saltMinMinutes: 0, saltMaxMinutes: 0 };
    const claim = claimSeedWithSchedule({ urlHash: "rejected-url", url: "https://x.com/acme/status/1" }, options)!;
    expect(rejectCalendarIntent(frozen.requestKey, "other-deployment", claim.claimToken)).toBe(false);
    expect(rejectCalendarIntent(frozen.requestKey, deployment.deploymentKey, "other-claim")).toBe(false);
    clock.mockReturnValue(now + SNOWBALL_SEED_CLAIM_TTL_MS + 1000);
    expect(rejectCalendarIntent(frozen.requestKey, deployment.deploymentKey, claim.claimToken)).toBe(false);
    const replacement = claimSeedWithSchedule({ urlHash: "rejected-url", url: "https://x.com/acme/status/1" }, options)!;
    expect(rejectCalendarIntent(frozen.requestKey, deployment.deploymentKey, claim.claimToken)).toBe(false);
    expect(rejectCalendarIntent(frozen.requestKey, deployment.deploymentKey, replacement.claimToken)).toBe(true);
    releaseSeedClaim("rejected-url", replacement.claimToken);
    expect(retainedCalendarIntent("rejected-url")).toBeNull();
    const next = reserveCalendarIntent("rejected-url", { template: { definition } }, deployment);
    expect(next.requestKey).not.toBe(frozen.requestKey);
    // Re-read the frozen row: rejection keeps its exact bytes and records why.
    const stored = db.select().from(snowballCalendarSubmissions).where(eq(snowballCalendarSubmissions.requestKey, frozen.requestKey)).get();
    expect(stored).toMatchObject({ intentJson: frozen.intentJson, rejectionCode: "CALENDAR_PREDECESSOR_INVALID", acceptedAt: null });
    expect(stored?.intentJson).toContain(digest);
  });
  it("a different invalid predecessor never resolves an ambiguous original request", () => {
    const deployment = reserveCalendarDeployment("owner-deployment", "config-a");
    const definition = { instructions: "A" };
    const accepted = reserveCalendarIntent("accepted-url", { template: { definition } }, deployment);
    acceptCalendarIntent(accepted.requestKey, "accepted-a", "pending_review", `sha256:${"a".repeat(64)}`);
    const frozen = reserveCalendarIntent("unknown-url", { template: { definition }, predecessorTemplateDigest: `sha256:${"b".repeat(64)}` }, deployment);
    const claim = claimSeedWithSchedule({ urlHash: "unknown-url", url: "https://x.com/acme/status/2" }, { saltMinMinutes: 0, saltMaxMinutes: 0 })!;
    expect(rejectCalendarIntent(frozen.requestKey, deployment.deploymentKey, claim.claimToken)).toBe(false);
    expect(retainedCalendarIntent("unknown-url")).toMatchObject({ requestKey: frozen.requestKey, intentJson: frozen.intentJson, rejectedAt: null });
  });
});

describe("final Calendar rejection (#647)", () => {
  beforeEach(() => { vi.restoreAllMocks(); resetCoreTables(); });
  const options = { saltMinMinutes: 0, saltMaxMinutes: 0 };
  const proposal = { target: { workspaceSlug: "signals", threadSlug: "scheduler" }, template: { definition: { instructions: "A" } }, data: { seedValue: "https://x.com/acme/status/9", platform: "x" } };
  it("the proposal digest ignores the request key, the due time and key order", () => {
    const digest = calendarProposalDigest(proposal);
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    expect(calendarProposalDigest(JSON.stringify({ data: proposal.data, requestKey: "k", dueAt: "t", template: proposal.template, target: proposal.target }))).toBe(digest);
    expect(calendarProposalDigest({ ...proposal, data: { ...proposal.data, platform: "linkedin" } })).not.toBe(digest);
    expect(calendarProposalDigest({ ...proposal, predecessorTemplateDigest: `sha256:${"a".repeat(64)}` })).not.toBe(digest);
    expect(calendarProposalDigest("not json")).toBeNull();
  });
  it("records only a final code, only under the live claim, and only for an unresolved row", () => {
    const now = Date.now(); const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const intent = reserveCalendarIntent("final-url", { dueAt: "first-time", ...proposal });
    const claim = claimSeedWithSchedule({ urlHash: "final-url", url: proposal.data.seedValue }, options)!;
    expect(rejectFinalCalendarIntent(intent.requestKey, "CALENDAR_PRODUCER_UNAVAILABLE", claim.claimToken)).toBe(false);
    expect(rejectFinalCalendarIntent(intent.requestKey, "CALENDAR_PREDECESSOR_INVALID", claim.claimToken)).toBe(false);
    expect(rejectFinalCalendarIntent(intent.requestKey, "CALENDAR_SUBMISSION_INVALID", "other-claim")).toBe(false);
    clock.mockReturnValue(now + SNOWBALL_SEED_CLAIM_TTL_MS + 1000);
    expect(rejectFinalCalendarIntent(intent.requestKey, "CALENDAR_SUBMISSION_INVALID", claim.claimToken)).toBe(false);
    expect(retainedCalendarIntent("final-url")).toMatchObject({ requestKey: intent.requestKey, rejectedAt: null });
    const live = claimSeedWithSchedule({ urlHash: "final-url", url: proposal.data.seedValue }, options)!;
    expect(rejectFinalCalendarIntent(intent.requestKey, "CALENDAR_SUBMISSION_INVALID", live.claimToken)).toBe(true);
    // Already rejected: a second record is refused and the first stays.
    expect(rejectFinalCalendarIntent(intent.requestKey, "CALENDAR_SUBMISSION_INVALID", live.claimToken)).toBe(false);
    expect(retainedCalendarIntent("final-url")).toBeNull();
    expect(db.select().from(snowballCalendarSubmissions).where(eq(snowballCalendarSubmissions.requestKey, intent.requestKey)).get())
      .toMatchObject({ intentJson: intent.intentJson, rejectionCode: "CALENDAR_SUBMISSION_INVALID", acceptedAt: null });
  });
  it("an accepted row is never recorded as rejected", () => {
    const intent = reserveCalendarIntent("accepted-final", { dueAt: "t", ...proposal });
    const claim = claimSeedWithSchedule({ urlHash: "accepted-final", url: proposal.data.seedValue }, options)!;
    acceptCalendarIntent(intent.requestKey, "event", "pending_review");
    expect(rejectFinalCalendarIntent(intent.requestKey, "CALENDAR_SUBMISSION_INVALID", claim.claimToken)).toBe(false);
  });
  it("matches only the latest final rejection of the same post and the same proposal", () => {
    const now = Date.now(); const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const reject = (urlHash: string, body: Record<string, unknown>) => {
      const intent = reserveCalendarIntent(urlHash, { dueAt: "t", ...body });
      const claim = claimSeedWithSchedule({ urlHash, url: `https://x.com/acme/status/${urlHash}` }, options)!;
      expect(rejectFinalCalendarIntent(intent.requestKey, "CALENDAR_SUBMISSION_INVALID", claim.claimToken)).toBe(true);
      releaseSeedClaim(urlHash, claim.claimToken);
      return intent;
    };
    const digest = calendarProposalDigest(proposal)!;
    const first = reject("post-a", proposal);
    expect(rejectedCalendarProposal("post-a", digest)).toMatchObject({ requestKey: first.requestKey });
    expect(rejectedCalendarProposal("post-b", digest)).toBeNull();
    clock.mockReturnValue(now + 5_000);
    const changed = { ...proposal, template: { definition: { instructions: "B" } } };
    reject("post-a", changed);
    // The latest rejection is now another proposal, so the earlier one no longer matches.
    expect(rejectedCalendarProposal("post-a", digest)).toBeNull();
    expect(rejectedCalendarProposal("post-a", calendarProposalDigest(changed)!)).not.toBeNull();
  });
  it("orders two same-second rejections of one post by insertion, not by request key text", () => {
    // Seconds are the clock's resolution, so both rows share createdAt and
    // rejectedAt; the later row's key sorts first as text, as a random key may.
    const second = Math.floor(Date.now() / 1000);
    const changed = { ...proposal, template: { definition: { instructions: "B" } } };
    const row = (requestKey: string, body: Record<string, unknown>) => ({ requestKey, urlHash: "same-second",
      intentJson: JSON.stringify({ dueAt: "t", ...body, requestKey }), rejectedAt: second,
      rejectionCode: "CALENDAR_SUBMISSION_INVALID", createdAt: second, updatedAt: second });
    db.insert(snowballCalendarSubmissions).values(row("signals-scout-zzz", proposal)).run();
    db.insert(snowballCalendarSubmissions).values(row("signals-scout-aaa", changed)).run();
    expect(rejectedCalendarProposal("same-second", calendarProposalDigest(changed)!)).toMatchObject({ requestKey: "signals-scout-aaa" });
    expect(rejectedCalendarProposal("same-second", calendarProposalDigest(proposal)!)).toBeNull();
  });
});
