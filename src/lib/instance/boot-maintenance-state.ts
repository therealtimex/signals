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
};

const globalBoot = globalThis as typeof globalThis & { __signalsBootMaintenance?: BootSlot };
const slot = globalBoot.__signalsBootMaintenance ??= {
  status: { state: "pending", currentStep: null, failedStep: null },
  start: null,
  scheduled: false,
  fallback: null,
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
  slot.fallback = setTimeout(scheduleBootMaintenance, 5_000);
}

export function scheduleBootMaintenance(): void {
  if (slot.scheduled || !slot.start) return;
  slot.scheduled = true;
  slot.status = { state: "running", currentStep: null, failedStep: null };
  if (slot.fallback) clearTimeout(slot.fallback);
  slot.fallback = null;
  // Let the first health response leave the server before synchronous work begins.
  setTimeout(slot.start, 100);
}
