import "./setup-env";
import { existsSync } from "node:fs";
import { join, normalize } from "node:path";
import { afterAll, expect, inject, vi } from "vitest";

const testPath = expect.getState().testPath;
if (testPath && inject("dbFreeUnitFiles")?.includes(normalize(testPath))) {
  const databasePath = join(process.env.SIGNALS_DATA_DIR!, "data.db");
  let attempted = false;
  vi.doMock("better-sqlite3", () => {
    attempted = true;
    throw new Error(`DB-free unit file imported SQLite: ${testPath}`);
  });
  afterAll(() => {
    expect(attempted || existsSync(databasePath), `DB access in DB-free unit file ${testPath}`).toBe(false);
  });
} else {
  await import("./setup-template-db");
  await import("./setup");
}
