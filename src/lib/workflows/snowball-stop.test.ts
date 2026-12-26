import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it } from "vitest";
import { GET as getRuns } from "@/app/api/workflows/route";
import { GET as getRun } from "@/app/api/workflows/[id]/route";
import { GET as getProgress } from "@/app/api/workflows/[id]/progress/route";
import WorkflowDetailPage from "@/app/dashboard/workflows/[id]/page";
import WorkflowsPage from "@/app/dashboard/workflows/page";
import { updateWorkflowRun } from "@/lib/db/queries/workflows";
import {
  SNOWBALL_CHECKS_STOPPED_RESULT_KEY,
  withoutStoredStop,
} from "@/lib/workflows/snowball-stop";
import { resetCoreTables } from "@/test/db";
import { createSnowballIdentityEvidenceRun } from "@/test/snowball-identity-evidence-run";

describe("the stored stop of a run", () => {
  let id: string;

  beforeEach(() => {
    resetCoreTables();
    id = createSnowballIdentityEvidenceRun().run.id;
    updateWorkflowRun(id, {
      result: JSON.stringify({ summary: "kept for all", [SNOWBALL_CHECKS_STOPPED_RESULT_KEY]: true }),
    });
  });

  const params = () => ({ params: Promise.resolve({ id }) });
  const text = async (response: Response) => JSON.stringify(await response.json());
  /** Everything a page hands to its components; parts that refer to each other appear once. */
  const handedOn = (page: unknown) => {
    const seen = new WeakSet<object>();
    return JSON.stringify(page, (_key, value) => {
      if (typeof value !== "object" || value === null) return value;
      if (seen.has(value)) return undefined;
      seen.add(value);
      return value;
    });
  };

  it.each([
    ["the list of runs", async () => text(await getRuns(new NextRequest("http://localhost/api/workflows")))],
    ["a run", async () => text(await getRun(new Request("http://localhost"), params()))],
    ["the progress of a run", async () => text(await getProgress(new Request("http://localhost"), params()))],
    ["the page of a run", async () => handedOn(await WorkflowDetailPage(params()))],
    ["the page with all runs", async () => handedOn(WorkflowsPage())],
  ])("isn't in %s, and the rest of the result is", async (_place, read) => {
    const given = await read();
    expect(given).toContain("kept for all");
    expect(given).not.toContain(SNOWBALL_CHECKS_STOPPED_RESULT_KEY);
  });

  it("leaves a result alone that has no stop or can't be read", () => {
    for (const result of [null, "{}", `not JSON ${SNOWBALL_CHECKS_STOPPED_RESULT_KEY}`]) {
      const run = { result };
      expect(withoutStoredStop(run)).toBe(run);
    }
  });
});
