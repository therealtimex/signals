/**
 * `spawnSync` and `execFileSync` of Node with a time limit, for tests, and `closeWithLimit` for a
 * program that a test started with `spawn`.
 *
 * While a test waits in one of these calls, nothing else runs in its process: no limit of the test
 * runner can end a program that never ends. Here the program is killed after CHILD_LIMIT_MS, or
 * after the `timeout` of the call, and the call throws. The error names the program, what it
 * was given, and everything it printed. It also throws when the program has ended by then but another
 * one that it started still holds its output open, and says so. Whatever else happens to a program is
 * told as Node tells it.
 *
 * Only the program itself is killed, not the ones that it started.
 */
import * as childProcess from "node:child_process";

/** Several times the longest ordinary call. A build or a whole test run sets its own. */
export const CHILD_LIMIT_MS = 60_000;

const SHOWN_CHARACTERS = 300;

/** What a program was given can be a whole script, so the error shows its beginning and its length. */
function beginning(value) {
  const text = String(value);
  return text.length > SHOWN_CHARACTERS
    ? `${JSON.stringify(text.slice(0, SHOWN_CHARACTERS))}… (${text.length} characters)`
    : JSON.stringify(text);
}

function printed(name, output) {
  return output === null || output === undefined ? `${name}: not kept by this call` : `${name}:\n${output}`;
}

/** `status` and `signal` are those of a program that had ended by itself before the limit. */
function limitError(command, args, options, { status, signal, stdout, stderr }) {
  const seconds = options.timeout / 1000;
  const end = status !== null ? `exit code ${status}` : signal && signal !== options.killSignal ? signal : null;
  const lines = [
    end
      ? `${command} had ended with ${end}, but after ${seconds} s another program still held its output open.`
      : `${command} was still running after ${seconds} s and was killed.`,
    `arguments: ${args.map(beginning).join(" ") || "none"}`,
    `folder: ${options.cwd ?? process.cwd()}`,
    `input: ${options.input === undefined ? "none" : beginning(options.input)}`,
    printed("stdout", stdout),
    printed("stderr", stderr),
  ];
  return Object.assign(new Error(lines.join("\n")), { code: "ETIMEDOUT", status: null, stdout, stderr });
}

/** The call as Node takes it, with a limit. SIGKILL, because a program can ignore SIGTERM. */
function withLimit(args, options) {
  const given = Array.isArray(args) ? args : [];
  const own = (Array.isArray(args) ? options : (args ?? options)) ?? {};
  return [given, { killSignal: "SIGKILL", ...own, timeout: own.timeout || CHILD_LIMIT_MS }];
}

/** @type {typeof childProcess.spawnSync} */
export const spawnSync = (command, args, options) => {
  const [given, limited] = withLimit(args, options);
  const result = childProcess.spawnSync(command, given, limited);
  if (result.error?.code === "ETIMEDOUT") throw limitError(command, given, limited, result);
  return result;
};

/** @type {typeof childProcess.execFileSync} */
export const execFileSync = (command, args, options) => {
  const [given, limited] = withLimit(args, options);
  try {
    return childProcess.execFileSync(command, given, limited);
  } catch (error) {
    throw error?.code === "ETIMEDOUT" ? limitError(command, given, limited, error) : error;
  }
};

/**
 * Waits until a program from `spawn` has ended and its output is complete. Gives its exit code. Call
 * it in the same turn as `spawn`. `input` and `cwd` are only for the error.
 *
 * @param {childProcess.ChildProcess} child
 * @param {{ timeout?: number, input?: string, cwd?: string }} [options]
 * @returns {Promise<number | null>}
 */
export async function closeWithLimit(child, options = {}) {
  const [, limited] = withLimit([], options);
  const output = { stdout: "", stderr: "" };
  child.stdout?.on("data", (chunk) => (output.stdout += chunk));
  child.stderr?.on("data", (chunk) => (output.stderr += chunk));
  let atLimit = null;
  const timer = setTimeout(() => {
    atLimit = { status: child.exitCode, signal: child.signalCode };
    child.kill("SIGKILL");
    // A program that it started can hold its output open, and then "close" doesn't come.
    child.stdout?.destroy();
    child.stderr?.destroy();
  }, limited.timeout);
  try {
    const code = await new Promise((resolve, reject) => {
      child.once("close", resolve);
      child.once("error", reject);
    });
    if (atLimit) throw limitError(child.spawnfile, child.spawnargs.slice(1), limited, { ...atLimit, ...output });
    return code;
  } finally {
    clearTimeout(timer);
  }
}
