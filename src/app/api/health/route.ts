import { NextResponse } from "next/server";
import { externalEffectsDenied, getInstanceKind } from "@/lib/instance/instance";
import { resolveInstanceDataDir } from "@/lib/instance/data-dir";
import { ensureRtxBootstrap, getRtxBootstrapState } from "@/lib/rtx/bootstrap";
import { getBootMaintenanceState, scheduleBootMaintenance } from "@/lib/instance/boot-maintenance-state";
import { isRtxEmbedded } from "@/lib/rtx/env";
import { RTX_MANIFEST } from "@/lib/rtx/manifest";
import { isSchedulerEnabled } from "@/lib/scheduler/enabled";
import { signalsPpCliHealthFields } from "@/lib/signals-pp-cli/metadata";
import { isLoopbackHost } from "@/lib/security/request-guard";

/** Lightweight boot probe for smoke tests and Local App health checks. */
export async function GET(request?: Request) {
  const beforeScheduling = getBootMaintenanceState();
  // Keep RTX registration after the ordered boot steps, even if this route has
  // a separate module instance from instrumentation. Never await the host call.
  if ((beforeScheduling.state === "done" || beforeScheduling.state === "failed") && beforeScheduling.currentStep === null) {
    void ensureRtxBootstrap().catch(() => {});
  }
  const rtx = getRtxBootstrapState();
  scheduleBootMaintenance();
  const maintenance = getBootMaintenanceState();

  return NextResponse.json({
    status: "ok",
    app: "signals",
    bootMaintenance: maintenance,
    // The bundled CLI's path is left out of requests whose Host isn't loopback, such as one sent to
    // a SIGNALS_ALLOWED_HOSTS name. The caller or a proxy sets Host, so it isn't a secret.
    ...signalsPpCliHealthFields({ includeBinary: isLoopbackHost(request?.headers.get("host") ?? "") }),
    rtx: {
      mode: isRtxEmbedded() ? "embedded" : "standalone",
      appId: process.env.RTX_APP_ID ?? null,
      registered: rtx.registered,
      pingOk: rtx.pingOk,
      manifest: RTX_MANIFEST.id,
    },
    // ADR-541-5: the Dev-app launcher verifies this block before handing the app to an agent.
    instance: {
      kind: getInstanceKind(),
      externalEffects: externalEffectsDenied() ? "denied" : "allowed",
      scheduler: isSchedulerEnabled() ? "enabled" : "disabled",
      dataDir: resolveInstanceDataDir(),
      // #580: which Node runs this process, so a Local App command switch can be verified.
      node: { version: process.version, abi: process.versions.modules },
    },
  });
}
