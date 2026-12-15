export type BootMaintenanceState = {
  state: "pending" | "running" | "done" | "failed";
  currentStep: string | null;
  failedStep: string | null;
};

type BootSlot = {
  status: BootMaintenanceState;
  start: (() => void) | null;
  scheduled: boolean;
  fallback: ReturnType<typeof setTimeout> | null;
  scheduledTimer: ReturnType<typeof setTimeout> | null;
};

const globalBoot = globalThis as typeof globalThis & { __signalsBootMaintenance?: BootSlot };
// The host gives an update 30 seconds for its first health 200. A fallback must
// never start a long synchronous step inside that window when the probe is late.
const BOOT_MAINTENANCE_FALLBACK_MS = 45_000;
const slot = globalBoot.__signalsBootMaintenance ??= {
  status: { state: "pending", currentStep: null, failedStep: null },
  start: null,
  scheduled: false,
  fallback: null,
  scheduledTimer: null,
};

export function getBootMaintenanceState(): BootMaintenanceState {
  return { ...slot.status };
}

export function updateBootMaintenanceState(status: BootMaintenanceState): void {
  slot.status = status;
}

export function installBootMaintenance(start: () => void): void {
  if (slot.start || slot.status.state !== "pending") return;
  slot.start = start;
  slot.fallback = setTimeout(scheduleBootMaintenance, BOOT_MAINTENANCE_FALLBACK_MS);
}

export function scheduleBootMaintenance(): void {
  if (slot.scheduled || !slot.start) return;
  slot.scheduled = true;
  slot.status = { state: "running", currentStep: null, failedStep: null };
  if (slot.fallback) clearTimeout(slot.fallback);
  slot.fallback = null;
  // Let the first health response leave the server before synchronous work begins.
  slot.scheduledTimer = setTimeout(() => {
    slot.scheduledTimer = null;
    slot.start?.();
  }, 100);
}

export function resetBootMaintenanceForTests(): void {
  if (process.env.VITEST !== "true") throw new Error("test-only boot reset");
  if (slot.fallback) clearTimeout(slot.fallback);
  if (slot.scheduledTimer) clearTimeout(slot.scheduledTimer);
  slot.status = { state: "pending", currentStep: null, failedStep: null };
  slot.start = null;
  slot.scheduled = false;
  slot.fallback = null;
  slot.scheduledTimer = null;
}
