// #562: an approval or withdrawal of another process can't get lost between the read and the write of a
// launch. A second connection stands for the other process: it tries to write right after the read.
import Database from "better-sqlite3";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { db, dbPath } from "@/lib/db/client";
import { createContentItem } from "@/lib/db/queries/content";
import { getLaunchById } from "@/lib/db/queries/launches";
import { resetCoreTables } from "@/test/db";

const hook = vi.hoisted(() => ({ afterRead: null as null | (() => void) }));

// Both writers look up the content item of a source after they read the launch and before they write.
vi.mock("@/lib/db/queries/content", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/db/queries/content")>();
  return { ...original, getContentItem: (id: string) => { hook.afterRead?.(); return original.getContentItem(id); } };
});

const approval = { by: "user", at: 1, evidence: { kind: "thread_message", workspaceSlug: "w", threadSlug: "t", note: "yes" } };

/** Lets the other connection write to the launch once, and says what happened to it. */
function otherProcessWrites(launchId: string): string[] {
  const outcomes: string[] = [];
  hook.afterRead = () => {
    hook.afterRead = null;
    const other = new Database(dbPath, { timeout: 0 });
    try {
      other.prepare("UPDATE launches SET name = 'Other process' WHERE id = ?").run(launchId);
      outcomes.push("written");
    } catch (error) {
      outcomes.push((error as Error).message);
    } finally {
      other.close();
    }
  };
  return outcomes;
}

describe("the write lock of a launch (#562)", () => {
  beforeEach(() => { hook.afterRead = null; resetCoreTables(); });

  async function launch() {
    const item = createContentItem({ body: "Mail", contentType: "email", status: "imported", origin: "imported", direction: "inbound" } as Parameters<typeof createContentItem>[0]);
    const source = { id: "src_mail0001", kind: "content_item", contentItemId: item.id, sensitivity: { level: "private", reason: "user_marked" } };
    const { id } = await invokeAgentTool("upsert_launch", { name: "L", metadata: { writing: { schemaVersion: 1, sources: [source] } } }) as { id: string };
    return { id, source };
  }

  it("is held by upsert_launch from its read to its write", async () => {
    expect(db).toBeDefined();
    const { id, source } = await launch();
    const outcomes = otherProcessWrites(id);
    await invokeAgentTool("upsert_launch", { id, name: "Mine", metadata: { writing: { sources: [source] } } });
    expect(outcomes).toEqual(["database is locked"]);
    expect(getLaunchById(id)!.name).toBe("Mine");
  });

  it("is held by approve_launch_evidence from its read to its write", async () => {
    const { id } = await launch();
    const { launch: shown } = await invokeAgentTool("get_writing_context", { launchId: id }) as { launch: { writing: { evidenceRevision: string } } };
    for (const input of [
      { evidenceRevision: shown.writing.evidenceRevision, context: { sourceIds: ["src_mail0001"], approval } },
    ]) {
      const outcomes = otherProcessWrites(id);
      expect(await invokeAgentTool("approve_launch_evidence", { launchId: id, ...input })).toMatchObject({ changed: true });
      expect(outcomes).toEqual(["database is locked"]);
    }
  });
});
