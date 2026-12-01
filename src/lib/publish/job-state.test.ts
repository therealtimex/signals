import { describe, expect, it } from "vitest";
import {
  deriveItemStatusFromJob,
  recomputeJobStatus,
  type ItemStatusFromJob,
} from "@/lib/publish/job-state";
import type { PublishJobStatus, PublishJobTarget, PublishTargetStatus } from "@/lib/publish/types";

function targets(
  entries: Array<Partial<PublishJobTarget> & { platform: PublishJobTarget["platform"] }>
): PublishJobTarget[] {
  return entries.map((entry) => ({
    status: "pending",
    ...entry,
  }));
}

describe("publish job state machine", () => {
  it("starts queued when all targets are pending", () => {
    expect(
      recomputeJobStatus(
        targets([
          { platform: "x", status: "pending" },
          { platform: "linkedin", status: "pending" },
        ])
      )
    ).toBe("queued");
  });

  it("moves to publishing when any target is in flight", () => {
    expect(
      recomputeJobStatus(
        targets([
          { platform: "x", status: "published" },
          { platform: "linkedin", status: "publishing" },
        ])
      )
    ).toBe("publishing");
  });

  it("completes when all targets published", () => {
    const t = targets([
      { platform: "x", status: "published" },
      { platform: "linkedin", status: "published" },
    ]);
    expect(recomputeJobStatus(t)).toBe("completed");
    expect(deriveItemStatusFromJob("completed", t)).toBe("published");
  });

  it("partial when mixed published and failed", () => {
    const t = targets([
      { platform: "x", status: "published" },
      { platform: "linkedin", status: "failed" },
    ]);
    expect(recomputeJobStatus(t)).toBe("partial");
    expect(deriveItemStatusFromJob("partial", t)).toBe("published");
  });

  it("fails when every target failed", () => {
    const t = targets([
      { platform: "x", status: "failed" },
      { platform: "linkedin", status: "failed" },
    ]);
    expect(recomputeJobStatus(t)).toBe("failed");
    expect(deriveItemStatusFromJob("failed", t)).toBe("failed");
  });

  it("does not drive item status for superseded jobs", () => {
    expect(deriveItemStatusFromJob("superseded", [])).toBeNull();
  });
});

// Every multiset of 1 to 3 target statuses, pinned to what recomputeJobStatus and
// deriveItemStatusFromJob return today. The order of targets never matters: each row is checked in
// every order its statuses can appear in, which covers all 5 + 25 + 125 sequences.
// Columns: targets (joined with "+", in TARGET_STATUSES order), job status, content item status.
const TARGET_STATUSES: PublishTargetStatus[] = ["pending", "publishing", "published", "failed", "skipped"];
const PINNED: Array<[string, PublishJobStatus, ItemStatusFromJob]> = [
    ["pending", "queued", "queued"],
    ["publishing", "publishing", "publishing"],
    ["published", "completed", "published"],
    ["failed", "failed", "failed"],
    ["skipped", "failed", "failed"],
    ["pending+pending", "queued", "queued"],
    ["pending+publishing", "publishing", "publishing"],
    ["pending+published", "publishing", "publishing"],
    ["pending+failed", "publishing", "publishing"],
    ["pending+skipped", "publishing", "publishing"],
    ["publishing+publishing", "publishing", "publishing"],
    ["publishing+published", "publishing", "publishing"],
    ["publishing+failed", "publishing", "publishing"],
    ["publishing+skipped", "publishing", "publishing"],
    ["published+published", "completed", "published"],
    ["published+failed", "partial", "published"],
    ["published+skipped", "completed", "published"],
    ["failed+failed", "failed", "failed"],
    ["failed+skipped", "failed", "failed"],
    ["skipped+skipped", "failed", "failed"],
    ["pending+pending+pending", "queued", "queued"],
    ["pending+pending+publishing", "publishing", "publishing"],
    ["pending+pending+published", "publishing", "publishing"],
    ["pending+pending+failed", "publishing", "publishing"],
    ["pending+pending+skipped", "publishing", "publishing"],
    ["pending+publishing+publishing", "publishing", "publishing"],
    ["pending+publishing+published", "publishing", "publishing"],
    ["pending+publishing+failed", "publishing", "publishing"],
    ["pending+publishing+skipped", "publishing", "publishing"],
    ["pending+published+published", "publishing", "publishing"],
    ["pending+published+failed", "publishing", "publishing"],
    ["pending+published+skipped", "publishing", "publishing"],
    ["pending+failed+failed", "publishing", "publishing"],
    ["pending+failed+skipped", "publishing", "publishing"],
    ["pending+skipped+skipped", "publishing", "publishing"],
    ["publishing+publishing+publishing", "publishing", "publishing"],
    ["publishing+publishing+published", "publishing", "publishing"],
    ["publishing+publishing+failed", "publishing", "publishing"],
    ["publishing+publishing+skipped", "publishing", "publishing"],
    ["publishing+published+published", "publishing", "publishing"],
    ["publishing+published+failed", "publishing", "publishing"],
    ["publishing+published+skipped", "publishing", "publishing"],
    ["publishing+failed+failed", "publishing", "publishing"],
    ["publishing+failed+skipped", "publishing", "publishing"],
    ["publishing+skipped+skipped", "publishing", "publishing"],
    ["published+published+published", "completed", "published"],
    ["published+published+failed", "partial", "published"],
    ["published+published+skipped", "completed", "published"],
    ["published+failed+failed", "partial", "published"],
    ["published+failed+skipped", "partial", "published"],
    ["published+skipped+skipped", "completed", "published"],
    ["failed+failed+failed", "failed", "failed"],
    ["failed+failed+skipped", "failed", "failed"],
    ["failed+skipped+skipped", "failed", "failed"],
    ["skipped+skipped+skipped", "failed", "failed"],
];

