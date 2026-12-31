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
 * Whether this answer to a signal says that no process of the group is left. macOS answers EPERM,
 * not ESRCH, as long as the group's dead processes wait for their parent to ask for their result.
 */
function isGone(error) {
  return error?.code === "ESRCH" || (process.platform === "darwin" && error?.code === "EPERM");
}

/**
 * Sends `signal` to the child's whole process group. Returns false when nothing was left to
 * signal; other errors are thrown.
 */
export function signalGroup(child, signal) {
  if (useGroups && typeof child.pid === "number") {
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch (error) {
      if (isGone(error)) return false;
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
      return !isGone(error);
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
 * A synchronous backstop: SIGKILL the group on exit, IPC disconnect or SIGINT/SIGTERM/SIGHUP.
 * Signal handlers are prepended ahead of existing handlers so cleanup happens before exiting. There
 * is no grace period here; normal teardown uses stopGroup. SIGKILL of this process is uncatchable.
 * Returns a function that removes all hooks once the group has been stopped normally.
 */
export function killGroupOnExit(child) {
  // A signal or disconnect can be followed by exit. Never signal the same group twice.
  let sent = false;
  const onExit = () => {
    if (sent) return;
    signalGroup(child, "SIGKILL");
    sent = true;
  };
  const signalHandlers = [
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ].map(([signal, code]) => {
    const onSignal = () => {
      onExit();
      process.exit(code);
    };
    process.prependOnceListener(signal, onSignal);
    return [signal, onSignal];
  });
  process.prependOnceListener("exit", onExit);
  // In a Vitest fork only the runner may have received the signal. Its IPC channel closes
  // while the server's pipes can still keep the fork alive, so waiting for exit is too late.
  process.prependOnceListener("disconnect", onExit);
  return () => {
    process.removeListener("disconnect", onExit);
    process.removeListener("exit", onExit);
    for (const [signal, handler] of signalHandlers) process.removeListener(signal, handler);
  };
}
