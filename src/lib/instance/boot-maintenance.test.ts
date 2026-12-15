import { expect, it, vi } from "vitest";
import { runBootMaintenanceSteps } from "./boot-maintenance";
import { getBootMaintenanceState, updateBootMaintenanceState } from "./boot-maintenance-state";

it("records a failed step, keeps the process alive, and runs later steps", async () => {
  updateBootMaintenanceState({ state: "pending", currentStep: null, failedStep: null });
  const completed = vi.fn();
  const exit = vi.spyOn(process, "exit").mockImplementation(() => { throw new Error("unexpected process exit"); });
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    await runBootMaintenanceSteps([
      { name: "synthetic failing step", run: () => { throw new Error("private-token"); } },
      { name: "later step", run: completed },
    ]);
    expect(completed).toHaveBeenCalledOnce();
    expect(exit).not.toHaveBeenCalled();
    expect(getBootMaintenanceState()).toEqual({
      state: "failed", currentStep: null, failedStep: "synthetic failing step",
    });
    expect(warning).toHaveBeenCalledWith("[boot-maintenance] synthetic failing step failed (Error)");
    expect(warning.mock.calls.flat().join(" ")).not.toContain("private-token");
    expect(log.mock.calls.flat().join(" ")).toContain("[boot-maintenance] total:");
  } finally {
    exit.mockRestore();
    warning.mockRestore();
    log.mockRestore();
  }
});

it.each(["done", "failed"] as const)("waits for the first reconciliation pass before reporting %s", async terminal => {
  const reconciler = await import("@/lib/rtx/workflow-terminal-reconciler-runner");
  const scheduler = await import("@/lib/scheduler/runner");
  const { runBootMaintenance } = await import("./boot-maintenance");
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const startup = reconciler.initWorkflowTerminalCleanupReconciler({ reconcile: () => promise });
  // Observe a rejected startup promise even if the boot runner discards it.
  void startup.catch(() => {});
  const init = vi.spyOn(reconciler, "initWorkflowTerminalCleanupReconciler");
  const schedule = vi.spyOn(scheduler, "initScheduler").mockImplementation(() => {});
  updateBootMaintenanceState({ state: "pending", currentStep: null, failedStep: null });
  const boot = runBootMaintenance();
  try {
    await vi.waitFor(() => expect(init).toHaveBeenCalledOnce(), { timeout: 10_000 });
    expect(getBootMaintenanceState()).toMatchObject({ state: "running", currentStep: "workflow terminal reconciler" });
    expect(schedule).not.toHaveBeenCalled();
    if (terminal === "failed") reject(new Error("startup reconciliation failed"));
    else resolve();
    await boot;
    expect(schedule).toHaveBeenCalledOnce();
    expect(getBootMaintenanceState()).toEqual({ state: terminal, currentStep: null,
      failedStep: terminal === "failed" ? "workflow terminal reconciler" : null });
  } finally {
    resolve();
    await boot;
    reconciler.stopWorkflowTerminalCleanupReconciler();
    schedule.mockRestore();
    init.mockRestore();
  }
});
