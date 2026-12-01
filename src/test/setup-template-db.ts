/**
 * Start this test file's database from the run's migrated template (template-db-global-setup.ts),
 * before anything opens it. Runs after setup-env.ts has chosen SIGNALS_DATA_DIR and before
 * setup.ts imports the DB client. A data dir that already has a database keeps it, and setup.ts
 * still runs `runMigrations`, so a file gets the same schema as before, only sooner.
 */
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { inject } from "vitest";

const template = inject("signalsTemplateDb");
const dataDir = process.env.SIGNALS_DATA_DIR;
if (template && dataDir) {
  const target = join(dataDir, "data.db");
  if (!existsSync(target)) {
    mkdirSync(dataDir, { recursive: true });
    copyFileSync(template, target);
  }
}
