import { getBootMaintenanceState, updateBootMaintenanceState } from "./boot-maintenance-state";

type Step = { name: string; run: () => void | Promise<void> };

const steps: Step[] = [
  // First, because such a run refuses every new start of its template until it is ended.
  { name: "interrupted pipeline runs", run: async () => {
    const { failInterruptedPipelineRuns } = await import("@/lib/workflows/pipeline/interrupted-pipeline-runs");
    const ended = failInterruptedPipelineRuns();
    if (ended) console.log(`[instrumentation] Ended ${ended} pipeline run(s) that a restart cut off`);
  } },
  { name: "calendar connection", run: async () => {
    const { connectCalendarTasks } = await import("@/lib/rtx/calendar-connection");
    await connectCalendarTasks();
  } },
  { name: "platform targets", run: async () => {
    const { backfillPlatformTargets } = await import("@/lib/db/backfill-platform-targets");
    const result = backfillPlatformTargets();
    if (result.targetsCreated) console.log("[instrumentation] Platform target backfill applied:", result);
  } },
  { name: "contact scalars", run: async () => {
    const { ensureContactScalarColumns } = await import("@/lib/db/migrate-contact-scalars");
    const result = ensureContactScalarColumns();
    if (result.restored.length) console.log("[instrumentation] Restored contact scalar columns:", result.restored);
  } },
  { name: "channels", run: async () => {
    const { backfillChannels } = await import("@/lib/db/backfills/channels");
    const result = backfillChannels();
    if (result.emails || result.phones) console.log("[instrumentation] Channel backfill applied:", result);
  } },
  { name: "channel primaries", run: async () => {
    const { repairChannelPrimaries } = await import("@/lib/db/backfills/channel-primaries");
    const result = repairChannelPrimaries();
    if (result.demoted) console.log("[instrumentation] Channel primary repair applied:", result);
  } },
  { name: "employments", run: async () => {
    const { backfillEmploymentsAtBoot } = await import("@/lib/db/backfills/employments");
    const result = await backfillEmploymentsAtBoot();
    if (result.inserted) console.log("[instrumentation] Employment backfill applied:", result);
  } },
  { name: "media attachments", run: async () => {
    const { backfillMediaAttachments } = await import("@/lib/db/backfills/media-attachments");
    const result = backfillMediaAttachments();
    if (result.inserted) console.log("[instrumentation] Media attachment backfill applied:", result);
  } },
  { name: "identity avatars", run: async () => {
    const { backfillIdentityAvatars } = await import("@/lib/db/backfills/identity-avatars");
    const result = backfillIdentityAvatars();
    if (result.identitiesUpdated || result.legacyMetadata) console.log("[instrumentation] Identity avatar backfill applied:", result);
  } },
  { name: "identity profile", run: async () => {
    const { backfillIdentityProfile } = await import("@/lib/db/backfills/identity-profile");
    const result = backfillIdentityProfile();
    if (result.identitiesUpdated) console.log("[instrumentation] Identity profile backfill applied:", result);
  } },
  { name: "contact profile embeddings", run: async () => {
    const { runContactProfileEmbedSweep } = await import("@/lib/db/contact-profile-embed-sweep");
    const result = await runContactProfileEmbedSweep({ batchSize: 25 });
    if (result.processed || (!result.complete && result.remaining)) console.log("[instrumentation] Contact profile embedding sweep:", result);
  } },
  { name: "contact identities", run: async () => {
    const { migrateContactIdentities } = await import("@/lib/db/migrate-identities");
    migrateContactIdentities();
  } },
  { name: "identity stats", run: async () => {
    const { migrateIdentityStats } = await import("@/lib/db/migrate-identity-stats");
    const result = migrateIdentityStats();
    if (result.migrated) console.log(`[instrumentation] Lifted identity stats for ${result.migrated} identities`);
  } },
  { name: "graph backfills", run: async () => {
    const { runGraphBackfillsAtBoot } = await import("@/lib/db/backfills");
    const result = await runGraphBackfillsAtBoot();
    const total = result.orgs.inserted + result.worksAt.upserted + result.interactions.inserted + result.engagedWith.upserted + result.niches.nichesCreated + result.niches.edgesUpserted + result.interactionParity.updated;
    if (total) console.log("[instrumentation] Graph backfills applied:", result);
  } },
  { name: "creation provenance", run: async () => {
    const { backfillCreationProvenanceAtBoot } = await import("@/lib/db/backfills/creation-provenance");
    const result = await backfillCreationProvenanceAtBoot();
    if (Object.values(result.byRule).some(n => n > 0)) console.log("[instrumentation] Creation provenance backfill applied:", result);
  } },
  { name: "organization domains", run: async () => {
    const { backfillOrgDomains } = await import("@/lib/db/backfills/org-domains");
    const result = backfillOrgDomains();
    if (result.inserted) console.log("[instrumentation] Company domain backfill applied:", result);
  } },
  { name: "graph integrity", run: async () => {
    const { runGraphIntegrityJobAtBoot } = await import("@/lib/db/graph-integrity");
    const result = await runGraphIntegrityJobAtBoot();
    if (result.repairedCount) console.log(`[instrumentation] Graph integrity repaired ${result.repairedCount} edge(s)`);
  } },
  { name: "media integrity", run: async () => {
    const { runMediaIntegrityJob } = await import("@/lib/db/media-integrity");
    const result = runMediaIntegrityJob({ repair: true });
    if (result.orphanedAttachmentsRemoved || result.orphanedAssetsRemoved) console.log("[instrumentation] Media integrity job:", result);
  } },
  { name: "template columns", run: async () => {
    const { migrateTemplateUserColumns } = await import("@/lib/db/migrations/add-template-user-columns");
    const result = migrateTemplateUserColumns();
    if (result.migrated) console.log("[instrumentation] Template user columns migration applied");
  } },
  { name: "template seeds", run: async () => {
    const { seedTemplates } = await import("@/lib/db/seed-templates");
    const result = seedTemplates();
    if (result.seeded) console.log(`[instrumentation] Seeded ${result.seeded} workflow templates`);
    if (result.updated) console.log(`[instrumentation] Updated ${result.updated} workflow template prompts`);
  } },
  { name: "RTX bootstrap", run: async () => {
    const { bootstrapRtxIfEmbedded } = await import("@/lib/rtx/bootstrap");
    await bootstrapRtxIfEmbedded();
  } },
  { name: "workflow terminal reconciler", run: async () => {
    const { initWorkflowTerminalCleanupReconciler } = await import("@/lib/rtx/workflow-terminal-reconciler-runner");
    await initWorkflowTerminalCleanupReconciler();
  } },
  { name: "scheduler", run: async () => {
    const { initScheduler } = await import("@/lib/scheduler/runner");
    initScheduler();
  } },
];

