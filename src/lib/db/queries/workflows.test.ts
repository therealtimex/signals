import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetCoreTables } from "@/test/db";
import { db } from "@/lib/db/client";
import {
  createWorkflowRun,
  getWorkflowRun,
  hasOtherNonTerminalWorkflowRunOnThread,
  listRunningTerminalAgentWorkflowRuns,
  listWorkflowRuns,
  updateWorkflowRun,
} from "@/lib/db/queries/workflows";

describe("listWorkflowRuns", () => {
  it("excludes child runs when topLevelOnly is true", () => {
    const parent = createWorkflowRun({
      workflowType: "enrich",
      status: "running",
      config: JSON.stringify({ templateName: "Contact profile pipeline" }),
      trigger: "template",
    });
    createWorkflowRun({
      workflowType: "persona",
      status: "completed",
      config: JSON.stringify({ contactId: "contact-1" }),
      trigger: "user",
      parentWorkflowId: parent.id,
      completedAt: Math.floor(Date.now() / 1000),
    });

    const allRuns = listWorkflowRuns({ pageSize: 50 });
    const topLevelRuns = listWorkflowRuns({ pageSize: 50, topLevelOnly: true });

    expect(allRuns.data.some((run) => run.id === parent.id)).toBe(true);
    expect(allRuns.data.some((run) => run.parentWorkflowId === parent.id)).toBe(
      true,
    );
    expect(topLevelRuns.data.some((run) => run.id === parent.id)).toBe(true);
    expect(
      topLevelRuns.data.some((run) => run.parentWorkflowId === parent.id),
    ).toBe(false);
  });
});

describe("listRunningTerminalAgentWorkflowRuns", () => {
  it("returns only running non-persona runs with a linked terminal session", () => {
    createWorkflowRun({
      workflowType: "search",
      status: "running",
      config: JSON.stringify({ rtxRuntimeSessionId: "cli-agent:workflow-1" }),
      trigger: "template",
    });
    createWorkflowRun({
      workflowType: "persona",
      status: "running",
      config: JSON.stringify({ rtxRuntimeSessionId: "cli-agent:persona-1" }),
      trigger: "user",
    });
    createWorkflowRun({
      workflowType: "search",
      status: "running",
      config: JSON.stringify({ rtxWorkspaceSlug: "signals" }),
      trigger: "template",
    });

    const runs = listRunningTerminalAgentWorkflowRuns();
    expect(runs).toHaveLength(1);
    expect(runs[0]?.config).toContain("cli-agent:workflow-1");
  });
});

describe("updateWorkflowRun status changes", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const finishedAt = 1_800_000_000;
  function run(status: "pending" | "running" | "paused" | "completed" | "failed" | "cancelled") {
    return createWorkflowRun({
      workflowType: "agent",
      status,
      trigger: "template",
      config: JSON.stringify({ marker: "before" }),
      result: JSON.stringify({ summary: "kept" }),
      startedAt: finishedAt - 60,
      completedAt: status === "pending" || status === "running" || status === "paused" ? null : finishedAt,
    });
  }

  it("refuses to restart a completed run and leaves every field as it was", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const completed = run("completed");
    const before = getWorkflowRun(completed.id)!;

    const returned = updateWorkflowRun(completed.id, {
      status: "running",
      startedAt: finishedAt + 600,
      completedAt: null,
      config: JSON.stringify({ marker: "after" }),
    });

    const after = getWorkflowRun(completed.id)!;
    expect(after.status).toBe("completed");
    expect(after.completedAt).toBe(finishedAt);
    expect(after.startedAt).toBe(before.startedAt);
    expect(after.config).toBe(before.config);
    expect(after.updatedAt).toBe(before.updatedAt);
    expect(returned?.status).toBe("completed");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`from completed to running`));
  });

  it.each([
    ["failed", "running"],
    ["cancelled", "running"],
    ["completed", "pending"],
    ["completed", "failed"],
    ["cancelled", "completed"],
    ["failed", "cancelled"],
    ["pending", "paused"],
    ["completed", "paused"],
    ["failed", "paused"],
    ["cancelled", "paused"],
  ] as const)("refuses %s → %s", (from, to) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const existing = run(from);
    expect(updateWorkflowRun(existing.id, { status: to })?.status).toBe(from);
    expect(getWorkflowRun(existing.id)!.status).toBe(from);
  });

  it.each([
    ["pending", "running"],
    ["pending", "failed"],
    ["running", "completed"],
    ["running", "failed"],
    ["running", "running"],
    ["failed", "completed"],
    ["failed", "failed"],
    ["completed", "completed"],
    ["running", "paused"],
    ["paused", "paused"],
    ["paused", "running"],
    ["paused", "completed"],
    ["paused", "failed"],
    ["paused", "cancelled"],
  ] as const)("applies %s → %s with the rest of the update", (from, to) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const existing = run(from);
    const updated = updateWorkflowRun(existing.id, { status: to, result: JSON.stringify({ summary: "new" }) });
    expect(updated?.status).toBe(to);
    expect(updated?.result).toBe(JSON.stringify({ summary: "new" }));
    expect(warn).not.toHaveBeenCalled();
  });

  it("names the refused write's errors in the warning, so a late failure is not lost", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const completed = run("completed");
    updateWorkflowRun(completed.id, {
      status: "failed",
      errors: JSON.stringify(["Pipeline execution failed: drain job exploded"]),
    });
    expect(getWorkflowRun(completed.id)!.status).toBe("completed");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Refused errors:"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("drain job exploded"));
  });

  it("applies a write without a status to a finished run", () => {
    const completed = run("completed");
    const updated = updateWorkflowRun(completed.id, { config: JSON.stringify({ marker: "after" }) });
    expect(updated?.status).toBe("completed");
    expect(updated?.config).toBe(JSON.stringify({ marker: "after" }));
  });

  it("refuses inside a transaction too, on the transaction's own view of the run", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const failed = run("failed");
    const inside = db.transaction((tx) => updateWorkflowRun(failed.id, { status: "running" }, tx));
    expect(inside?.status).toBe("failed");
    expect(getWorkflowRun(failed.id)!.status).toBe("failed");
  });

  it("returns undefined for a run that does not exist", () => {
    expect(updateWorkflowRun("no-such-run", { status: "running" })).toBeUndefined();
  });
});


