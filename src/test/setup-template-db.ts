/**
 * Start this test file's database from the run's migrated template (template-db-global-setup.ts),
 * before anything opens it. Runs after setup-env.ts has chosen SIGNALS_DATA_DIR. The template has
 * every migration of the checkout, because each run and each rerun in watch mode makes it anew. A
 * data dir that already has a database keeps it, and setup.ts migrates that one, as it does without
 * a template.
 */
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { inject } from "vitest";

const template = inject("signalsTemplateDb");
const dataDir = process.env.SIGNALS_DATA_DIR;
export let startedFromTemplate = false;
if (template && dataDir) {
  const target = join(dataDir, "data.db");
  if (!existsSync(target)) {
    mkdirSync(dataDir, { recursive: true });
    copyFileSync(template, target);
    startedFromTemplate = true;
  }
}
