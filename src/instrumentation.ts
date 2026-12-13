export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    // Serving-process lifetime lock, before any application import can open data.db.
    const { acquireServerDataDirLock } = await import("@/lib/instance/server-lock");
    try {
      acquireServerDataDirLock();
    } catch (error) {
      if (error instanceof Error && (error as { code?: string }).code === "SIGNALS_DATA_DIR_LOCKED") {
        // Next can log an async prepare rejection while leaving its listener alive.
        // Contention is fatal at this startup boundary; the reusable helper only throws.
        const { writeSync } = await import("node:fs");
        writeSync(2, `${error.message}\n`);
        process.exit(1);
      }
      throw error;
    }
    try {
      // Fail startup if the migration backup or schema upgrade fails. Optional
      // boot backfills below catch their own errors.
      await import("@/lib/db/client");
      const { connectCalendarTasks } = await import("@/lib/rtx/calendar-connection");
      await connectCalendarTasks();
      // Run base schema migrations
      // Migrations run synchronously in src/lib/db/client.ts before the first query.
      // Keep this hook for backfills that must run after migrate on server boot.

      try {
        const { backfillPlatformTargets } = await import("@/lib/db/backfill-platform-targets");
        const targetBackfill = backfillPlatformTargets();
        if (targetBackfill.targetsCreated > 0) {
          console.log("[instrumentation] Platform target backfill applied:", targetBackfill);
        }
      } catch (e) {
        console.warn("[instrumentation] Platform target backfill skipped:", (e as Error).message);
      }

      try {
        const { ensureContactScalarColumns } = await import("@/lib/db/migrate-contact-scalars");
        const scalarRestore = ensureContactScalarColumns();
        if (scalarRestore.restored.length > 0) {
          console.log("[instrumentation] Restored contact scalar columns:", scalarRestore.restored);
        }
      } catch (e) {
        console.warn("[instrumentation] Contact scalar restore skipped:", (e as Error).message);
      }

      try {
        const { backfillChannels } = await import("@/lib/db/backfills/channels");
        const channelBackfill = backfillChannels();
        if (channelBackfill.emails > 0 || channelBackfill.phones > 0) {
          console.log("[instrumentation] Channel backfill applied:", channelBackfill);
        }
      } catch (e) {
        console.warn("[instrumentation] Channel backfill skipped:", (e as Error).message);
      }

      try {
        const { repairChannelPrimaries } = await import("@/lib/db/backfills/channel-primaries");
        const primaryRepair = repairChannelPrimaries();
        if (primaryRepair.demoted > 0) {
          console.log("[instrumentation] Channel primary repair applied:", primaryRepair);
        }
      } catch (e) {
        console.warn("[instrumentation] Channel primary repair skipped:", (e as Error).message);
      }

      try {
        const { backfillEmployments } = await import("@/lib/db/backfills/employments");
        const employmentBackfill = backfillEmployments();
        if (employmentBackfill.inserted > 0) {
          console.log("[instrumentation] Employment backfill applied:", employmentBackfill);
        }
      } catch (e) {
        console.warn("[instrumentation] Employment backfill skipped:", (e as Error).message);
      }

      try {
        const { backfillMediaAttachments } = await import("@/lib/db/backfills/media-attachments");
        const mediaBackfill = backfillMediaAttachments();
        if (mediaBackfill.inserted > 0) {
          console.log("[instrumentation] Media attachment backfill applied:", mediaBackfill);
        }
      } catch (e) {
        console.warn("[instrumentation] Media attachment backfill skipped:", (e as Error).message);
      }

      try {
        const { backfillIdentityAvatars } = await import("@/lib/db/backfills/identity-avatars");
        const avatarBackfill = backfillIdentityAvatars();
        if (avatarBackfill.identitiesUpdated > 0 || avatarBackfill.legacyMetadata > 0) {
          console.log("[instrumentation] Identity avatar backfill applied:", avatarBackfill);
        }
      } catch (e) {
        console.warn("[instrumentation] Identity avatar backfill skipped:", (e as Error).message);
      }

      try {
        const { backfillIdentityProfile } = await import("@/lib/db/backfills/identity-profile");
        const profileBackfill = backfillIdentityProfile();
        if (profileBackfill.identitiesUpdated > 0) {
          console.log("[instrumentation] Identity profile backfill applied:", profileBackfill);
        }
      } catch (e) {
        console.warn("[instrumentation] Identity profile backfill skipped:", (e as Error).message);
      }

      try {
        const { runContactProfileEmbedSweep } = await import("@/lib/db/contact-profile-embed-sweep");
        const embedSweep = await runContactProfileEmbedSweep({ batchSize: 25 });
        if (embedSweep.processed > 0 || (!embedSweep.complete && embedSweep.remaining > 0)) {
          console.log("[instrumentation] Contact profile embedding sweep:", embedSweep);
        }
      } catch (e) {
        console.warn("[instrumentation] Contact profile embedding sweep skipped:", (e as Error).message);
      }

      // Run identity migration
      try {
        const { migrateContactIdentities } = await import("@/lib/db/migrate-identities");
        migrateContactIdentities();
      } catch (e) {
        console.warn("[instrumentation] Identity migration skipped:", (e as Error).message);
      }

      try {
        const { migrateIdentityStats } = await import("@/lib/db/migrate-identity-stats");
        const statsResult = migrateIdentityStats();
        if (statsResult.migrated > 0) {
          console.log(`[instrumentation] Lifted identity stats for ${statsResult.migrated} identities`);
        }
      } catch (e) {
        console.warn("[instrumentation] Identity stats migration skipped:", (e as Error).message);
      }

      try {
        const { runGraphBackfills } = await import("@/lib/db/backfills");
        const graphBackfill = runGraphBackfills();
        const total =
          graphBackfill.orgs.inserted +
          graphBackfill.worksAt.upserted +
          graphBackfill.interactions.inserted +
          graphBackfill.engagedWith.upserted +
          graphBackfill.niches.nichesCreated +
          graphBackfill.niches.edgesUpserted +
          graphBackfill.interactionParity.updated;
        if (total > 0) {
          console.log("[instrumentation] Graph backfills applied:", graphBackfill);
        }
      } catch (e) {
        console.warn("[instrumentation] Graph backfill skipped:", (e as Error).message);
      }

      try {
        const { backfillCreationProvenance } = await import("@/lib/db/backfills/creation-provenance");
        const provenanceBackfill = backfillCreationProvenance();
        const tagged = Object.values(provenanceBackfill.byRule).reduce((sum, n) => sum + n, 0);
        if (tagged > 0) {
          console.log("[instrumentation] Creation provenance backfill applied:", provenanceBackfill);
        }
      } catch (e) {
        console.warn("[instrumentation] Creation provenance backfill skipped:", (e as Error).message);
      }

      try {
        const { backfillOrgDomains } = await import("@/lib/db/backfills/org-domains");
        const domainBackfill = backfillOrgDomains();
        if (domainBackfill.inserted > 0) {
          console.log("[instrumentation] Company domain backfill applied:", domainBackfill);
        }
      } catch (e) {
        console.warn("[instrumentation] Company domain backfill skipped:", (e as Error).message);
      }

      try {
        const { runGraphIntegrityJob } = await import("@/lib/db/graph-integrity");
        const integrity = runGraphIntegrityJob({ repair: true });
        if (integrity.repairedCount > 0) {
          console.log(
            `[instrumentation] Graph integrity repaired ${integrity.repairedCount} edge(s)`,
          );
        }
      } catch (e) {
        console.warn("[instrumentation] Graph integrity job skipped:", (e as Error).message);
      }

      try {
        const { runMediaIntegrityJob } = await import("@/lib/db/media-integrity");
        const mediaIntegrity = runMediaIntegrityJob({ repair: true });
        if (
          mediaIntegrity.orphanedAttachmentsRemoved > 0 ||
          mediaIntegrity.orphanedAssetsRemoved > 0
        ) {
          console.log("[instrumentation] Media integrity job:", mediaIntegrity);
        }
      } catch (e) {
        console.warn("[instrumentation] Media integrity job skipped:", (e as Error).message);
      }

      // Run idempotent migrations before anything else
      try {
        const { migrateTemplateUserColumns } = await import("@/lib/db/migrations/add-template-user-columns");
        const result = migrateTemplateUserColumns();
        if (result.migrated) {
          console.log("[instrumentation] Template user columns migration applied");
        }
      } catch (e) {
        // Migration may fail on first run before tables exist
        console.warn("[instrumentation] Migration skipped:", (e as Error).message);
      }

      // Seed new templates (idempotent — only seeds missing system templates)
      try {
        const { seedTemplates } = await import("@/lib/db/seed-templates");
        const result = seedTemplates();
        if (result.seeded > 0) {
          console.log(`[instrumentation] Seeded ${result.seeded} workflow templates`);
        }
        if (result.updated > 0) {
          console.log(`[instrumentation] Updated ${result.updated} workflow template prompts`);
        }
      } catch (e) {
        // Seed may fail if tables don't exist yet
        console.warn("[instrumentation] Seeding skipped:", (e as Error).message);
      }

      try {
        const { bootstrapRtxIfEmbedded } = await import("@/lib/rtx/bootstrap");
        await bootstrapRtxIfEmbedded();
      } catch (e) {
        console.warn("[instrumentation] RTX bootstrap skipped:", (e as Error).message);
      }

      const { initWorkflowTerminalCleanupReconciler } = await import(
        "@/lib/rtx/workflow-terminal-reconciler-runner"
      );
      void initWorkflowTerminalCleanupReconciler();

      const { initScheduler } = await import("@/lib/scheduler/runner");
      initScheduler();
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
}
