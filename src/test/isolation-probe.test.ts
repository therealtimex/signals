import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { isHostEnvKey, TEST_DATA_ROOT } from "@/test/test-isolation";
import { expectOwnFreshDataDir } from "@/test/isolation/own-data-dir";

/**
 * What `src/test/setup-env.ts` guarantees every unit test file, checked from inside one. It runs
 * in every unit run, and `scripts/test-test-isolation.mjs` runs it again with a poisoned shell
 * (host variables set, a preset data dir, a fake HOME) to prove the guarantees hold there too.
 */
describe("unit test isolation", () => {
  it("inherits no host variable that could reach a real RealTimeX or the live CRM", () => {
    expect(Object.keys(process.env).filter(isHostEnvKey)).toEqual([]);
  });

  it("runs in a new data dir of its own, never the canonical one", () => {
    expectOwnFreshDataDir("isolation-probe.marker");
    // The run root sits directly under a preset SIGNALS_DATA_DIR, when one is set.
    const preset = process.env.ISOLATION_PROBE_PRESET_DIR;
    if (preset) expect(dirname(process.env[TEST_DATA_ROOT] ?? "")).toBe(resolve(preset));
  });
});
