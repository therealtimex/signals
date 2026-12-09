/**
 * Start a test server in its own process group and stop the whole group.
 *
 * `npx next start` is a wrapper: the `next-server` that holds the port and the memory is its child.
 * A signal sent to the wrapper alone does not reach that child, which is reparented and keeps
 * running. Signalling the group (`process.kill(-pid, …)`) reaches the wrapper, the server and
 * anything else either of them started.
 *
 * Windows has no process groups; there these fall back to signalling the child itself.
 */
import { spawn } from "node:child_process";

const useGroups = process.platform !== "win32";

/** `spawn`, with the child leading a new process group (`detached`) where groups exist. */
export function spawnInGroup(command, args, options = {}) {
  return spawn(command, args, { ...options, detached: useGroups });
}

/**
 * Sends `signal` to the child's whole process group. Returns false when nothing was left to
 * signal (ESRCH); other errors are thrown.
 */
export function signalGroup(child, signal) {
  if (useGroups && typeof child.pid === "number") {
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch (error) {
      if (error?.code === "ESRCH") return false;
      throw error;
    }
  }
  try {
    return child.kill(signal);
  } catch {
    return false;
  }
}

/** True while any process of the child's group is still running (the child itself on Windows). */
function groupAlive(child) {
  if (useGroups && typeof child.pid === "number") {
    try {
      process.kill(-child.pid, 0);
      return true;
    } catch (error) {
      return error?.code === "EPERM";
    }
  }
  return child.exitCode === null && child.signalCode === null;
}

/**
 * SIGTERM to the group, then SIGKILL to the group if any of it is still running after
 * `timeoutMs`. Resolves once the group is gone or has been sent SIGKILL.
 */
export async function stopGroup(child, timeoutMs = 5000) {
  if (!signalGroup(child, "SIGTERM")) return;
  const deadline = Date.now() + timeoutMs;
  while (groupAlive(child)) {
    if (Date.now() >= deadline) {
      signalGroup(child, "SIGKILL");
      return;
    }
    await new Promise((resolveTick) => setTimeout(resolveTick, 100));
  }
}

/**
 * SIGKILLs the child's group when this process exits, however it exits without being killed
 * outright (normal end, `process.exit`, an uncaught error). Returns a function that removes the
 * hook, for when the group was already stopped.
 */
export function killGroupOnExit(child) {
  const onExit = () => signalGroup(child, "SIGKILL");
  process.once("exit", onExit);
  return () => process.removeListener("exit", onExit);
}
