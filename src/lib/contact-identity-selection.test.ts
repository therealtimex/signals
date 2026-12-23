import { describe, expect, it } from "vitest";
import {
  fallbackGoalTacticIdentities,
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

  it("uses input order when preference ties, even when timestamps run backwards", () => {
    // Both readers return insertion order, so the first imported identity is the first row of the
    // input. A later row carrying an older createdAt must not jump ahead: base dispatch used the
    // first row, and the fallback exists to preserve exactly that behavior.
    const rows = [
      identity("first-imported", { createdAt: 200 }),
      identity("older-timestamp", { createdAt: 100 }),
    ];

    expect(selectGoalTacticIdentity(rows)?.id).toBe("first-imported");
    expect(fallbackGoalTacticIdentities(rows).map(({ id }) => id)).toEqual(["first-imported"]);
  });

  it("uses importOrder when the list is in display order", () => {
    const rows = [identity("popular", { importOrder: 1 }), identity("first-imported", { importOrder: 0 })];

    expect(selectGoalTacticIdentity(rows)?.id).toBe("first-imported");
  });

  it("uses input order when an identity has no importOrder", () => {
    const [a, b, c] = [identity("a", { importOrder: 2 }), identity("b"), identity("c", { importOrder: 1 })];

    expect(selectGoalTacticIdentity([a, b])?.id).toBe("a");
    expect(selectGoalTacticIdentity([b, a])?.id).toBe("b");
    // Pair by pair, a comes before b, b before c, and c before a.
    expect(selectGoalTacticIdentity([a, b, c])?.id).toBe("a");
    expect(selectGoalTacticIdentity([c, a, b])?.id).toBe("c");
  });

  it("uses input order when tied rows are both primary", () => {
    const chosen = selectGoalTacticIdentity([
      identity("first-imported", { isPrimary: true, createdAt: 200 }),
      identity("older-timestamp", { isPrimary: true, createdAt: 100 }),
    ]);

    expect(chosen?.id).toBe("first-imported");
  });

  it("ranks only the identities that can serve the goal", () => {
    const rows = [
      identity("x-first-primary", { platform: "x", isPrimary: true, lastSyncedAt: 300 }),
      identity("linkedin-older", { platform: "linkedin", lastSyncedAt: 100 }),
      identity("linkedin-recent", { platform: "linkedin", lastSyncedAt: 200 }),
    ];

    expect(selectGoalTacticIdentity(rows, { goal: "connect" })?.id).toBe("linkedin-recent");
    expect(selectGoalTacticIdentity(rows, { goal: "follow_back" })?.id).toBe("x-first-primary");
  });

  it("keeps the preferred identity when none can serve the goal", () => {
    const rows = [
      identity("x-first", { platform: "x" }),
      identity("facebook-primary", { platform: "facebook", isPrimary: true }),
    ];

    expect(selectGoalTacticIdentity(rows, { goal: "connect" })?.id).toBe("facebook-primary");
  });

  it.each([null, "follow_back", "connect"])("puts a mailbox behind any social identity (goal %s)", (goal) => {
    const gmail = identity("gmail", { platform: "gmail", isPrimary: true, lastSyncedAt: 900 });
    const linkedin = identity("linkedin", { platform: "linkedin", lastSyncedAt: 100 });

    expect(selectGoalTacticIdentity([gmail, linkedin], { goal })?.id).toBe("linkedin");
    expect(selectGoalTacticIdentity([linkedin, gmail], { goal })?.id).toBe("linkedin");
    expect(selectGoalTacticIdentity([gmail], { goal })?.id).toBe("gmail");
  });

  it("falls back to a mailbox only after the contact's social identities", () => {
    const rows = [
      identity("gmail-first", { platform: "gmail" }),
      identity("x", { platform: "x" }),
      identity("linkedin", { platform: "linkedin" }),
    ];
    const ids = (goal: string) => fallbackGoalTacticIdentities(rows, goal).map(({ id }) => id);

    expect(ids("follow_back")).toEqual(["x", "linkedin", "gmail-first"]);
    expect(ids("connect")).toEqual(["linkedin"]);
    expect(fallbackGoalTacticIdentities([])).toEqual([]);
  });
});
