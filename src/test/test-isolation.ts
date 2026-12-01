import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalSignalsDataDir, isCanonicalSignalsDataDir } from "@/lib/instance/data-dir";
import { resolveSignalsDataDir } from "@/lib/signals-data-dir";

/**
 * Variables that point code at a real RealTimeX host or a running Signals. A test process never
 * inherits them from the shell that started it: a terminal inside RealTimeX sets `REALTIMEX_*`
 * and `RTX_*`, and `SIGNALS_BASE_URL` or `PORT` may name the live CRM. A test that needs one sets
 * it itself.
 */
export const HOST_ENV_PREFIXES = ["RTX_", "REALTIMEX_"] as const;
export const HOST_ENV_KEYS = ["SIGNALS_BASE_URL", "PORT", "SERVER_URL", "STORAGE_DIR"] as const;

/** Set by a Vitest project whose tests deliberately reach an explicit host (the `contract` probes). */
export const KEEP_HOST_ENV = "SIGNALS_TEST_KEEP_HOST_ENV";

export function isHostEnvKey(key: string): boolean {
  return (
    HOST_ENV_PREFIXES.some((prefix) => key.startsWith(prefix)) ||
    (HOST_ENV_KEYS as readonly string[]).includes(key)
  );
}

/** Deletes every host variable from `env` (in place) and returns the names it removed. */
export function clearHostEnv(env: NodeJS.ProcessEnv): string[] {
  const removed = Object.keys(env).filter(isHostEnvKey);
  for (const key of removed) delete env[key];
  return removed.sort();
}

export class CanonicalTestDataDirError extends Error {
  readonly code = "TEST_CANONICAL_DATA_DIR";

  constructor(readonly dataDir: string) {
    super(
      `Refusing to run tests with SIGNALS_DATA_DIR=${dataDir}: that is the canonical Signals data ` +
        `(${canonicalSignalsDataDir()}), the live CRM. Tests never open it. Unset SIGNALS_DATA_DIR, ` +
        `or point it at a disposable directory such as $(mktemp -d /private/tmp/signals-test-XXXX).`,
    );
    this.name = "CanonicalTestDataDirError";
  }
}

/** Throws when `value` (a `SIGNALS_DATA_DIR` setting, `~` allowed) is `~/.signals` or inside it. */
export function assertNotCanonicalDataDir(value: string | undefined): void {
  if (!value?.trim()) return;
  const dataDir = resolveSignalsDataDir(value);
  if (isCanonicalSignalsDataDir(dataDir)) throw new CanonicalTestDataDirError(dataDir);
}

/**
 * This Vitest run's own directory, made by `src/test/test-data-root.ts` (a global setup, in the
 * main Vitest process before any worker starts) and removed when the run ends. Every test file's
 * data dir is made inside it, so the run's teardown also removes the dirs whose `afterAll` never
 * ran: Vitest runs no `afterAll` for a file whose tests are all skipped.
 */
export const TEST_DATA_ROOT = "SIGNALS_TEST_DATA_ROOT";

function newDirUnder(preset: string | undefined, prefix: string): string {
  assertNotCanonicalDataDir(preset);
  const parent = preset?.trim() ? resolveSignalsDataDir(preset) : tmpdir();
  mkdirSync(parent, { recursive: true });
  // `isCanonicalSignalsDataDir` resolves links, so a preset that leads into ~/.signals through
  // one was refused above, before anything was created.
  return mkdtempSync(join(parent, prefix));
}

/** A new run root under a preset `SIGNALS_DATA_DIR`, or under the OS temp dir. */
export function createTestRunRoot(preset: string | undefined): string {
  return newDirUnder(preset, "signals-vitest-run-");
}

/**
 * Where a test file's data dir goes: the run root when the global setup made one, which a Vitest
 * run with this repo's config always has. `SIGNALS_DATA_DIR` is only the fallback: in a
 * `singleFork` project the files share one process, and after the first file it names that
 * file's dir.
 */
export function testDataParent(env: Record<string, string | undefined>): string | undefined {
  return env[TEST_DATA_ROOT]?.trim() ? env[TEST_DATA_ROOT] : env.SIGNALS_DATA_DIR;
}

/**
 * A new, empty data directory for one test file, under `parent`. A preset `SIGNALS_DATA_DIR` (CI
 * and the test farm pin one into their workspace) is only a parent: nothing from an earlier file
 * or run is reused. The canonical directory is refused, preset or not.
 */
export function createTestDataDir(parent: string | undefined): string {
  return newDirUnder(parent, "signals-vitest-");
}
