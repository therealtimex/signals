import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, realpathSync, chmodSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { assertReceiptHost, assertRtxtestHostUnchanged, resolveRtxtestHost } from "./rtxtest-host.mjs";
import { devAppEnv } from "./signals-dev-local-app.mjs";
import { spawnSync } from "../lib/child-with-limit.mjs";

// Resolve the launcher and its checkout from this file, so the test passes from any working directory.
const launcher = join(dirname(fileURLToPath(import.meta.url)), "qa-local-app.mjs");
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../..");

test("isolated host requires live RTXTest ownership and binds database, port and generation", () => {
  const fixture = realpathSync(mkdtempSync(join(tmpdir(), "signals-rtxtest-host-")));
  // Workspace worktrees can live below the packaged user's working-data directory.
  const worktree = join(fixture, "app/users/test/working-data/worktree");
  const main = join(fixture, "main");
  const storage = join(worktree, "tmp/dev-user-data/users/fixture/storage");
  const statePath = join(worktree, "tmp/dev-runtime/endpoints.json");
  mkdirSync(storage, { recursive: true });
  mkdirSync(main);
  mkdirSync(join(worktree, "tmp/dev-runtime"));
  mkdirSync(join(worktree, "tmp/dev-user-data/state"));
  writeFileSync(join(storage, "realtimex.db"), "");
  writeFileSync(join(worktree, "tmp/dev-user-data/state/current-user.json"), JSON.stringify({ userId: "fixture" }));
  const state = { schemaVersion: 1, runtime: "dev:all", cwd: worktree, pid: 123, generation: "fixture-generation",
    endpoints: { serverUrl: "http://127.0.0.1:58411", electronDebugUrl: "http://127.0.0.1:58412" } };
  const save = () => writeFileSync(statePath, JSON.stringify(state));
  save();
  const status = { ok: true, host: "local", target: { resolved: true, worktree, branch_mismatch: null },
    canonical_dev: { is_main_checkout: false, main_checkout: main },
    dev: { ownership: "owned", mine: true, cdp_owned: true, electron_renderer_ready: true, cdp_url: state.endpoints.electronDebugUrl } };
  const options = { worktree, runner: join(fixture, "rtxtest"), alive: (pid) => pid === 123,
    run: (_node, args, opts) => {
      assert.deepEqual(args, [join(fixture, "rtxtest"), "status"]);
      assert.equal(opts.cwd, worktree);
      assert.equal(opts.env.RTXTEST_TARGET, "local");
      assert.equal(opts.env.RTXTEST_STRICT_BRANCH, "1");
      return { status: 0, stdout: JSON.stringify(status) };
    } };
  const refused = (fn) => assert.throws(fn, (e) => e.errorCode === "RTXTEST_HOST_UNOWNED");
  try {
    const ctx = resolveRtxtestHost(options);
    assert.equal(ctx.baseUrl, `${state.endpoints.serverUrl}/cli`);
    assert.equal(ctx.dbPath, join(storage, "realtimex.db"));
    assert.equal(ctx.runtimeGeneration, "fixture-generation");
    const fixtureAlive = options.alive;
    assertRtxtestHostUnchanged(ctx, fixtureAlive);
    // A runtime that exited is refused even when its handshake file is unchanged.
    refused(() => assertRtxtestHostUnchanged(ctx, () => false));
    assertReceiptHost({ baseUrl: ctx.baseUrl }, ctx);
    const stoppedReceipt = { baseUrl: "http://127.0.0.1:58401/cli", dbPath: ctx.dbPath, hostWorktree: ctx.hostWorktree };
    assertReceiptHost(stoppedReceipt, ctx); // cleanup after a verified restart remains possible
    assert.throws(() => assertReceiptHost(stoppedReceipt, { ...ctx, hostWorktree: main }), (e) => e.errorCode === "HOST_MISMATCH");
    assert.throws(() => assertReceiptHost({ baseUrl: "http://127.0.0.1:3101" }, ctx), (e) => e.errorCode === "HOST_MISMATCH");
    refused(() => resolveRtxtestHost({ ...options, runner: "" }));
    refused(() => resolveRtxtestHost({ ...options, alive: () => false }));
    for (const [object, key, value] of [[status.dev, "ownership", "reachable_unowned"], [status.dev, "mine", false],
      [status.dev, "cdp_owned", false], [status.dev, "electron_renderer_ready", false],
      [status.target, "branch_mismatch", {}], [status.canonical_dev, "is_main_checkout", true],
      [status.target, "worktree", main], [status, "ok", false], [status.target, "resolved", false],
      [status.canonical_dev, "main_checkout", worktree]]) {
      const prior = object[key]; object[key] = value;
      refused(() => resolveRtxtestHost(options)); object[key] = prior;
    }
    for (const url of ["http://127.0.0.1:3000", "http://127.0.0.1:9888", "http://127.0.0.1:3101", "http://127.0.0.1:3001", "http://127.0.0.1:3010", "https://outside.invalid", "http://127.0.0.1:58411/api"]) {
      state.endpoints.serverUrl = url; save(); refused(() => resolveRtxtestHost(options));
    }
    // A malformed URL or a non-positive pid is a refusal, not a TypeError or a process-group probe.
    for (const url of [undefined, "not a url"]) {
      state.endpoints.serverUrl = url; save(); refused(() => resolveRtxtestHost(options));
    }
    state.endpoints.serverUrl = ctx.serverUrl;
    // The CDP endpoint may not use a reserved canonical port either.
    const priorDebug = state.endpoints.electronDebugUrl, priorCdpUrl = status.dev.cdp_url;
    state.endpoints.electronDebugUrl = status.dev.cdp_url = "http://127.0.0.1:9888"; save();
    refused(() => resolveRtxtestHost(options));
    state.endpoints.electronDebugUrl = priorDebug; status.dev.cdp_url = priorCdpUrl; save();
    // A missing, malformed or null current-user record is a refusal, not a TypeError.
    const userPath = join(worktree, "tmp/dev-user-data/state/current-user.json");
    for (const body of ["{not json", "null"]) {
      writeFileSync(userPath, body); refused(() => resolveRtxtestHost(options));
    }
    rmSync(userPath); refused(() => resolveRtxtestHost(options));
    writeFileSync(userPath, JSON.stringify({ userId: "fixture" }));
    const priorCdp = status.dev.cdp_url; status.dev.cdp_url = undefined; save();
    refused(() => resolveRtxtestHost(options)); status.dev.cdp_url = priorCdp;
    for (const pid of [0, -123]) {
      state.pid = pid; save(); refused(() => resolveRtxtestHost({ ...options, alive: () => true }));
    }
    state.pid = 123;
    // A trailing slash on the same server is the same host, at resolve time and after it.
    state.endpoints.serverUrl = `${ctx.serverUrl}/`; save();
    assert.equal(resolveRtxtestHost(options).serverUrl, ctx.serverUrl);
    assertRtxtestHostUnchanged(ctx, fixtureAlive);
    state.endpoints.serverUrl = ctx.serverUrl; state.generation = "new-generation"; save();
    refused(() => assertRtxtestHostUnchanged(ctx, fixtureAlive));
    state.generation = ctx.runtimeGeneration; save();
    // A copied or symlinked database must not redirect this host into another profile.
    rmSync(join(storage, "realtimex.db"));
    writeFileSync(join(main, "real.db"), "");
    symlinkSync(join(main, "real.db"), join(storage, "realtimex.db"));
    refused(() => resolveRtxtestHost(options));
    // Exercise the real CLI parser: valued options must never fall back to canonical Dev.
    const runnerPath = join(fixture, "runner.mjs");
    status.dev.ownership = "reachable_unowned";
    writeFileSync(runnerPath, `console.log(${JSON.stringify(JSON.stringify(status))});`);
    const cli = spawnSync(process.execPath, [launcher, "status", "--host-worktree", worktree,
      "--rtxtest-cli", runnerPath, "--cli", join(fixture, "must-not-call-CLI")], {
      cwd: repoRoot, encoding: "utf8", env: { ...process.env, SIGNALS_DEV_ROOT: join(fixture, "slots") },
    });
    assert.equal(cli.status, 1);
    assert.equal(JSON.parse(cli.stdout).errorCode, "RTXTEST_HOST_UNOWNED");
    rmSync(join(storage, "realtimex.db")); writeFileSync(join(storage, "realtimex.db"), "");
    status.dev.ownership = "owned";
    state.pid = process.pid; save();
    writeFileSync(runnerPath, `console.log(${JSON.stringify(JSON.stringify(status))});`);
    const cliPath = join(fixture, "fixture-cli");
    const received = join(fixture, "received-url");
    writeFileSync(cliPath, `#!${process.execPath}\nimport fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(received)}, process.env.REALTIMEX_BASE_URL); console.log('{"apps":[]}');`);
    chmodSync(cliPath, 0o755);
    const routed = spawnSync(process.execPath, [launcher, "status", "--host-worktree", worktree,
      "--rtxtest-cli", runnerPath, "--cli", cliPath], {
      cwd: repoRoot, encoding: "utf8", env: { ...process.env, SIGNALS_DEV_ROOT: join(fixture, "slots") },
    });
    assert.notEqual(JSON.parse(routed.stdout).errorCode, "RTXTEST_HOST_UNOWNED", routed.stdout);
    assert.equal(readFileSync(received, "utf8"), ctx.baseUrl);
    // A failure on the isolated host names that host, not the canonical Dev host.
    const refusedCli = join(fixture, "refused-cli");
    writeFileSync(refusedCli, `#!${process.execPath}\nconsole.error('dial tcp 127.0.0.1: connect: connection refused'); process.exit(1);`);
    chmodSync(refusedCli, 0o755);
    const unreachable = spawnSync(process.execPath, [launcher, "status", "--host-worktree", worktree,
      "--rtxtest-cli", runnerPath, "--cli", refusedCli], {
      cwd: repoRoot, encoding: "utf8", env: { ...process.env, SIGNALS_DEV_ROOT: join(fixture, "slots") },
    });
    const report = JSON.parse(unreachable.stdout);
    assert.equal(report.errorCode, "HOST_UNREACHABLE", unreachable.stdout);
    assert.match(report.error ?? report.message ?? unreachable.stdout, new RegExp(ctx.serverUrl.replace(/[.:/]/g, "\\$&")));
    assert.doesNotMatch(unreachable.stdout, /127\.0\.0\.1:3101|yarn dev:all/);
    // An isolated run never falls back to the canonical Dev host's recorded wrapper.
    const recordedCli = join(fixture, "recorded-cli");
    const recordedCalled = join(fixture, "recorded-called");
    writeFileSync(recordedCli, `#!${process.execPath}\nimport fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(recordedCalled)}, "called"); console.log('{"apps":[]}');`);
    chmodSync(recordedCli, 0o755);
    mkdirSync(join(fixture, "slots/.launcher"), { recursive: true });
    writeFileSync(join(fixture, "slots/.launcher/host.json"), JSON.stringify({ baseUrl: "http://127.0.0.1:3101/cli", cli: recordedCli }));
    rmSync(received);
    const defaultCli = spawnSync(process.execPath, [launcher, "status", "--host-worktree", worktree, "--rtxtest-cli", runnerPath], {
      cwd: repoRoot, encoding: "utf8", env: { ...process.env, SIGNALS_DEV_ROOT: join(fixture, "slots"), REALTIMEX_PP_CLI: cliPath },
    });
    assert.notEqual(JSON.parse(defaultCli.stdout).errorCode, "RTXTEST_HOST_UNOWNED", defaultCli.stdout);
    assert.equal(existsSync(recordedCalled), false, "the recorded canonical wrapper must not be called");
    assert.equal(readFileSync(received, "utf8"), ctx.baseUrl);
    assert.equal(devAppEnv({ slot: "fixture", worktree, port: 3344, dataDir: storage, baseUrl: ctx.baseUrl }).REALTIMEX_BASE_URL, ctx.baseUrl);
  } finally { rmSync(fixture, { recursive: true, force: true }); }
});
