import { describe, expect, it } from "vitest";
import {
  firstImportedGoalTacticIdentity,
  selectGoalTacticIdentity,
} from "@/lib/contact-identity-selection";

function identity(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    platform: "x",
    platformHandle: id,
    isPrimary: false,
    followersCount: 100,
    lastSyncedAt: null,
    statsUpdatedAt: null,
    metricSnapshotAt: null,
    createdAt: 100,
    ...overrides,
  };
}

describe("selectGoalTacticIdentity", () => {
  it("prefers a primary identity over a more recently active one", () => {
    const chosen = selectGoalTacticIdentity([
      identity("recent", { lastSyncedAt: 300, createdAt: 100 }),
      identity("primary", { isPrimary: true, lastSyncedAt: 100, createdAt: 200 }),
    ]);

    expect(chosen?.id).toBe("primary");
  });

  it("prefers recent sync, stats, or metric evidence over follower count", () => {
    const chosen = selectGoalTacticIdentity([
      identity("old-high-followers", { followersCount: 5_000, lastSyncedAt: 100, createdAt: 100 }),
      identity("recent-low-followers", { followersCount: 10, metricSnapshotAt: 300, createdAt: 200 }),
    ]);

    expect(chosen?.id).toBe("recent-low-followers");
  });

  it("uses the first imported identity when preference has no timestamp ordering", () => {
    const chosen = selectGoalTacticIdentity([
      identity("later", { createdAt: 200 }),
      identity("earlier", { createdAt: 100 }),
    ]);

    expect(chosen?.id).toBe("earlier");
    expect(firstImportedGoalTacticIdentity([
      identity("later", { createdAt: 200 }),
      identity("earlier", { createdAt: 100 }),
    ])?.id).toBe("earlier");
  });

  it("preserves the eligible first-imported path when the preferred identity is ineligible", () => {
    const rows = [
      identity("linkedin-first", { platform: "linkedin", createdAt: 100 }),
      identity("x-primary", { platform: "x", isPrimary: true, lastSyncedAt: 300, createdAt: 200 }),
    ];

    const chosen = selectGoalTacticIdentity(rows, {
      isEligible: (row) => row.platform === "linkedin",
    });

    expect(chosen?.id).toBe("linkedin-first");
    expect(selectGoalTacticIdentity(rows)?.id).toBe("x-primary");
  });
});
