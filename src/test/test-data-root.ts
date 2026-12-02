import { rmSync } from "node:fs";
import { createTestRunRoot, TEST_DATA_ROOT } from "@/test/test-isolation";

/**
 * Vitest global setup: one directory for this run's test data, removed when the run ends.
 *
 * `src/test/setup-env.ts` makes each test file's data dir inside it. Its own `afterAll` removes
 * that dir, but Vitest runs no `afterAll` for a file whose tests are all skipped, so this teardown
 * removes whatever is left. The root project and every project that extends it list this file;
 * the first call in the run makes the root, and the others return without a teardown. Workers
 * start after global setup, so they inherit the variable.
 *
 * A run started with SIGNALS_TEST_DATA_ROOT already set (only a caller that sets this internal
 * variable on purpose) uses that dir as is and gets no teardown: each file still removes its own
 * dir, but a fully skipped file's dir stays there.
 */
export default function setup(): (() => void) | undefined {
  if (process.env[TEST_DATA_ROOT]?.trim()) return undefined;
  const root = createTestRunRoot(process.env.SIGNALS_DATA_DIR);
  process.env[TEST_DATA_ROOT] = root;
  return () => {
    delete process.env[TEST_DATA_ROOT];
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  };
}
