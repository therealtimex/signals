import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { expect } from "vitest";
import { isCanonicalSignalsDataDir } from "@/lib/instance/data-dir";
import { TEST_DATA_ROOT } from "@/test/test-isolation";

/**
 * Asserts what `src/test/setup-env.ts` gives a test file: a new data dir of its own, directly in
 * this run's root (not inside another file's dir), never the canonical one, with nothing from an
 * earlier file or run in it. Writes a marker, so a second use of the same dir fails.
 */
export function expectOwnFreshDataDir(markerName: string): string {
  const dataDir = process.env.SIGNALS_DATA_DIR ?? "";
  expect(isCanonicalSignalsDataDir(dataDir)).toBe(false);
  expect(basename(dataDir)).toMatch(/^signals-vitest-(?!run-)/);
  const root = process.env[TEST_DATA_ROOT] ?? "";
  expect(basename(root)).toMatch(/^signals-vitest-run-/);
  expect(dirname(dataDir)).toBe(root);

  const marker = join(dataDir, markerName);
  expect(existsSync(marker)).toBe(false);
  expect(readdirSync(dataDir).every((name) => name.startsWith("data.db"))).toBe(true);
  writeFileSync(marker, String(process.pid));
  return dataDir;
}
