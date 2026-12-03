import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetCoreTables } from "@/test/db";
import { reserveCalendarIntent, acceptCalendarIntent } from "./snowball-calendar-submissions";
import { pruneSnowballSeedLedger, SNOWBALL_SEED_DEDUPE_WINDOW_MS } from "./snowball-seed-ledger";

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
});
