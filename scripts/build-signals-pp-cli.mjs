#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { patchSignalsCliSource } from "../tools/signals-pp-cli/patch/patchSignalsCliSource.mjs";
import {
  GOPROXY_FALLBACK_DIR,
  GoProxyReadError,
  composeGoProxy,
  readConfiguredGoProxy,
} from "./lib/goproxy-fallback.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const CLI_NAME = "signals-pp-cli";
const OPENAPI_PATH = path.join(ROOT, "openapi", "agent-tools.json");
const TOOLS_ROOT = path.join(ROOT, "tools", "signals-pp-cli");
const SOURCE_DIR = path.join(TOOLS_ROOT, "source");
const TRANSCENDENCE_DIR = path.join(TOOLS_ROOT, "transcendence");
const BIN_ROOT = path.join(TOOLS_ROOT, "bin");
const CLI_PRINTING_PRESS_PACKAGE =
  "github.com/mvanhorn/cli-printing-press/v4/cmd/cli-printing-press@v4.20.1";
// go1.26.9 fixes GO-2026-6603…6617 (net/http, crypto/tls, mime/multipart), which the
// generator's govulncheck step reports as reachable from the CLI. go1.26.10 fixes
// GO-2026-6809 (crypto/x509) and go1.26.11 fixes GO-2026-6859 (net/http HTTP/1 server
// crash: MaxBytesReader header race); govulncheck reports both as reachable at go1.26.9.
const MIN_GO_TOOLCHAIN = "go1.26.11";

if (!process.env.GOTOOLCHAIN) {
  process.env.GOTOOLCHAIN = `${MIN_GO_TOOLCHAIN}+auto`;
}

// The generator's dependency github.com/enetx/http3@v1.0.7 vanished from GitHub, and
// proxy.golang.org lists it but answers 404 for its files. The committed fallback proxy
// serves it after that 404, and the checksum database still verifies the zip. The base is
// the caller's GOPROXY, from the environment or `go env -w`. That read runs the installed go
// with GOTOOLCHAIN=local, so it never downloads a toolchain; the switch to MIN_GO_TOOLCHAIN
// happens on the next go command, through the composed GOPROXY. Set on process.env, not per
// call, so it reaches every later go command: the toolchain switch, the generator install,
// and the go mod tidy / vet / build / govulncheck the generator runs.
// If that setting can't be read, stop: guessing would turn a `go env -w GOPROXY=off` into
// proxy.golang.org and let modules download.
let configuredGoProxy;
try {
  configuredGoProxy = readConfiguredGoProxy();
} catch (error) {
  if (!(error instanceof GoProxyReadError)) throw error;
  console.error(`[signals-pp-cli] ${error.message}`);
  process.exit(1);
}
process.env.GOPROXY = composeGoProxy({
  existing: configuredGoProxy,
  fallbackDir: GOPROXY_FALLBACK_DIR,
});
console.log(`[signals-pp-cli] GOPROXY=${process.env.GOPROXY}`);

