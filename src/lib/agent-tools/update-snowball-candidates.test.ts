import { beforeEach, describe, expect, it } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { createWorkflowRun } from "@/lib/db/queries/workflows";
import { promoteSnowballCandidate } from "@/lib/workflows/snowball-candidate-promote";
import {
  getSnowballCandidate,
  getSnowballCandidateStats,
  recordSnowballCandidateFailure,
} from "@/lib/workflows/snowball-candidates";
import { resetCoreTables } from "@/test/db";

let run: ReturnType<typeof createWorkflowRun>;

function quarantine(slug: string): string {
  return recordSnowballCandidateFailure({
    run,
    candidateName: slug,
    profileUrl: `https://www.linkedin.com/in/${slug}/`,
    reason: "profile_name_mismatch",
    message: "Not verified",
  })!.id;
}

beforeEach(() => {
  resetCoreTables();
  run = createWorkflowRun({ workflowType: "search", status: "completed", trigger: "template" });
});

describe("update_snowball_candidates agent tool", () => {
  const call = (action: string, candidateIds: string[]) =>
    invokeAgentTool("update_snowball_candidates", { action, candidateIds });

  it("refuses 0 and 101 ids and writes nothing", async () => {
    const ids = Array.from({ length: 101 }, (_, index) => quarantine(`p${index}`));
    for (const refused of [[], ids]) {
      await expect(call("dismiss", refused)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    }
    await expect(call("promote", ids.slice(0, 1))).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
    expect(getSnowballCandidateStats()).toMatchObject({ identity_unverified: 101, dismissed: 0 });
  });

  it("dismisses and reopens 1 and 100 ids with one result per id", async () => {
    const ids = Array.from({ length: 100 }, (_, index) => quarantine(`p${index}`));
    expect(await call("dismiss", ids.slice(0, 1))).toEqual({
      action: "dismiss",
      counts: { dismissed: 1 },
      results: [{ candidateId: ids[0], name: "p0", status: "dismissed", outcome: "dismissed" }],
    });
    const all = await call("dismiss", ids) as { counts: unknown; results: Array<{ candidateId: string }> };
    expect(all.counts).toEqual({ unchanged: 1, dismissed: 99 });
    expect(all.results.map(({ candidateId }) => candidateId)).toEqual(ids);
    expect(await call("reopen", ids)).toMatchObject({ counts: { reopened: 100 } });
  });

  it("never turns a promoted row back and reports an unknown id", async () => {
    const promoted = quarantine("ann");
    promoteSnowballCandidate(promoted, { confirmed: true });
    for (const action of ["dismiss", "reopen"]) {
      expect(await call(action, [promoted, "missing"])).toMatchObject({
        counts: { already_promoted: 1, not_found: 1 },
        results: [
          { candidateId: promoted, outcome: "already_promoted" },
          { candidateId: "missing", outcome: "not_found", status: null },
        ],
      });
    }
    expect(getSnowballCandidate(promoted)?.status).toBe("promoted");
  });
});
