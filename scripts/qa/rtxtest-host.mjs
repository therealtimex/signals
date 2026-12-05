import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { RESERVED_PORTS, SlotError } from "./signals-dev-local-app.mjs";

const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
// Ports the canonical hosts and their tools use; an isolated host never owns one.
const reserved = (port) => RESERVED_PORTS.includes(Number(port));

const refusal = (message) => new SlotError("RTXTEST_HOST_UNOWNED", message, {
  next: "Use a running RTXTest-owned isolated worktree; never adopt canonical or packaged RealTimeX.",
});

/** Resolve an explicitly selected test host through RTXTest's ordinary ownership guard. */
export function resolveRtxtestHost({ worktree, runner, readJson = (path) => JSON.parse(readFileSync(path, "utf8")),
  realpath = realpathSync, run = spawnSync, alive = isAlive }) {
  if (!worktree || !runner) throw refusal("--host-worktree and --rtxtest-cli are required together.");
  const root = realpath(worktree);
  const result = run(process.execPath, [resolve(runner), "status"], {
    cwd: root, encoding: "utf8", timeout: 30_000,
    env: { ...process.env, RTXTEST_TARGET: "local", RTXTEST_STRICT_BRANCH: "1" },
  });
  let status;
  try { status = JSON.parse(result.stdout); } catch { throw refusal("RTXTest did not return a valid ownership status."); }
  if (result.status !== 0 || !status.ok || status.host !== "local" ||
      !status.target?.resolved || realpath(status.target.worktree) !== root || status.target.branch_mismatch ||
      status.canonical_dev?.is_main_checkout !== false || realpath(status.canonical_dev.main_checkout) === root ||
      status.dev?.ownership !== "owned" || status.dev.mine !== true || status.dev.cdp_owned !== true ||
      status.dev.electron_renderer_ready !== true) throw refusal("RTXTest has not proved ownership of this exact isolated host.");
  const statePath = join(root, "tmp/dev-runtime/endpoints.json");
  const state = readJson(statePath);
  // A missing or malformed URL is a refusal, never a raw TypeError.
  const cdp = URL.parse(String(status.dev.cdp_url ?? ""));
  const server = URL.parse(String(state.endpoints?.serverUrl ?? ""));
  if (!cdp || !server) throw refusal("The owned runtime handshake does not identify an isolated loopback server.");
  if (state.schemaVersion !== 1 || state.runtime !== "dev:all" || realpath(state.cwd) !== root ||
      !Number.isInteger(state.pid) || state.pid <= 0 || !alive(state.pid) || !state.generation ||
      state.endpoints?.electronDebugUrl !== cdp.origin ||
      cdp.protocol !== "http:" || cdp.hostname !== "127.0.0.1" || !cdp.port || reserved(cdp.port) ||
      cdp.port === server.port ||
      server.protocol !== "http:" || server.hostname !== "127.0.0.1" || !server.port ||
      reserved(server.port) || server.username || server.password ||
      server.pathname !== "/" || server.search || server.hash) throw refusal("The owned runtime handshake does not identify an isolated loopback server.");
  const profile = join(root, "tmp/dev-user-data");
  if (realpath(profile) !== profile) throw refusal("The isolated profile resolves outside the worktree.");
  let user = null;
  try { user = readJson(join(profile, "state/current-user.json")); } catch { /* refused below */ }
  if (!/^[A-Za-z0-9_-]+$/.test(String(user?.userId ?? ""))) throw refusal("The isolated profile has no safe current-user identifier.");
  const dbPath = realpath(join(profile, "users", user.userId, "storage/realtimex.db"));
  if (!dbPath.startsWith(`${realpath(profile)}/`)) throw refusal("The host database escapes the isolated profile.");
  return { baseUrl: `${server.origin}/cli`, serverUrl: server.origin, dbPath, hostWorktree: root, rtxtestCli: resolve(runner),
    runtimeGeneration: state.generation, runtimePid: state.pid, statePath };
}

/** A restart must not silently redirect an in-progress launcher operation. */
export function assertRtxtestHostUnchanged(ctx, alive = isAlive) {
  if (!ctx.hostWorktree) return;
  const state = JSON.parse(readFileSync(ctx.statePath, "utf8"));
  // A runtime that exited can leave its handshake behind while another service
  // takes the port, so the recorded process must still be running.
  if (state.pid !== ctx.runtimePid || !alive(state.pid) || state.generation !== ctx.runtimeGeneration ||
      URL.parse(String(state.endpoints?.serverUrl ?? ""))?.origin !== ctx.serverUrl) throw refusal("The isolated host restarted; rerun the launcher to verify ownership again.");
}

export function assertReceiptHost(receipt, ctx) {
  if (!receipt) return;
  const sameOwnedProfile = ctx.hostWorktree && receipt.dbPath === ctx.dbPath &&
    (!receipt.hostWorktree || receipt.hostWorktree === ctx.hostWorktree);
  if ((receipt.hostWorktree && receipt.hostWorktree !== ctx.hostWorktree) ||
      (receipt.baseUrl !== ctx.baseUrl && !sameOwnedProfile)) {
    throw new SlotError("HOST_MISMATCH", "This Signals checkout belongs to a different host; use its recorded host to stop and remove it first.");
  }
}
