#!/usr/bin/env node
/**
 * Validate and boot the release-ready Signals native-platform runtime archive.
 * Usage: node scripts/test-standalone-artifact.mjs [path-to-tar.gz]
 */
import scoutScriptFiles from "../src/lib/rtx/scout-script-files.json" with { type: "json" };
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
  chmodSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  SIGNALS_NODE_VERSION,
  assertSignalsNodeRuntime,
} from "./node-runtime-contract.mjs";
import { execFileSync, spawnSync } from "./lib/child-with-limit.mjs";

assertSignalsNodeRuntime({ label: "Standalone artifact smoke test" });

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packageJson = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const hostTarget = `${process.platform}-${process.arch}`;
const archivePath =
  process.argv[2] ??
  path.join(root, `dist/signals-${packageJson.version}-${hostTarget}.tar.gz`);
const releaseManifestPath = path.join(root, "marketplace/release-manifest.json");

if (!existsSync(archivePath)) {
  console.error(`Standalone archive not found: ${archivePath}`);
  console.error("Run: npm run build:standalone-artifact");
  process.exit(1);
}

const entries = execFileSync("tar", ["-tzf", archivePath], {
  encoding: "utf8",
  maxBuffer: 32 * 1024 * 1024,
})
  .split("\n")
  .map((entry) => entry.trim().replace(/^\.\//, ""))
  .filter((entry) => entry && !entry.endsWith("/"));
const errors = [];

const requiredEntries = [
  "server.js",
  "next-server.js",
  "package.json",
  "LICENSE",
  "node-runtime-contract.mjs",
  ".next/BUILD_ID",
  ".next/required-server-files.json",
  "public/favicon.ico",
  "guide/index.md",
  "resources/migrations/0000_tired_thanos.sql",
  "resources/migrations/meta/_journal.json",
  "tools/signals-pp-cli/bin/signals-pp-cli.cjs",
];
for (const entry of requiredEntries) {
  if (!entries.includes(entry)) errors.push(`Missing runtime entry: ${entry}`);
}
const hostCliExecutable =
  process.platform === "win32" ? "signals-pp-cli.exe" : "signals-pp-cli";
const hostCliBinary = `tools/signals-pp-cli/bin/${hostTarget}/${hostCliExecutable}`;
if (!entries.includes(hostCliBinary)) {
  errors.push(`Missing runtime entry: ${hostCliBinary}`);
}
for (const [prefix, label] of [
  [".next/server/", "compiled Next.js server"],
  [".next/static/", "Next.js static assets"],
  ["node_modules/next/", "Next.js runtime dependency"],
  ["node_modules/better-sqlite3/", "SQLite runtime dependency"],
]) {
  if (!entries.some((entry) => entry.startsWith(prefix))) {
    errors.push(`Missing ${label}: ${prefix}`);
  }
}

const scoutScripts = new Set(scoutScriptFiles.map((file) => `scripts/snowball-seed-scout/${file}`));

const allowedRootFiles = new Set([
  "LICENSE",
  "next-server.js",
  "package.json",
  "node-runtime-contract.mjs",
  "server.js",
]);
const allowedRootDirectories = new Set([
  ".next",
  "guide",
  "node_modules",
  "public",
  "resources",
  "tools",
]);
for (const entry of entries) {
  const [rootSegment] = entry.split("/");
  if (
    (entry.includes("/") && !allowedRootDirectories.has(rootSegment) && !scoutScripts.has(entry)) ||
    (!entry.includes("/") && !allowedRootFiles.has(entry))
  ) {
    errors.push(`Unexpected release entry: ${entry}`);
  }
  if (
    entry.startsWith("resources/") &&
    !/^resources\/migrations\/(?:[^/]+\.sql|meta\/[^/]+\.json)$/.test(entry)
  ) {
    errors.push(`Unexpected runtime resource: ${entry}`);
  }
  if (
    entry.startsWith("tools/") &&
    !/^tools\/signals-pp-cli\/bin\/(?:signals-pp-cli\.cjs|(?:darwin|linux)-[a-z0-9]+\/signals-pp-cli|win32-[a-z0-9]+\/signals-pp-cli\.exe)$/.test(
      entry,
    )
  ) {
    errors.push(`Unexpected tools entry: ${entry}`);
  }
  if (entry.endsWith(".map")) errors.push(`Source map: ${entry}`);
  if (/\.(?:zip|tgz|tar|tar\.gz)$/.test(entry)) errors.push(`Nested archive: ${entry}`);
  if (/^(?!node_modules\/).*\.(?:test|spec)\.[cm]?[jt]sx?$/.test(entry)) {
    errors.push(`Test source: ${entry}`);
  }
  if (
    !entry.startsWith("node_modules/") &&
    !entry.startsWith(".next/node_modules/") &&
    /\.[cm]?tsx?$/.test(entry)
  ) {
    errors.push(`TypeScript source: ${entry}`);
  }
}

if (!existsSync(releaseManifestPath)) {
  errors.push(`Release manifest not found: ${releaseManifestPath}`);
} else {
  const releaseManifest = JSON.parse(readFileSync(releaseManifestPath, "utf8"));
  if (releaseManifest.schemaVersion !== 2 || releaseManifest.proprietary !== true) {
    errors.push("Release manifest must use proprietary artifact contract v2");
  }
  if (
    releaseManifest.runtime?.kind !== "node" ||
    releaseManifest.runtime?.version !== SIGNALS_NODE_VERSION ||
    releaseManifest.runtime?.managedBy !== "realtimex"
  ) {
    errors.push(
      `Release manifest does not require managed Node ${SIGNALS_NODE_VERSION}`,
    );
  }
  const artifact = Object.values(releaseManifest.artifacts ?? {}).find(
    (candidate) => candidate.artifactName === path.basename(archivePath),
  );
  const checksum = createHash("sha256")
    .update(readFileSync(archivePath))
    .digest("hex");
  if (!artifact) {
    errors.push(`Release manifest does not select ${path.basename(archivePath)}`);
  } else if (artifact.checksumSha256 !== checksum) {
    errors.push("Release manifest checksum does not match standalone artifact");
  } else if (artifact.sizeBytes !== statSync(archivePath).size) {
    errors.push("Release manifest size does not match standalone artifact");
  }
  const selected = releaseManifest.artifacts?.[hostTarget];
  if (selected?.artifactName !== path.basename(archivePath)) {
    errors.push(`Release manifest does not map host target ${hostTarget} to archive`);
  } else if (`${selected.platform}-${selected.arch}` !== hostTarget) {
    errors.push(`Release manifest selector fields do not match ${hostTarget}`);
  }
}

if (errors.length) {
  console.error("Standalone artifact validation failed:");
  for (const error of errors.slice(0, 50)) console.error(`  - ${error}`);
  if (errors.length > 50) console.error(`  - ...and ${errors.length - 50} more`);
  process.exit(1);
}

const tempRoot = mkdtempSync(path.join(tmpdir(), "signals-standalone-test-"));
const extractDir = path.join(tempRoot, "artifact");
const dataDir = path.join(tempRoot, "data");
let child;
let logs = "";

try {
  mkdirSync(extractDir, { recursive: true });
  // Thousands of small files: on Windows this takes far longer than elsewhere.
  execFileSync("tar", ["-xzf", archivePath, "-C", extractDir], { timeout: 5 * 60_000 });
  const blocked = new Set([".so", ".dylib", ".app", ".deb", ".rpm"]);
  if (process.platform !== "win32") {
    blocked.add(".exe");
    blocked.add(".dll");
  }
  for (const entry of readdirSync(extractDir, { recursive: true, withFileTypes: true })) {
    const relative = path.relative(extractDir, path.join(entry.parentPath, entry.name)).split(path.sep).join("/");
    if (/(?:^|\/)node_modules\/(?:sharp|@img)(?:\/|$)/.test(relative)) throw new Error(`Image optimizer dependency in standalone archive: ${relative}`);
    if (blocked.has(path.extname(entry.name).toLowerCase())) throw new Error(`Host-blocked standalone entry: ${relative}`);
    if (entry.isSymbolicLink()) throw new Error(`Standalone archive contains a symlink: ${relative}`);
  }
  execFileSync(process.execPath, ["-e", "require('playwright').chromium.executablePath()"], { cwd: extractDir });

  for (const entry of scoutScripts) {
    const artifactFile = path.join(extractDir, entry);
    if (!existsSync(artifactFile)) throw new Error(`Missing scout script: ${entry}`);
    const bytes = readFileSync(artifactFile);
    if (bytes.includes(0x0d)) throw new Error(`Packaged Scout helper contains a carriage return: ${entry}`);
    const blob = execFileSync("git", ["show", `HEAD:${entry}`], { cwd: root });
    const expected = createHash("sha256").update(blob).digest("hex");
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (actual !== expected) throw new Error(`Scout script checksum mismatch: ${entry}`);
  }
  if (process.platform !== "win32" && !(statSync(path.join(extractDir, "scripts/snowball-seed-scout/scout.sh")).mode & 0o100)) {
    throw new Error("Packaged scout.sh is missing its executable bit");
  }

  const artifactPackage = JSON.parse(
    readFileSync(path.join(extractDir, "package.json"), "utf8"),
  );
  if (artifactPackage.private !== true || artifactPackage.license !== "UNLICENSED") {
    throw new Error("Runtime package is not marked private and UNLICENSED");
  }
  const license = readFileSync(path.join(extractDir, "LICENSE"), "utf8");
  if (!license.includes("All rights reserved") || license.includes("Apache License")) {
    throw new Error("Runtime artifact does not contain the proprietary license notice");
  }
  const port = await reservePort();
  child = spawn(process.execPath, ["server.js"], {
    cwd: extractDir,
    env: {
      ...process.env,
      CI: "true",
      HOSTNAME: "127.0.0.1",
      PORT: String(port),
      SIGNALS_DATA_DIR: dataDir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => {
    logs = appendLogs(logs, chunk);
  });
  child.stderr.on("data", (chunk) => {
    logs = appendLogs(logs, chunk);
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  await waitForHealthyServer(child, `${baseUrl}/api/health`);
  // The first health response arrives before background boot maintenance completes.
  await waitForBootMaintenance(child, `${baseUrl}/api/health`);
  await checkBundledCli(baseUrl, extractDir);
  const seededTemplates = countWorkflowTemplates(extractDir, path.join(dataDir, "data.db"));
  if (seededTemplates === 0) {
    throw new Error("Boot did not run the instrumentation hook: no workflow templates were seeded");
  }
  if (!(await waitForLog(() => logs, "[scheduler] Disabled")) || logs.includes("[scheduler] Initializing")) {
    throw new Error("Standalone runtime started the in-app scheduler; RealTimeX owns scheduling");
  }
  const guideAsset = await fetch(`${baseUrl}/api/guide/assets/dashboard-overview.png`);
  if (!guideAsset.ok) {
    throw new Error(`Guide asset request failed (${guideAsset.status})`);
  }
  for (const asset of ["android-chrome-192x192.png", "android-chrome-512x512.png", "apple-touch-icon.png", "favicon.ico"]) {
    const image = await fetch(`${baseUrl}/${asset}`);
    if (image.status !== 200 || !image.headers.get("content-type")?.startsWith("image/")) {
      throw new Error(`Static image failed: ${asset} (${image.status})`);
    }
  }
  // The home page RealTimeX opens once /api/health answers.
  for (const page of ["/dashboard", "/dashboard/explore"]) {
    const response = await fetch(`${baseUrl}${page}`);
    if (!response.ok) throw new Error(`Page request failed: ${page} (${response.status})`);
  }

  console.log(
    `OK: ${archivePath} (${entries.length} entries, ${formatBytes(statSync(archivePath).size)})`,
  );
  console.log(
    `OK: extracted runtime booted, ran the instrumentation hook (${seededTemplates} workflow templates seeded, scheduler off), and served the home page and guide assets`,
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  if (logs.trim()) console.error(`Standalone runtime output:\n${logs.trim()}`);
  process.exitCode = 1;
} finally {
  await stopChild(child);
  await removeTempRoot(tempRoot);
}

// Agents run the CLI that health names (run-signals-pp-cli.sh). It must be this archive's own host
// binary and print this release's version; where bash runs the skill launcher, the launcher must
// pick it over npm.
async function checkBundledCli(baseUrl, runtimeDir) {
  const health = await (await fetch(`${baseUrl}/api/health`)).json();
  const expected = path.join(runtimeDir, ...hostCliBinary.split("/"));
  const named = health.cliBinary;
  if (
    !named ||
    typeof named.path !== "string" ||
    !existsSync(named.path) ||
    realpathSync(named.path) !== realpathSync(expected) ||
    named.version !== packageJson.version
  ) {
    throw new Error(
      `Health cliBinary ${JSON.stringify(named)} is not ${expected} at ${packageJson.version}`,
    );
  }
  const version = spawnSync(named.path, ["--version"], { encoding: "utf8", timeout: 30_000 });
  if (version.status !== 0 || version.stdout.trim() !== `signals-pp-cli ${packageJson.version}`) {
    throw new Error(
      `Bundled CLI --version: status ${version.status}, output ${JSON.stringify(version.stdout)} ${version.stderr ?? ""}`,
    );
  }
  if (process.platform === "win32") {
    console.log(`OK: health names the bundled CLI ${named.path} (${packageJson.version})`);
    return;
  }
  // An npx that fails, so only the bundled CLI can answer.
  const fakeNpxDir = path.join(tempRoot, "fake-npx");
  mkdirSync(fakeNpxDir, { recursive: true });
  writeFileSync(path.join(fakeNpxDir, "npx"), "#!/bin/sh\necho 'npx must not run' >&2\nexit 97\n");
  chmodSync(path.join(fakeNpxDir, "npx"), 0o755);
  const launcher = path.join(root, ".claude/skills/realtimex-signals/scripts/run-signals-pp-cli.sh");
  const launched = spawnSync("bash", [launcher, "agent-tools", "list", "--agent"], {
    encoding: "utf8",
    timeout: 60_000,
    env: {
      ...process.env,
      PATH: `${fakeNpxDir}${path.delimiter}${process.env.PATH ?? ""}`,
      SIGNALS_BASE_URL: baseUrl,
    },
  });
  if (launched.status !== 0 || !launched.stdout.includes("query_contacts")) {
    throw new Error(
      `Skill launcher did not run the bundled CLI: status ${launched.status}\n${launched.stdout}\n${launched.stderr}`,
    );
  }
  console.log(`OK: health names the bundled CLI ${named.path} (${packageJson.version}); the skill launcher runs it`);
}

function countWorkflowTemplates(runtimeDir, dbPath) {
  if (!existsSync(dbPath)) return 0;
  // Read through the runtime's own better-sqlite3 in a short-lived process.
  // Loading that native addon in *this* process leaves better_sqlite3.node
  // mapped, and Windows then fails cleanup with EPERM unlink.
  const result = spawnSync(
    process.execPath,
    [
      "-e",
      `const Database = require("better-sqlite3");
const db = new Database(process.argv[1], { readonly: true, fileMustExist: true });
try {
  process.stdout.write(String(db.prepare("SELECT count(*) AS n FROM workflow_templates").get().n));
} finally {
  db.close();
}`,
      dbPath,
    ],
    { cwd: runtimeDir, encoding: "utf8", windowsHide: true },
  );
  if (result.status !== 0) {
    throw new Error(
      `Failed to count seeded templates: ${(result.stderr || result.stdout || "").trim() || `exit ${result.status}`}`,
    );
  }
  const n = Number.parseInt(result.stdout.trim(), 10);
  if (!Number.isFinite(n)) {
    throw new Error(`Failed to count seeded templates: ${JSON.stringify(result.stdout)}`);
  }
  return n;
}

async function removeTempRoot(dir) {
  const attempts = process.platform === "win32" ? 8 : 1;
  let lastError;
  for (let i = 0; i < attempts; i++) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      return;
    } catch (error) {
      lastError = error;
      if (process.platform !== "win32") throw error;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  throw lastError;
}

async function waitForLog(readLogs, needle, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (readLogs().includes(needle)) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return readLogs().includes(needle);
}

function appendLogs(current, chunk) {
  return (current + String(chunk)).slice(-32_000);
}

async function reservePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : null;
  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  if (!port) throw new Error("Failed to reserve a local port");
  return port;
}

async function waitForHealthyServer(server, healthUrl, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (server.exitCode !== null) {
      throw new Error(`Standalone runtime exited before becoming healthy (${server.exitCode})`);
    }
    try {
      const response = await fetch(healthUrl);
      if (response.ok) return;
    } catch {
      // Server is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Standalone runtime did not become healthy at ${healthUrl}`);
}

async function waitForBootMaintenance(server, healthUrl, timeoutMs = 180_000) {
  let lastState = "unknown";
  let lastStep = "unknown";
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (server.exitCode !== null || server.signalCode !== null) {
      throw new Error(`Standalone runtime exited during boot maintenance (${server.exitCode ?? server.signalCode})`);
    }
    try {
      const response = await fetch(healthUrl, { signal: AbortSignal.timeout(5_000) });
      if (response.ok) {
        const maintenance = (await response.json()).bootMaintenance;
        lastState = maintenance?.state ?? lastState;
        lastStep = maintenance?.currentStep ?? lastStep;
        if (maintenance?.state === "done") return;
        if (maintenance?.state === "failed") {
          throw new Error(`Standalone boot maintenance failed at ${maintenance.failedStep ?? maintenance.currentStep ?? "unknown step"}`);
        }
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("Standalone boot maintenance failed")) throw error;
      // A transient health failure can recover while the server is still running.
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Standalone boot maintenance did not finish within ${timeoutMs / 1_000} seconds at ${healthUrl} (last state: ${lastState}, last step: ${lastStep})`);
}

async function stopChild(server) {
  if (!server || server.exitCode !== null) return;
  await new Promise((resolve) => {
    const killTimer = setTimeout(() => {
      if (server.exitCode === null) server.kill("SIGKILL");
      resolve();
    }, 5_000);
    server.once("exit", () => {
      clearTimeout(killTimer);
      resolve();
    });
    server.kill("SIGTERM");
  });
}

function formatBytes(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}
