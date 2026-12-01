import { readPersonalityStore, withPersonalityStore } from "@/lib/personality/store";

const mode = process.argv[2];

/** Resolves on the first line the parent writes to stdin: the test's explicit release signal. */
function waitForRelease(): Promise<void> {
  return new Promise((resolve, reject) => {
    process.stdin.setEncoding("utf8");
    process.stdin.once("data", () => resolve());
    process.stdin.once("end", () => reject(new Error("stdin closed before the release signal")));
  });
}

if (mode === "hold") {
  await withPersonalityStore(async (session) => {
    process.stdout.write("locked\n");
    // Held until the parent says so, not for a fixed time: under load the contender can take
    // seconds just to start, and a timed hold could end before it ever tried the lock.
    await waitForRelease();
    session.commit({
      schemaVersion: 1,
      bindings: session.index.bindings,
      proposals: session.index.proposals,
    });
  });
  process.stdout.write("committed\n");
} else if (mode === "contend") {
  try {
    await withPersonalityStore(() => undefined, { timeoutMs: 100 });
    process.stdout.write("unexpected-lock\n");
  } catch (error) {
    process.stdout.write(`${(error as { code?: string }).code ?? "ERROR"}\n`);
  }
} else if (mode === "inspect") {
  process.stdout.write(`${readPersonalityStore().index.generation}\n`);
} else {
  process.exitCode = 2;
}
