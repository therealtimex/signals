import { rmSync } from "node:fs";
import { afterAll, inject } from "vitest";
import {
  clearHostEnv,
  createTestDataDir,
  KEEP_HOST_ENV,
  testDataParent,
} from "@/test/test-isolation";

// No default test run reaches the live CRM, its data, or a real RealTimeX:
// 1. host variables (`RTX_*`, `REALTIMEX_*`, `SIGNALS_BASE_URL`, `PORT`, ...) are cleared, except
//    in a project that provides KEEP_HOST_ENV to probe an explicit host on purpose (`contract`).
//    It comes from the Vitest config through `inject`, so no shell variable can keep them;
// 2. a preset SIGNALS_DATA_DIR that is ~/.signals, or inside it, stops the run;
// 3. every test file gets a new, empty data dir inside the run's root (`test-data-root.ts`),
//    removed after the file; the run's teardown removes the root and anything a file left.
if (inject(KEEP_HOST_ENV) !== true) clearHostEnv(process.env);

const testDataDir = createTestDataDir(testDataParent(process.env));
process.env.SIGNALS_DATA_DIR = testDataDir;

afterAll(() => {
  // A failure here is not hidden for long: the run root's teardown removes it, or fails loudly.
  rmSync(testDataDir, { recursive: true, force: true, maxRetries: 3 });
});
