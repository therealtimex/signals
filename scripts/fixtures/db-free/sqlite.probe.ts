import { rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { expect, it } from "vitest";

it("opens an empty application database and removes the evidence from disk", async () => {
  const Database = process.env.PROBE_LOADER === "cjs"
    ? createRequire(import.meta.url)("better-sqlite3")
    : (await import("better-sqlite3")).default;
  const file = join(process.env.SIGNALS_DATA_DIR!, "data.db");
  const db = new Database(file);
  try {
    expect(db.prepare("SELECT name FROM sqlite_master").all()).toEqual([]);
  } finally {
    db.close();
    rmSync(file);
  }
});
