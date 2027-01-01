import type { ReactElement } from "react";
import { beforeEach, describe, expect, it } from "vitest";
import { GET } from "@/app/api/snowball-candidates/route";
import DashboardLayout from "@/app/dashboard/layout";
import QuarantinePage from "@/app/dashboard/quarantine/page";
import { failureReasonLabel, groupReasonCounts } from "@/app/dashboard/quarantine/quarantine-utils";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { createWorkflowRun } from "@/lib/db/queries/workflows";
import { promoteSnowballCandidate } from "@/lib/workflows/snowball-candidate-promote";
import {
  getSnowballCandidate,
  getSnowballCandidateStats,
  listSnowballCandidates,
  listSnowballCards,
  recordSnowballCandidateFailure,
  summarizeSnowballCandidates,
  updateSnowballCandidateReviewStatus,
  type SnowballCandidateView,
} from "@/lib/workflows/snowball-candidates";
import {
  CHECK_FAILURE_NEEDS,
  isUnfinishedCheckReason,
  UNFINISHED_CHECK_REASONS,
} from "@/lib/workflows/snowball-check-reasons";
import { resetCoreTables } from "@/test/db";

const REASONS = [...Object.keys(CHECK_FAILURE_NEEDS), "a_reason_nobody_knows"];

let runId: string;

function quarantine(slug: string, reason: string, now = 100): string {
  return recordSnowballCandidateFailure({
    run: { id: runId, templateId: null, config: null },
    candidateName: slug,
    candidateCompany: "Acme",
    profileUrl: `https://www.linkedin.com/in/${slug}/`,
    reason,
    message: "Not verified",
    now,
  })!.id;
}

async function page(params: Record<string, string> = {}) {
  const element = await QuarantinePage({ searchParams: Promise.resolve(params) });
  return element.props as {
    candidates: SnowballCandidateView[];
    total: number;
    selectableTotal: number;
    currentStatus: string;
    reasonCounts: Array<{ reason: string; count: number }>;
  };
}

async function selectAll(params: Record<string, string>): Promise<string[]> {
  const response = await GET(
    new Request(`http://signals.local/api/snowball-candidates?${new URLSearchParams(params)}`),
  );
  const body = await response.json() as { candidates: Array<{ id: string }> };
  return body.candidates.map(({ id }) => id);
}

function menuBadge(): number {
  const layout = DashboardLayout({ children: null }) as ReactElement<{ children: ReactElement[] }>;
  return (layout.props.children[0] as ReactElement<{ quarantineCount: number }>)
    .props.quarantineCount;
}

beforeEach(() => {
  resetCoreTables();
  runId = createWorkflowRun({
    workflowType: "search",
    status: "completed",
    trigger: "template",
  }).id;
});

