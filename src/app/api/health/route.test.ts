import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/health/route";
import { getRtxBootstrapState, resetRtxBootstrapState } from "@/lib/rtx/bootstrap";
import { updateBootMaintenanceState } from "@/lib/instance/boot-maintenance-state";

describe("GET /api/health instance block (ADR-541-5)", () => {
  beforeEach(() => {
    // Standalone: the probe must not reach a RealTimeX host from a unit test.
    vi.stubEnv("RTX_APP_ID", "");
    resetRtxBootstrapState();
    updateBootMaintenanceState({ state: "pending", currentStep: null, failedStep: null });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    resetRtxBootstrapState();
    updateBootMaintenanceState({ state: "pending", currentStep: null, failedStep: null });
  });

  it("answers before embedded RTX registration and reports it on a later probe", async () => {
    vi.stubEnv("RTX_APP_ID", "synthetic-app");
    vi.stubEnv("RTX_API_BASE_URL", "http://127.0.0.1:34998");
    let releaseRegister: (() => void) | undefined;
    const fetchMock = vi.fn((url: string) => {
      if (url.endsWith("/sdk/register")) {
        return new Promise<Response>(resolve => {
          releaseRegister = () => resolve(new Response(JSON.stringify({ success: true }), { status: 200 }));
        });
      }
      return Promise.resolve(new Response(JSON.stringify({ success: true }), { status: 200 }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const pending = await (await GET()).json();
    expect(pending.bootMaintenance.state).toBe("pending");
    expect(pending.rtx).toMatchObject({ mode: "embedded", registered: false, pingOk: false });
    expect(fetchMock).not.toHaveBeenCalled();

    updateBootMaintenanceState({ state: "done", currentStep: null, failedStep: null });
    const first = await (await GET()).json();
    expect(first.rtx).toMatchObject({ mode: "embedded", registered: false, pingOk: false });
    expect(releaseRegister).toBeTypeOf("function");
    releaseRegister?.();
    await vi.waitFor(() => expect(getRtxBootstrapState().bootstrappedAt).not.toBeNull());
    const later = await (await GET()).json();
    expect(later.rtx).toMatchObject({ mode: "embedded", registered: true, pingOk: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("reports a Dev app: dev, effects denied, scheduler off, its resolved data dir", async () => {
    vi.stubEnv("SIGNALS_INSTANCE", "dev");
    vi.stubEnv("SIGNALS_SCHEDULER_ENABLED", "0");
    vi.stubEnv("SIGNALS_DATA_DIR", "/private/tmp/signals-dev-health/slot-a/");

    const response = await GET();
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ status: "ok", app: "signals", rtx: { mode: "standalone" } });
    expect(body.instance).toEqual({
      kind: "dev",
      externalEffects: "denied",
      scheduler: "disabled",
      dataDir: "/private/tmp/signals-dev-health/slot-a",
      node: { version: process.version, abi: process.versions.modules },
    });
  });

  it("reports the canonical instance with the scheduler on by default", async () => {
    vi.stubEnv("SIGNALS_INSTANCE", "");
    vi.stubEnv("SIGNALS_DATA_DIR", "relative-data");
    vi.stubEnv("SIGNALS_SCHEDULER_ENABLED", undefined);

    const body = await (await GET()).json();

    expect(body.instance).toEqual({
      kind: "canonical",
      externalEffects: "allowed",
      scheduler: "enabled",
      dataDir: resolve("relative-data"),
      node: { version: process.version, abi: process.versions.modules },
    });
  });

  it("reports a dev instance as never scheduling, even when its scheduler pin says otherwise", async () => {
    vi.stubEnv("SIGNALS_INSTANCE", "dev");
    vi.stubEnv("SIGNALS_SCHEDULER_ENABLED", "true");

    const body = await (await GET()).json();

    expect(body.instance).toMatchObject({ kind: "dev", externalEffects: "denied", scheduler: "disabled" });
  });

  it("reports the Node version and module ABI the process runs on (#580)", async () => {
    const version = Object.getOwnPropertyDescriptor(process, "version");
    const modules = Object.getOwnPropertyDescriptor(process.versions, "modules");
    Object.defineProperty(process, "version", { value: "v24.22.2", configurable: true });
    Object.defineProperty(process.versions, "modules", { value: "137", configurable: true });
    try {
      const body = await (await GET()).json();
      expect(body.instance.node).toEqual({ version: "v24.22.2", abi: "137" });
    } finally {
      if (version) Object.defineProperty(process, "version", version);
      if (modules) Object.defineProperty(process.versions, "modules", modules);
    }
  });
});
