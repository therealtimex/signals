// Deliberately misclassify the fixture to exercise the real worker setup.
import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

const fixture = "scripts/fixtures/db-free/sqlite.probe.ts";
export default defineConfig({
  resolve: { alias: { "@": resolve("src") } },
  test: {
    include: [fixture],
    provide: { dbFreeUnitFiles: [resolve(fixture)] },
    globalSetup: ["./src/test/test-data-root.ts"],
    setupFiles: ["./src/test/setup-file-db.ts"],
  },
});
