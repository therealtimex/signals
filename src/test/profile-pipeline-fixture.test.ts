import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db, sqlite } from "@/lib/db/client";
import { countProfilePipelineBacklog } from "@/lib/db/queries/profile-pipeline-backlog";
import { contacts } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";
import {
  databaseFingerprint,
  seedCachedAvatar,
  seedSharedPersona,
  useSharedProfilePipelineFixture,
} from "@/test/profile-pipeline-fixture";

// The shared fixture (#684) must give every test the database a fresh build gave it: what one test
// changes is gone in the next. These tests run in order and depend on it.
describe.sequential("shared profile-pipeline fixture", () => {
  const shared = useSharedProfilePipelineFixture();

  it("starts from the full fixture", () => {
    expect(countProfilePipelineBacklog()).toBe(300);
  });

  it("lets a test clear backlog contacts and rename one", () => {
    const [first, ...rest] = shared.fixture().backlog;
    for (const contact of rest.slice(0, 4)) {
      seedCachedAvatar(contact.id);
      seedSharedPersona(contact.id);
    }
    db.update(contacts).set({ name: "Changed by a test" }).where(eq(contacts.id, first!.id)).run();
    expect(countProfilePipelineBacklog()).toBe(296);
  });

  it("does not see the previous test's changes", () => {
    expect(countProfilePipelineBacklog()).toBe(300);
    const first = shared.fixture().backlog[0]!;
    expect(db.select().from(contacts).where(eq(contacts.id, first.id)).get()?.name).not.toBe(
      "Changed by a test",
    );
  });

  it("lets a test empty the core tables", () => {
    resetCoreTables();
    expect(countProfilePipelineBacklog()).toBe(0);
  });

  it("gets the full fixture back after the core tables were emptied", () => {
    expect(countProfilePipelineBacklog()).toBe(300);
  });

  it("fingerprints every row, so a changed row is detected", () => {
    const before = databaseFingerprint();
    sqlite.exec("SAVEPOINT fingerprint_probe");
    db.update(contacts)
      .set({ name: "Fingerprint probe" })
      .where(eq(contacts.id, shared.fixture().profiled[0]!.id))
      .run();
    expect(databaseFingerprint()).not.toBe(before);
    sqlite.exec("ROLLBACK TO fingerprint_probe");
    sqlite.exec("RELEASE fingerprint_probe");
    expect(databaseFingerprint()).toBe(before);
  });
});
