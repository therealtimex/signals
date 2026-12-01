import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/agent-tools/invoke/route";
import { AGENT_TOOLS } from "@/lib/agent-tools/registry";
import { queryWorkflowsSchema } from "@/lib/agent-tools/schemas";
import { upsertNiche } from "@/lib/db/queries/niches";
import { createWorkflowRun } from "@/lib/db/queries/workflows";
import { workflowRuns } from "@/lib/db/schema";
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

    it("filters by every workflow type the database stores, persona runs included", async () => {
      expect([...queryWorkflowsSchema.shape.workflowType.unwrap().options].sort()).toEqual(
        [...workflowRuns.workflowType.enumValues].sort(),
      );
      runs();
      const persona = createWorkflowRun({ workflowType: "persona", status: "completed", trigger: "template" });

      const result = await ok("query_workflows", { workflowType: "persona" });

      expect(result.total).toBe(1);
      expect(result.runs).toEqual([expect.objectContaining({ id: persona.id, type: "persona" })]);
    });

    it("still lists every run without filters", async () => {
      runs();
      await expect(ok("query_workflows", {})).resolves.toMatchObject({ total: 3 });
    });

    // The schema is strict, so a filter named only in prose (`type`) is a 400 for any agent that
    // follows the prose. The text must name the real key and every value its enum accepts.
    const workflowTypes = queryWorkflowsSchema.shape.workflowType.unwrap().options;

    it("describes the workflowType filter with every value it accepts", () => {
      const { description } = AGENT_TOOLS.query_workflows;

      expect(description).toContain("workflowType");
      expect(description).not.toMatch(/\btype \(/);
      for (const type of workflowTypes) expect(description).toContain(type);
    });

    it.each(["docs/agent-tools.md", ".claude/skills/realtimex-signals/reference.md"])(
      "%s names workflowType and every value it accepts",
      (path) => {
        const row = readFileSync(join(process.cwd(), path), "utf8")
          .split("\n")
          .find((line) => line.startsWith("| `query_workflows` |"));

        expect(row).toBeDefined();
        expect(row).toContain("`workflowType`");
        for (const type of workflowTypes) expect(row).toContain(`\`${type}\``);
      },
    );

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

    // Case-insensitive beyond ASCII (SQLite's own LIKE folds only A-Z), and in either Unicode
    // normalization form, since macOS input often arrives decomposed.
    it.each([
      ["CAFÉ", "Café owners"],
      ["café", "CAFÉ OWNERS"],
      ["đinh", "Đinh family office"],
      ["ĐINH", "đinh family office"],
      ["cafe\u0301", "Café owners"],
      // JS lowercases İ (U+0130) to i + U+0307, which "istanbul" never matched (#C5).
      ["istanbul", "İstanbul founders"],
      ["İSTANBUL", "istanbul founders"],
      ["I\u0307stanbul", "Istanbul founders"],
      ["İstanbul", "i\u0307stanbul founders"],
      // The ʻokina (U+02BB) is dropped, so a search typed without it still finds the name.
      ["hawaii", "Hawaiʻi builders"],
      ["hawaiʻi", "Hawaii builders"],
    ])("matches search %j against %j case-insensitively", async (search, name) => {
      niches();
      const wanted = upsertNiche({ name, scope: "shared" });

      const result = await ok("query_niches", { search });

      expect(result.total).toBe(1);
      expect(result.niches).toEqual([expect.objectContaining({ id: wanted.id })]);
    });

    // Folding drops the ʻokina, so a search of only ʻokina (and spaces) folds to nothing. It must
    // match nothing, not every niche (PR #597 review). An empty or blank search is still no filter.
    it.each(["\u02bb", "\u02bb\u02bb", "\u02bb \u02bb", " \u02bb "])("matches nothing for search %j, which folds to blank", async (search) => {
      niches();
      upsertNiche({ name: "Hawaiʻi builders", scope: "shared" });

      const result = await ok("query_niches", { search });

      expect(result.total).toBe(0);
      expect(result.niches).toEqual([]);
    });

    it.each(["", "   "])("does not filter for an empty or blank search %j", async (search) => {
      niches();

      const result = await ok("query_niches", { search });

      expect(result.total).toBe(2);
    });

    // search is a literal substring: LIKE's wildcards and the escape character match themselves.
    it.each([
      ["%", "50% growth club"],
      ["_", "dev_ops guild"],
      ["\\", "back\\slash crew"],
    ])("treats %j in search as a literal character", async (search, name) => {
      niches();
      const literal = upsertNiche({ name, scope: "shared" });

      const result = await ok("query_niches", { search });

      expect(result.total).toBe(1);
      expect(result.niches).toEqual([expect.objectContaining({ id: literal.id, name })]);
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
