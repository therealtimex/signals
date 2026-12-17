import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertSignalsNodeRuntimeCompatibility } from "./node-runtime-contract.mjs";

const runtimeRoot = path.dirname(fileURLToPath(import.meta.url));
assertSignalsNodeRuntimeCompatibility({ label: "Signals standalone runtime" });
process.env.SIGNALS_MIGRATIONS_DIR ??= path.join(
  runtimeRoot,
  "resources",
  "migrations",
);
// health reports the bundled signals-pp-cli from this folder. It is the real path, not the Local
// App's `current` symlink, so an update that moves `current` never changes it under this process.
process.env.SIGNALS_RUNTIME_ROOT = runtimeRoot;
// The instrumentation hook still runs boot backfills and seeding here, but
// RealTimeX owns scheduling for installed Local Apps (#478, #7).
process.env.SIGNALS_SCHEDULER_ENABLED ??= "0";

await import("./next-server.js");
