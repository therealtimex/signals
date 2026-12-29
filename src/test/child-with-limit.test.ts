// eslint-disable-next-line no-restricted-imports -- Node's own functions, to see what they are given
import * as childProcess from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { closeWithLimit, execFileSync, spawnSync } from "../../scripts/lib/child-with-limit.mjs";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawnSync: vi.fn(actual.spawnSync), execFileSync: vi.fn(actual.execFileSync) };
});

const node = process.execPath;
/** Ends with 7 while a program that it started holds its output open for 20 s. */
const LEAVES_ONE_BEHIND = `require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { stdio: "inherit" }).unref(); console.log("done"); process.exitCode = 7;`;
/** Prints on both streams, ignores SIGTERM and never ends. */
const ENDLESS = `process.on("SIGTERM", () => {}); console.log("half of " + "the answer"); console.error("a " + "warning"); setInterval(() => {}, 1000); // ${"x".repeat(1000)}`;

function errorOf(run: () => unknown) {
  try {
    run();
  } catch (error) {
    return error as Error & { status?: number | null };
  }
  throw new Error("the call returned");
}

describe.each([
  ["spawnSync", spawnSync, childProcess.spawnSync],
  ["execFileSync", execFileSync, childProcess.execFileSync],
] as const)("%s with a limit", (_name, run, original) => {
  it("ends a program that never ends, and says what it was given and what it printed", () => {
    const input = `[${"1,".repeat(1000)}1]`;
    const error = errorOf(() => run(node, ["-e", ENDLESS, "an argument"], { input, encoding: "utf8", stdio: "pipe", timeout: 3_000 }));

    expect(error.message).toContain(`${node} was still running after 3 s and was killed.`);
    expect(error.message).toContain(`(${ENDLESS.length} characters) "an argument"`);
    expect(error.message).toContain(`folder: ${process.cwd()}`);
    expect(error.message).toContain('input: "[1,1,');
    expect(error.message).toContain(`(${input.length} characters)`);
    expect(error.message).toContain("stdout:\nhalf of the answer\n");
    expect(error.message).toContain("stderr:\na warning\n");
    expect(error.status).toBeNull();
  });

  it("says when the program had ended and another one held its output open", () => {
    const error = errorOf(() => run(node, ["-e", LEAVES_ONE_BEHIND], { encoding: "utf8", stdio: "pipe", timeout: 3_000 }));

    expect(error.message).toContain(`${node} had ended with exit code 7, but after 3 s another program still held its output open.`);
    expect(error.message).not.toContain("was killed");
    expect(error.message).toContain("stdout:\ndone\n");
    expect(error.status).toBeNull();
  });

  it("has the usual limit when the call names none, and its own otherwise", () => {
    const limit = () => vi.mocked(original).mock.lastCall?.[2]?.timeout;
    run(node, ["-e", ""]);
    expect(limit()).toBe(60_000);
    run(node, ["-e", ""], { timeout: 0 });
    expect(limit()).toBe(60_000);
    run(node, ["-e", ""], { timeout: 90_000 });
    expect(limit()).toBe(90_000);
    run(node, { input: "", timeout: 80_000 });
    expect(limit()).toBe(80_000);
  });
});

describe("closeWithLimit", () => {
  it("ends a program that never ends, also when one that it started holds its output open", async () => {
    const starts = `require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { stdio: "inherit" }); ${ENDLESS}`;
    const child = childProcess.spawn(node, ["-e", starts, "an argument"]);
    const begun = Date.now();
    const error = await closeWithLimit(child, { timeout: 3_000, input: "what it reads" }).catch((reason: Error) => reason);

    expect(Date.now() - begun).toBeLessThan(15_000);
    expect(error).toMatchObject({
      message: expect.stringMatching(/was still running after 3 s and was killed\.\n.* "an argument"\n.*\ninput: "what it reads"\nstdout:\nhalf of the answer\n\nstderr:\na warning\n/),
      status: null,
    });
  });

  it("says when the program had ended and another one held its output open", async () => {
    const error = await closeWithLimit(childProcess.spawn(node, ["-e", LEAVES_ONE_BEHIND]), { timeout: 3_000 }).catch((reason: Error) => reason);

    expect(error).toMatchObject({
      message: expect.stringContaining(`${node} had ended with exit code 7, but after 3 s another program still held its output open.`),
      status: null,
    });
  });

  it("doesn't keep a script waiting for the limit when the program has ended", () => {
    const helper = new URL("../../scripts/lib/child-with-limit.mjs", import.meta.url).href;
    const script = `import { spawn } from "node:child_process"; import { closeWithLimit } from "${helper}"; await closeWithLimit(spawn(process.execPath, ["-e", ""]));`;
    expect(spawnSync(node, ["--input-type=module", "-e", script], { timeout: 20_000 }).status).toBe(0);
  });

  it("gives the exit code of one that ends, and Node's error for one that can't start", async () => {
    await expect(closeWithLimit(childProcess.spawn(node, ["-e", "process.exit(3)"]))).resolves.toBe(3);
    await expect(closeWithLimit(childProcess.spawn("no-such-program-here", []))).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("a program that ends by itself", () => {
  it("is told as Node tells it", () => {
    const failing = ["-e", 'console.log("out"); console.error("err"); process.exit(3)'];
    expect(spawnSync(node, failing, { encoding: "utf8" })).toMatchObject({ status: 3, stdout: "out\n", stderr: "err\n" });
    expect(errorOf(() => execFileSync(node, failing, { encoding: "utf8", stdio: "pipe" }))).toMatchObject({ status: 3, stderr: "err\n" });
    expect(spawnSync("no-such-program-here", []).error).toMatchObject({ code: "ENOENT" });
    expect(errorOf(() => execFileSync("no-such-program-here", []))).toMatchObject({ code: "ENOENT" });
  });
});