describe("candidates whose check could not finish", () => {
  it("sorts every reason the same way in the database, in the answers and in the counts", async () => {
    for (const [index, reason] of REASONS.entries()) quarantine(`p${index}`, reason);
    const reasonsOf = (checkFinished: boolean) =>
      listSnowballCards({ checkFinished, pageSize: 100 }).data
        .map(({ failureReason }) => failureReason).sort();
    const unfinished = REASONS.filter(isUnfinishedCheckReason).sort();
    const forPerson = REASONS.filter((reason) => !isUnfinishedCheckReason(reason)).sort();

    expect(unfinished).toEqual([...UNFINISHED_CHECK_REASONS].sort());
    expect(unfinished.length).toBeGreaterThan(0);
    expect(forPerson).toContain("a_reason_nobody_knows");
    expect(reasonsOf(false)).toEqual(unfinished);
    expect(reasonsOf(true)).toEqual(forPerson);
    for (const row of listSnowballCandidates({ pageSize: 100 }).data) {
      expect(row.checkFinished).toBe(!isUnfinishedCheckReason(row.failureReason));
    }
    expect(getSnowballCandidateStats()).toEqual({
      identity_unverified: REASONS.length,
      unfinished: unfinished.length,
      promoted: 0,
      dismissed: 0,
      known: 0,
    });
    expect(summarizeSnowballCandidates(runId)).toMatchObject({
      awaitingVerification: REASONS.length,
      checkUnfinished: unfinished.length,
    });
    expect(menuBadge()).toBe(forPerson.length);
    expect((await page()).total).toBe(forPerson.length);
    expect((await page({ status: "unfinished" })).total).toBe(unfinished.length);
  });

  it("sorts the reasons of the issue's table: 165 for a person, 53 to check again", () => {
    const table: Record<string, number> = {
      profile_corroboration_missing: 71,
      profile_name_mismatch: 50,
      profile_url_invalid: 27,
      profile_name_missing: 17,
      profile_unavailable: 16,
      attestation_execution_error: 13,
      browser_target_unavailable: 12,
      profile_not_authenticated: 12,
    };
    const sum = (needs: string) => Object.entries(table).reduce((total, [reason, count]) =>
      CHECK_FAILURE_NEEDS[reason as keyof typeof CHECK_FAILURE_NEEDS] === needs
        ? total + count
        : total, 0);
    expect([sum("person"), sum("check")]).toEqual([165, 53]);
  });

  it("gives each reason that needs another check its own words, in one group of the filter", () => {
    const [group, ...others] = groupReasonCounts(
      UNFINISHED_CHECK_REASONS.map((reason) => ({ reason, count: 1 })),
    );
    expect(others).toEqual([]);
    expect(group.label).toBe("The check could not finish");
    for (const reason of UNFINISHED_CHECK_REASONS) {
      expect(failureReasonLabel(reason).toLowerCase()).not.toBe(reason.replaceAll("_", " "));
    }
  });

  it("shows, selects and counts the same rows in each tab, and still finds all of them", async () => {
    const doubt = quarantine("doubt", "profile_name_mismatch");
    const busy = quarantine("busy", "profile_unavailable");
    const login = quarantine("login", "profile_not_authenticated");

    for (const [params, ids] of [
      [{}, [doubt]],
      [{ status: "identity_unverified" }, [doubt]],
      [{ status: "unfinished" }, [login, busy]],
      [{ status: "all" }, [login, busy, doubt]],
      [{ status: "unfinished", search: "bus" }, [busy]],
      // Links from before the tabs were apart, with and without the status in them.
      [{ reason: "profile_unavailable" }, [busy]],
      [{ status: "identity_unverified", reason: "profile_unavailable" }, [busy]],
      [{ reason: "profile_name_mismatch" }, [doubt]],
    ] as Array<[Record<string, string>, string[]]>) {
      const shown = await page(params);
      expect(shown.candidates.map(({ id }) => id), JSON.stringify(params)).toEqual(ids);
      expect(shown.selectableTotal).toBe(ids.length);
      expect(await selectAll(params)).toEqual(ids);
    }
    expect((await page({ reason: "profile_unavailable" })).currentStatus).toBe("unfinished");
    expect((await page()).reasonCounts).toEqual([{ reason: "profile_name_mismatch", count: 1 }]);
  });

  it("dismisses, reopens and promotes such a candidate as before", () => {
    const id = quarantine("busy", "profile_unavailable");
    updateSnowballCandidateReviewStatus(id, "dismissed");
    expect(getSnowballCandidateStats()).toMatchObject({ unfinished: 0, dismissed: 1 });
    updateSnowballCandidateReviewStatus(id, "identity_unverified");
    expect(getSnowballCandidateStats()).toMatchObject({ unfinished: 1, dismissed: 0 });
    expect(menuBadge()).toBe(0);
    promoteSnowballCandidate(id, { confirmed: true });
    expect(getSnowballCandidateStats())
      .toMatchObject({ identity_unverified: 0, unfinished: 0, promoted: 1 });
  });

  it("goes by the last check: a finding moves the row to the person, and back", () => {
    const id = quarantine("jane", "profile_unavailable", 100);
    quarantine("jane", "profile_name_mismatch", 200);
    expect(getSnowballCandidate(id)?.checkFinished).toBe(true);
    quarantine("jane", "browser_target_unavailable", 300);
    expect(getSnowballCandidate(id)).toMatchObject({
      checkFinished: false,
      failureHistory: [{}, { reason: "profile_name_mismatch" }, {}],
    });
  });

  it("gives agents the same rows under the same status, with one more field", async () => {
    quarantine("doubt", "profile_name_mismatch");
    quarantine("busy", "profile_unavailable");
    const answer = await invokeAgentTool("list_snowball_candidates", {
      status: "identity_unverified",
    }) as { data: SnowballCandidateView[]; total: number };
    expect(answer.total).toBe(2);
    expect(answer.data.map(({ status, failureReason, checkFinished }) =>
      [status, failureReason, checkFinished]
    )).toEqual([
      ["identity_unverified", "profile_unavailable", false],
      ["identity_unverified", "profile_name_mismatch", true],
    ]);
  });
});
