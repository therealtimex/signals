// Read-only synthetic boot benchmark for an isolated test-farm database.
const { spawn } = require("node:child_process");
const { createServer } = require("node:net");
const { resolve } = require("node:path");

const { farmDataDirectory } = require("./boot-health-farm-dir.cjs");
const data = farmDataDirectory(process.env);

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

async function main() {
  const port = await freePort();
  const started = performance.now();
  const child = spawn(process.execPath, [resolve("node_modules/next/dist/bin/next"), "start", "-H", "127.0.0.1", "-p", String(port)], {
    // Only pass settings owned by this benchmark to the server.
    env: {
      SIGNALS_DATA_DIR: data,
      SIGNALS_INSTANCE: "dev",
      SIGNALS_SCHEDULER_ENABLED: "0",
      NEXT_TELEMETRY_DISABLED: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = new Promise(resolve => child.once("close", resolve));
  let output = "";
  let maxMaintenanceRequestMs = 0;
  let maintenanceRequests = 0;
  let maintenanceTimeouts = 0;
  let maintenanceErrors = 0;
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { output += chunk; });
  try {
    let first = false;
    while (performance.now() - started < 300_000) {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`server exited: ${output}`);
      const requestStarted = performance.now();
      let failure = null;
      const response = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1000) }).catch(error => { failure = error; return null; });
      const requestMs = performance.now() - requestStarted;
      // Before the first answer the server is still starting; after it, every failure counts.
      if (!response?.ok && first) {
        maxMaintenanceRequestMs = Math.max(maxMaintenanceRequestMs, requestMs);
        if (failure?.name === "TimeoutError") maintenanceTimeouts++; else maintenanceErrors++;
      }
      if (response?.ok) {
        const body = await response.json();
        if (body.bootMaintenance?.state === "running") {
          maintenanceRequests++;
          maxMaintenanceRequestMs = Math.max(maxMaintenanceRequestMs, requestMs);
        }
        if (!first) {
          first = true;
          console.log(`[boot-benchmark] first_health_ms=${Math.round(performance.now() - started)} state=${body.bootMaintenance?.state ?? "legacy"}`);
        }
        if (!body.bootMaintenance || ["done", "failed"].includes(body.bootMaintenance.state) && body.bootMaintenance.currentStep === null) {
          // The runner prints its total after the final state update, and piped output can lag.
          const lastLine = performance.now() + 5_000;
          while (body.bootMaintenance && !/\[boot-maintenance\] total: .*\n/.test(output) && performance.now() < lastLine) {
            await new Promise(resolve => setTimeout(resolve, 10));
          }
          console.log(`[boot-benchmark] final_state=${body.bootMaintenance?.state ?? "legacy"}`);
          console.log(`[boot-benchmark] answered=${maintenanceRequests} timeouts=${maintenanceTimeouts} errors=${maintenanceErrors} max_request_ms=${Math.round(maxMaintenanceRequestMs)}`);
          for (const line of output.split(/\r?\n/)) if (line.includes("[boot-maintenance]")) console.log(line);
          if (body.bootMaintenance?.state === "failed") throw new Error("Boot maintenance failed");
          return;
        }
      }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    throw new Error(`boot benchmark timed out: ${output}`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
