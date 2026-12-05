import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { resetCoreTables } from "@/test/db";
import { db } from "@/lib/db/client";
import { snowballCalendarSubmissions } from "@/lib/db/schema";
import { reserveCalendarIntent, acceptCalendarIntent, reserveCalendarDeployment, rejectCalendarIntent, retainedCalendarIntent } from "./snowball-calendar-submissions";
import { claimSeedWithSchedule, pruneSnowballSeedLedger, releaseSeedClaim, SNOWBALL_SEED_CLAIM_TTL_MS, SNOWBALL_SEED_DEDUPE_WINDOW_MS } from "./snowball-seed-ledger";

describe("durable Calendar occurrence intent", () => {
  beforeEach(() => { vi.restoreAllMocks(); resetCoreTables(); });
  it("preserves the exact key, due time, template, target and data across TTL, pruning and configuration changes", () => {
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
