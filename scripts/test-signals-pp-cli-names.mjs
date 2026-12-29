#!/usr/bin/env node
/**
 * signals-pp-cli's import against the real Signals code: src/lib/agent-tools/import-cli.test.ts.
 * Skips when the native binary is not built for this host; fails instead when CI is set.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { exitIfBinaryMissing, signalsPpCliBinaryPath } from "./lib/signals-pp-cli-binary.mjs";
import { spawnSync } from "./lib/child-with-limit.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
exitIfBinaryMissing(signalsPpCliBinaryPath(root));

const vitest = path.join(root, "node_modules", "vitest", "vitest.mjs");
const result = spawnSync(process.execPath, [vitest, "run", "--project", "unit", "src/lib/agent-tools/import-cli.test.ts"], {
  cwd: root,
  stdio: "inherit",
  env: { ...process.env, SIGNALS_PP_CLI_NAMES: "1" },
  timeout: 10 * 60_000,
});
if (result.error) throw result.error;
process.exit(result.status ?? 1);
