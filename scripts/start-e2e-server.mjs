import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { killGroupOnExit, signalGroup, spawnInGroup } from "./lib/server-process-group.mjs";

const port = process.env.PORT ?? "3456";
const dataDir =
  process.env.SIGNALS_DATA_DIR?.replace("~", homedir()) ??
  join(process.cwd(), ".ci", "signals-e2e");

if (process.env.E2E_FRESH_DB === "1" && existsSync(dataDir)) {
  rmSync(dataDir, { recursive: true, force: true });
}

mkdirSync(dataDir, { recursive: true });

const migrate = spawnSync("npm", ["run", "db:migrate"], {
  stdio: "inherit",
  env: { ...process.env, SIGNALS_DATA_DIR: dataDir },
});

if (migrate.status !== 0) {
  process.exit(migrate.status ?? 1);
}

// Its own process group, so a signal reaches `next-server` and not only the `npx` wrapper above it.
const server = spawnInGroup("npx", ["next", "start", "-p", port], {
  stdio: "inherit",
  env: { ...process.env, SIGNALS_DATA_DIR: dataDir, PORT: port },
});

// However this script exits (the wrapper ended, an error), nothing of the group outlives it.
killGroupOnExit(server);

const shutdown = (signal) => {
  signalGroup(server, signal);
};

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

server.on("exit", (code) => {
  process.exit(code ?? 0);
});
