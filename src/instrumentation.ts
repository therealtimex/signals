export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;

  // Serving-process lifetime lock, before any application import can open data.db.
  const { acquireServerDataDirLock } = await import("@/lib/instance/server-lock");
  try {
    acquireServerDataDirLock();
  } catch (error) {
    if (error instanceof Error && (error as { code?: string }).code === "SIGNALS_DATA_DIR_LOCKED") {
      const { writeSync } = await import("node:fs");
      writeSync(2, `${error.message}\n`);
      process.exit(1);
    }
    throw error;
  }

  try {
    // Migration failure is fatal and must happen before the first health answer.
    await import("@/lib/db/client");
    const { installBootMaintenance, getBootMaintenanceState, updateBootMaintenanceState } = await import("@/lib/instance/boot-maintenance-state");
    installBootMaintenance(() => {
      void import("@/lib/instance/boot-maintenance")
        .then(({ runBootMaintenance }) => runBootMaintenance())
        .catch(error => {
          const kind = error instanceof Error ? error.name : "UnknownError";
          console.warn(`[boot-maintenance] runner failed (${kind})`);
          const state = getBootMaintenanceState();
          updateBootMaintenanceState({ state: "failed", currentStep: null, failedStep: state.currentStep ?? "runner" });
        });
    });
  } catch (error) {
    // Next can swallow async preparation failures while retaining the lifetime lock.
    const { writeSync } = await import("node:fs");
    try {
      writeSync(2, `${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    } finally {
      process.exit(1);
    }
  }
}
