import { acquireServerDataDirLock } from "@/lib/instance/server-lock";

try {
  acquireServerDataDirLock();
  // Repeated registration, including a directory alias, must keep the same owner.
  if (process.env.SERVER_LOCK_ALIAS) {
    process.env.SIGNALS_DATA_DIR = process.env.SERVER_LOCK_ALIAS;
    acquireServerDataDirLock();
  }
  // A separately evaluated helper models dev HMR/server bundle duplication.
  const reloadedPath = "../lib/instance/server-lock.ts?hmr";
  const reloaded = await import(reloadedPath) as typeof import("@/lib/instance/server-lock");
  reloaded.acquireServerDataDirLock();
  process.stdout.write("LOCKED\n");
  if (process.argv[2] === "hold") {
    process.stdin.once("data", () => process.exit(0));
    process.stdin.resume();
  }
} catch (error) {
  process.stderr.write(JSON.stringify({
    code: (error as { code?: string }).code,
    message: error instanceof Error ? error.message : String(error),
  }) + "\n");
  process.exitCode = 1;
}
