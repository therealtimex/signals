import { rmSync } from "node:fs";
import { afterAll } from "vitest";
import { clearHostEnv, createTestDataDir, KEEP_HOST_ENV } from "@/test/test-isolation";

// Test isolation (T2). Tests never reach the live CRM or a real RealTimeX:
// 1. host variables (`RTX_*`, `REALTIMEX_*`, `SIGNALS_BASE_URL`, `PORT`, ...) are cleared, except
//    in a project that sets KEEP_HOST_ENV to probe an explicit host (`contract`);
// 2. a preset SIGNALS_DATA_DIR that is ~/.signals, or inside it, stops the run;
// 3. every test file gets a new, empty data dir (under the preset one when set), removed after it.
if (process.env[KEEP_HOST_ENV] !== "1") clearHostEnv(process.env);

const testDataDir = createTestDataDir(process.env.SIGNALS_DATA_DIR);
process.env.SIGNALS_DATA_DIR = testDataDir;

afterAll(() => {
  try {
    rmSync(testDataDir, { recursive: true, force: true });
  } catch {
    // An open handle on Windows can keep it; the parent is disposable.
  }
});
