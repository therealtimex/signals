import { beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/agent-tools/invoke/route";
import { upsertNiche } from "@/lib/db/queries/niches";
import { createWorkflowRun } from "@/lib/db/queries/workflows";
import { resetCoreTables } from "@/test/db";

// #583.3: a filter on query_workflows / query_niches either narrows the answer or is refused. It is
// never dropped silently, which used to return every row (918 runs) as if it had matched.

async function invoke(tool: string, input: object) {
  const response = await POST(
    new NextRequest("http://localhost/api/agent-tools/invoke", {
      method: "POST",
      headers: { "Content-Type": "application/json", Host: "localhost" },
      body: JSON.stringify({ tool, input }),
    }),
  );
  return { status: response.status, body: await response.json() };
}

async function ok(tool: string, input: object) {
  const { status, body } = await invoke(tool, input);
  expect(status, `${tool}: ${JSON.stringify(body)}`).toBe(200);
  return body.result;
}

describe("agent-tool query filters (#583)", () => {
  beforeEach(() => resetCoreTables());

  describe("query_workflows", () => {
    function runs() {
      return [
        createWorkflowRun({ workflowType: "enrich", status: "completed", trigger: "template" }),
        createWorkflowRun({ workflowType: "enrich", status: "failed", trigger: "template" }),
        createWorkflowRun({ workflowType: "agent", status: "completed", trigger: "template" }),
      ];
    }

    it("returns only the run named by runId", async () => {
      const [, wanted] = runs();

      const result = await ok("query_workflows", { runId: wanted.id });

      expect(result.total).toBe(1);
      expect(result.runs).toEqual([expect.objectContaining({ id: wanted.id, status: "failed" })]);
    });

    it("returns nothing for an unknown runId, and applies the other filters with it", async () => {
      const [completed] = runs();

      await expect(ok("query_workflows", { runId: "run-does-not-exist" })).resolves.toMatchObject({
        total: 0,
        runs: [],
      });
      await expect(
        ok("query_workflows", { runId: completed.id, status: "failed" }),
      ).resolves.toMatchObject({ total: 0, runs: [] });
    });

    it("still lists every run without filters", async () => {
      runs();
      await expect(ok("query_workflows", {})).resolves.toMatchObject({ total: 3 });
    });

    it("rejects an unknown filter instead of ignoring it", async () => {
      runs();

      const { status, body } = await invoke("query_workflows", { templateName: "Contact Web Research" });

      expect(status).toBe(400);
      expect(body).toMatchObject({ success: false, code: "VALIDATION_ERROR" });
      expect(JSON.stringify(body.details)).toContain("templateName");
    });
  });

  describe("query_niches", () => {
    function niches() {
      return {
        fintech: upsertNiche({ name: "FinTech Vietnam", scope: "shared" }),
        event: upsertNiche({ name: "Event 2026 guests", scope: "shared" }),
      };
    }

    it("filters search by name, case-insensitively", async () => {
      const { fintech } = niches();

      const result = await ok("query_niches", { search: "fintech" });

      expect(result.total).toBe(1);
      expect(result.niches).toEqual([expect.objectContaining({ id: fintech.id })]);
    });

    it("filters search by the slug a caller may know the niche by", async () => {
      const { event } = niches();
      expect(event.slug).toContain("event-2026");

      const result = await ok("query_niches", { search: "event-2026" });

      expect(result.niches).toEqual([expect.objectContaining({ id: event.id, slug: event.slug })]);
    });

    it("returns nothing when search matches no niche", async () => {
      niches();
      await expect(ok("query_niches", { search: "no-such-niche" })).resolves.toMatchObject({
        total: 0,
        niches: [],
      });
    });

    it("rejects an unknown filter instead of ignoring it", async () => {
      niches();

      const { status, body } = await invoke("query_niches", { query: "fintech" });

      expect(status).toBe(400);
      expect(body).toMatchObject({ success: false, code: "VALIDATION_ERROR" });
      expect(JSON.stringify(body.details)).toContain("query");
    });
  });
});