function sequences(length: number): PublishTargetStatus[][] {
  if (length === 0) return [[]];
  return sequences(length - 1).flatMap((head) => TARGET_STATUSES.map((status) => [...head, status]));
}

function multisetKey(statuses: PublishTargetStatus[]): string {
  return [...statuses].sort((a, b) => TARGET_STATUSES.indexOf(a) - TARGET_STATUSES.indexOf(b)).join("+");
}

describe("publish job state over every combination of 1 to 3 targets", () => {
  const pinned = new Map(PINNED.map(([key, job, item]) => [key, { job, item }]));
  const platforms: PublishJobTarget["platform"][] = ["x", "linkedin", "facebook"];

  it("pins every multiset exactly once (5 + 15 + 35 rows)", () => {
    expect(PINNED).toHaveLength(55);
    expect(pinned.size).toBe(55);
    const all = [1, 2, 3].flatMap((length) => sequences(length).map(multisetKey));
    expect(new Set(all)).toEqual(new Set(pinned.keys()));
  });

  it.each([1, 2, 3])("gives the pinned job and item status for every order of %i target(s)", (length) => {
    const seen = sequences(length);
    expect(seen).toHaveLength(5 ** length);
    for (const statuses of seen) {
      const list = targets(statuses.map((status, index) => ({ platform: platforms[index], status })));
      const expected = pinned.get(multisetKey(statuses));
      const job = recomputeJobStatus(list);
      expect({ statuses, job, item: deriveItemStatusFromJob(job, list) }).toEqual({
        statuses,
        job: expected?.job,
        item: expected?.item,
      });
    }
  });

  it("gives failed for no targets", () => {
    expect(recomputeJobStatus([])).toBe("failed");
    expect(deriveItemStatusFromJob("failed", [])).toBe("failed");
  });

  // Pinned as today's behaviour, not as intended. No code writes a skipped target today:
  // update_publish_status takes only publishing or failed, and complete_publish published or
  // failed. What an all-skipped job should mean is still to be decided.
  it("today: all targets skipped gives a failed job and a failed item", () => {
    for (const length of [1, 2, 3]) {
      const list = targets(platforms.slice(0, length).map((platform) => ({ platform, status: "skipped" as const })));
      expect(recomputeJobStatus(list)).toBe("failed");
      expect(deriveItemStatusFromJob(recomputeJobStatus(list), list)).toBe("failed");
    }
  });

  it("superseded leaves the item alone whatever the targets are", () => {
    for (const statuses of sequences(2)) {
      const list = targets(statuses.map((status, index) => ({ platform: platforms[index], status })));
      expect(deriveItemStatusFromJob("superseded", list)).toBeNull();
    }
  });
});
