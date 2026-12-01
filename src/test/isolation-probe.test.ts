import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { isCanonicalSignalsDataDir } from "@/lib/instance/data-dir";
import { isHostEnvKey } from "@/test/test-isolation";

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
    const dataDir = process.env.SIGNALS_DATA_DIR ?? "";
    expect(isCanonicalSignalsDataDir(dataDir)).toBe(false);
    expect(basename(dataDir)).toMatch(/^signals-vitest-/);
    const preset = process.env.ISOLATION_PROBE_PRESET_DIR;
    if (preset) expect(dirname(dataDir)).toBe(resolve(preset));

    // Nothing from an earlier file or run: only what this file's migrations wrote is there.
    const marker = join(dataDir, "isolation-probe.marker");
    expect(existsSync(marker)).toBe(false);
    expect(readdirSync(dataDir).every((name) => name.startsWith("data.db"))).toBe(true);
    writeFileSync(marker, String(process.pid));
  });
});