describe("hasOtherNonTerminalWorkflowRunOnThread", () => {
  const thread = { workspaceSlug: "signals", threadSlug: "snowball" };
  beforeEach(() => resetCoreTables());
  function lifecycle(routing: { workspaceSlug?: string; threadSlug?: string }) {
    return { version: 1,
      dispatch: { generation: 1, attempt: 1, state: "accepted", startedAt: 1,
        routing: { runId: "synthetic", workspaceSlug: "", threadSlug: "", briefPath: "synthetic", message: "synthetic", ...routing } },
      cleanup: { requested: false, state: "not_requested", reason: "synthetic", attempt: 0 },
    };
  }

  it("excludes this run, terminal runs, invalid config and other workspaces", () => {
    const current = createWorkflowRun({ workflowType: "search", status: "running",
      config: JSON.stringify({ rtxWorkspaceSlug: "signals", rtxThreadSlug: "snowball" }) });
    for (const status of ["completed", "failed", "cancelled"] as const) {
      createWorkflowRun({ workflowType: "search", status, config: current.config });
    }
    createWorkflowRun({ workflowType: "search", status: "running", config: "not JSON" });
    createWorkflowRun({ workflowType: "search", status: "running",
      config: JSON.stringify({ rtxWorkspaceSlug: "other", rtxThreadSlug: "snowball" }) });
    expect(hasOtherNonTerminalWorkflowRunOnThread(current.id, thread)).toBe(false);
  });

  it("matches lifecycle dispatch routing before legacy routing", () => {
    createWorkflowRun({ workflowType: "search", status: "running", config: JSON.stringify({
      rtxWorkspaceSlug: "old-workspace", rtxThreadSlug: "old-thread",
      rtxTerminalLifecycle: lifecycle({ workspaceSlug: " signals ", threadSlug: " snowball " }),
    }) });
    expect(hasOtherNonTerminalWorkflowRunOnThread("another-run", thread)).toBe(true);
    expect(hasOtherNonTerminalWorkflowRunOnThread("another-run", {
      workspaceSlug: "old-workspace", threadSlug: "old-thread",
    })).toBe(false);
  });

  it.each([false, true])("keeps JS-trimmed routing in the SQL candidate set (lifecycle: %s)", (useLifecycle) => {
    const routing = { workspaceSlug: "\t signals\n", threadSlug: "\u00a0snowball\u2003" };
    createWorkflowRun({ workflowType: "search", status: "running", config: JSON.stringify(
      useLifecycle ? { rtxTerminalLifecycle: lifecycle(routing) }
        : { rtxWorkspaceSlug: routing.workspaceSlug, rtxThreadSlug: routing.threadSlug },
    ) });
    expect(hasOtherNonTerminalWorkflowRunOnThread("another-run", thread)).toBe(true);
  });

  it("falls back to legacy routing when a lifecycle record is malformed", () => {
    createWorkflowRun({ workflowType: "search", status: "running", config: JSON.stringify({
      rtxWorkspaceSlug: "signals", rtxThreadSlug: "snowball",
      rtxTerminalLifecycle: { dispatch: { routing: { workspaceSlug: "old", threadSlug: "old" } } },
    }) });
    expect(hasOtherNonTerminalWorkflowRunOnThread("another-run", thread)).toBe(true);
    expect(hasOtherNonTerminalWorkflowRunOnThread("another-run", { workspaceSlug: "old", threadSlug: "old" })).toBe(false);
  });

  it.each(["pending", "running", "paused"] as const)("matches %s runs with per-field legacy fallback", (status) => {
    createWorkflowRun({ workflowType: "search", status, config: JSON.stringify({
      rtxWorkspaceSlug: "signals", rtxThreadSlug: "old-thread",
      rtxTerminalLifecycle: lifecycle({ threadSlug: "snowball" }),
    }) });
    expect(hasOtherNonTerminalWorkflowRunOnThread("another-run", thread)).toBe(true);
  });
});

