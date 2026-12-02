import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { foreignKeyViolations, seedEveryTable } from "@/test/migration-chain";

describe("seedEveryTable", () => {
  it("seeds a NOT NULL self-reference on an INTEGER PRIMARY KEY (rowid) table", () => {
    const sqlite = new Database(":memory:");
    try {
      sqlite.pragma("foreign_keys = ON");
      sqlite.exec(
        'CREATE TABLE "nodes" ("id" INTEGER PRIMARY KEY, "parent_id" INTEGER NOT NULL REFERENCES "nodes"("id"), "name" TEXT NOT NULL)',
      );
      const seeded = seedEveryTable(sqlite);
      expect(seeded.nodes.parent_id).toBe(seeded.nodes.id);
      expect(seeded.nodes.id).not.toBeNull();
      expect(foreignKeyViolations(sqlite)).toEqual([]);
    } finally {
      sqlite.close();
    }
  });
});
