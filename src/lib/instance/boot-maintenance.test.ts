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