export async function runBootMaintenanceSteps(orderedSteps: Step[]): Promise<void> {
  const initial = getBootMaintenanceState();
  if (initial.state !== "pending" && !(initial.state === "running" && initial.currentStep === null)) return;
  const started = performance.now();
  const probeIntervalMs = 10;
  let lastProbe = started;
  let maxEventLoopDelayMs = 0;
  // Reported on every start: on a slow machine this line is the only record of how long
  // maintenance kept requests waiting.
  const sampleDelay = () => {
    const now = performance.now();
    maxEventLoopDelayMs = Math.max(maxEventLoopDelayMs, now - lastProbe - probeIntervalMs);
    lastProbe = now;
  };
  const probe = setInterval(sampleDelay, probeIntervalMs);
  probe.unref();
  let failedStep: string | null = null;
  for (const step of orderedSteps) {
    updateBootMaintenanceState({ state: failedStep ? "failed" : "running", currentStep: step.name, failedStep });
    const stepStarted = performance.now();
    try {
      await step.run();
    } catch (error) {
      failedStep ??= step.name;
      updateBootMaintenanceState({ state: "failed", currentStep: step.name, failedStep });
      // Error messages can contain host URLs or credentials; log only the class.
      const kind = error instanceof Error ? error.name : "UnknownError";
      console.warn(`[boot-maintenance] ${step.name} failed (${kind})`);
    } finally {
      console.log(`[boot-maintenance] ${step.name}: ${Math.round(performance.now() - stepStarted)} ms`);
    }
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  updateBootMaintenanceState({ state: failedStep ? "failed" : "done", currentStep: null, failedStep });
  sampleDelay();
  clearInterval(probe);
  console.log(`[boot-maintenance] max event-loop delay: ${Math.round(maxEventLoopDelayMs)} ms`);
  console.log(`[boot-maintenance] total: ${Math.round(performance.now() - started)} ms; state=${failedStep ? "failed" : "done"}`);
}

export function runBootMaintenance(): Promise<void> {
  return runBootMaintenanceSteps(steps);
}