function run(command, args, options = {}) {
  const printable = [command, ...args].join(" ");
  console.log(`$ ${printable}`);
  const result = spawnSync(command, args, {
    stdio: "inherit",
    shell: false,
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Command failed (${result.status}): ${printable}`);
  }
}

function commandOutput(command, args = [], options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    shell: false,
    ...options,
  });
  if (result.error || result.status !== 0) return "";
  return String(result.stdout || "").trim();
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function ensureGo() {
  if (commandOutput("go", ["version"])) return;
  throw new Error("Go is required to build signals-pp-cli");
}

function ensureCliPrintingPress() {
  const goBin = process.env.GOBIN || path.join(os.homedir(), "go", "bin");
  if (!String(process.env.PATH || "").split(path.delimiter).includes(goBin)) {
    process.env.PATH = `${goBin}${path.delimiter}${process.env.PATH || ""}`;
  }
  const pinnedVersion = CLI_PRINTING_PRESS_PACKAGE.split("@").pop();
  const installedVersion = commandOutput("cli-printing-press", ["--version"])
    .split(" ")
    .pop();
  if (commandOutput("which", ["cli-printing-press"]) && installedVersion === pinnedVersion) {
    return;
  }
  run("go", ["install", CLI_PRINTING_PRESS_PACKAGE], {
    env: { ...process.env, GOBIN: goBin },
  });
}

function goTarget() {
  const platform = process.platform === "win32" ? "win32" : process.platform;
  const cpu = process.arch === "x64" ? "x64" : process.arch;
  return {
    goos: platform === "win32" ? "windows" : platform,
    goarch: cpu === "x64" ? "amd64" : cpu,
    npmOs: platform,
    npmCpu: cpu,
  };
}

function copyTranscendence() {
  const destDir = path.join(SOURCE_DIR, "internal", "cli");
  for (const entry of fs.readdirSync(TRANSCENDENCE_DIR)) {
    if (!entry.endsWith(".go")) continue;
    fs.copyFileSync(
      path.join(TRANSCENDENCE_DIR, entry),
      path.join(destDir, entry)
    );
  }
}

/**
 * The launcher is emitted as `.cjs`, not `.js`, on purpose. Its body is
 * CommonJS, and this package declares `"type": "module"` — so a `.js` file
 * would be parsed as ESM and die on `require`. The explicit extension is also
 * what makes it correct inside the packaged plugin, which ships no
 * package.json: `.cjs` never depends on Node's module-syntax detection.
 * Same reason `skills/signals-publish/scripts/x-publish.cjs` carries it.
 */
function writePlatformShim(targetDir) {
  const shimPath = path.join(targetDir, `${CLI_NAME}.cjs`);
  // `bin/` is gitignored and never cleaned between builds, so any checkout that
  // built before the rename keeps a stale signals-pp-cli.js beside the new file.
  // Left there, `cp -R bin/` drags it into the plugin zip and the artifact guard
  // in test-standalone-artifact.mjs rejects the release. rmSync with force is a
  // no-op when the path is absent.
  fs.rmSync(path.join(targetDir, `${CLI_NAME}.js`), { force: true });
  fs.writeFileSync(
    shimPath,
    `#!/usr/bin/env node
const { spawnSync } = require("child_process");
const path = require("path");
const fs = require("fs");
const arch = process.arch === "x64" ? "x64" : process.arch;
const platform = process.platform === "win32" ? "win32" : process.platform;
const binaryName = process.platform === "win32" ? "${CLI_NAME}.exe" : "${CLI_NAME}";
const candidates = [
  path.join(__dirname, platform + "-" + arch, binaryName),
  path.join(__dirname, binaryName),
];
const binaryPath = candidates.find((candidate) => fs.existsSync(candidate));
if (!binaryPath) {
  console.error("signals-pp-cli binary not found for " + platform + "-" + arch);
  process.exit(1);
}
const result = spawnSync(binaryPath, process.argv.slice(2), { stdio: "inherit" });
if (result.error) {
  console.error(result.error.message);
  process.exit(1);
}
process.exit(result.status == null ? 1 : result.status);
`
  );
  fs.chmodSync(shimPath, 0o755);
}

function buildBinary(target) {
  const binaryName = target.goos === "windows" ? `${CLI_NAME}.exe` : CLI_NAME;
  const outDir = path.join(BIN_ROOT, `${target.npmOs}-${target.npmCpu}`);
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, binaryName);
  run(
    "go",
    [
      "build",
      "-ldflags",
      `-X signals-pp-cli/internal/cli.version=${readJson(path.join(ROOT, "package.json")).version}`,
      "-o",
      outPath,
      `./cmd/${CLI_NAME}`,
    ],
    {
      cwd: SOURCE_DIR,
      env: {
        ...process.env,
        GOOS: target.goos,
        GOARCH: target.goarch,
        CGO_ENABLED: "0",
        GOCACHE:
          process.env.GOCACHE || path.join(os.tmpdir(), "signals-pp-cli-go-build-cache"),
      },
    }
  );
  if (target.goos !== "windows") fs.chmodSync(outPath, 0o755);
  return outPath;
}

const CROSS_TARGETS = [
  { goos: "darwin", goarch: "arm64", npmOs: "darwin", npmCpu: "arm64" },
  { goos: "darwin", goarch: "amd64", npmOs: "darwin", npmCpu: "x64" },
  { goos: "linux", goarch: "arm64", npmOs: "linux", npmCpu: "arm64" },
  { goos: "linux", goarch: "amd64", npmOs: "linux", npmCpu: "x64" },
];

function main() {
  const version = String(readJson(path.join(ROOT, "package.json")).version || "").trim();
  if (!version) throw new Error("package.json version missing");

  if (!fs.existsSync(OPENAPI_PATH)) {
    run("node", [path.join(ROOT, "scripts", "generate-agent-tools-openapi.mjs")], {
      cwd: ROOT,
    });
  }

  ensureGo();
  ensureCliPrintingPress();

  fs.rmSync(SOURCE_DIR, { recursive: true, force: true });
  run("cli-printing-press", [
    "generate",
    "--spec",
    OPENAPI_PATH,
    "--name",
    CLI_NAME,
    "--output",
    SOURCE_DIR,
    "--force",
  ]);

  patchSignalsCliSource(SOURCE_DIR, version);
  copyTranscendence();

  const targets =
    process.env.SIGNALS_PP_CLI_CROSS_COMPILE === "1"
      ? CROSS_TARGETS
      : [goTarget()];
  for (const target of targets) {
    buildBinary(target);
  }

  fs.mkdirSync(BIN_ROOT, { recursive: true });
  writePlatformShim(BIN_ROOT);

  console.log(
    `[signals-pp-cli] built ${CLI_NAME} ${version} for ${targets
      .map((target) => `${target.npmOs}/${target.npmCpu}`)
      .join(", ")}`
  );
}

main();
