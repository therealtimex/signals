import "./setup-env";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { join, normalize } from "node:path";
import { afterAll, expect, inject, vi } from "vitest";

const testPath = expect.getState().testPath;
if (testPath && inject("dbFreeUnitFiles")?.includes(normalize(testPath))) {
  const databasePath = join(process.env.SIGNALS_DATA_DIR!, "data.db");
  let attempted = false;
  function rejectSqlite(): never {
    attempted = true;
    throw new Error(`DB-free unit file imported SQLite: ${testPath}`);
  }
  vi.doMock("better-sqlite3", rejectSqlite);
  // CommonJS require bypasses Vitest's module mocks. Catch it before SQLite opens a file.
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "better-sqlite3") rejectSqlite();
      return nextResolve(specifier, context);
    },
  });
  afterAll(() => {
    hooks.deregister();
    expect(attempted || existsSync(databasePath), `DB access in DB-free unit file ${testPath}`).toBe(false);
  });
} else {
  const { startedFromTemplate } = await import("./setup-template-db");
  // A copy of the template has every migration already, and loading the code that migrates takes
  // longer than most files' tests.
  if (!startedFromTemplate) await import("./setup");
}
