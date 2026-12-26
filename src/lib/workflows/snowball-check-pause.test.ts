import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleAttestSnowballLinkedInIdentity } from "@/lib/agent-tools/handlers";
import { AgentToolError } from "@/lib/agent-tools/types";
import { promoteSnowballCandidate } from "@/lib/workflows/snowball-candidate-promote";
import {
  getSnowballCandidate,
  listSnowballCandidates,
  updateSnowballCandidateReviewStatus,
} from "@/lib/workflows/snowball-candidates";
import {
  attestSnowballLinkedInIdentity,
  type LinkedInProfileObservation,
} from "@/lib/workflows/snowball-identity-evidence";
import { resetCoreTables } from "@/test/db";
import { createSnowballIdentityEvidenceRun } from "@/test/snowball-identity-evidence-run";

type Answer = "unavailable" | "match" | "mismatch" | "no name" | "signed out" | "broken";

const START = 1_800_000_000_000;
let run: ReturnType<typeof createSnowballIdentityEvidenceRun>;
/** Every profile that was opened, a second look included. */
let opened: string[];

function observation(slug: string, answer: Answer): LinkedInProfileObservation {
  if (answer === "broken") throw new Error("Timeout 30000ms exceeded");
  const blank = answer === "unavailable" || answer === "no name" || answer === "signed out";
  return {
    finalUrl: `https://www.linkedin.com/in/${slug}/`,
    authenticated: answer !== "signed out",
    unavailable: answer === "unavailable",
    visibleName: blank ? "" : answer === "match" ? `Person ${slug}` : "Somebody Else",
    headline: blank ? "" : "Founder at Acme",
    topCardText: blank ? "" : "Founder at Acme",
    affiliationLine: "",
    experiencePreview: null,
    avatarUrl: null,
    sessionViewerAvatarUrl: null,
  };
}

/** One call of the agent tool. Returns "ok" or the details that the agent gets. */
async function check(slug: string, answer: Answer): Promise<Record<string, unknown> | "ok"> {
  vi.setSystemTime(Date.now() + 10_000);
  try {
    await handleAttestSnowballLinkedInIdentity({
      snowballScopeToken: run.scopeToken,
      candidateName: `Person ${slug}`,
      candidateCompany: "Acme",
      profileUrl: `https://www.linkedin.com/in/${slug}/`,
    }, {
      attest: (input) => attestSnowballLinkedInIdentity(input, {
        observe: async () => {
          opened.push(slug);
          return observation(slug, answer);
        },
      }),
    });
    return "ok";
  } catch (error) {
    expect(error).toBeInstanceOf(AgentToolError);
    const { code, details } = error as AgentToolError;
    return { code, ...(details as Record<string, unknown>) };
  }
}

/** Asks for one more person. A check that breaks off changes nothing about the count. */
async function isPaused(): Promise<boolean> {
  const answer = await check("probe", "broken");
  return answer !== "ok" && answer.reason === "check_paused";
}
const rowOf = (slug: string) =>
  listSnowballCandidates({ workflowRunId: run.run.id, pageSize: 100 }).data
    .find(({ profileKey }) => profileKey.endsWith(`/${slug}`));

beforeEach(() => {
  resetCoreTables();
  vi.useFakeTimers({ toFake: ["Date"], now: START });
  run = createSnowballIdentityEvidenceRun();
  opened = [];
});

afterEach(() => {
  vi.useRealTimers();
});

describe("a run in which LinkedIn calls several profiles in a row unavailable", () => {
  it("opens four pages for a burst of sixteen, and keeps all sixteen people", async () => {
    const slugs = Array.from({ length: 16 }, (_, index) => `p${index}`);
    for (const slug of slugs) await check(slug, "unavailable");

    expect(opened).toEqual(["p0", "p0", "p1", "p2"]);
    const { data, total } = listSnowballCandidates({ workflowRunId: run.run.id, pageSize: 100 });
    expect(total).toBe(16);
    expect(data.every(({ checkFinished }) => !checkFinished)).toBe(true);
    expect(data.filter(({ failureReason }) => failureReason === "check_paused")).toHaveLength(13);
    expect(rowOf("p9")).toMatchObject({
      status: "identity_unverified",
      proposedName: "Person p9",
      proposedCompany: "Acme",
      attemptCount: 0,
      failureHistory: [],
    });
  });

  it("answers an agent that keeps asking for the same person like any failed check", async () => {
    for (const slug of ["a", "b", "c"]) await check(slug, "unavailable");
    opened = [];
    const answers = [];
    for (let ask = 0; ask < 5; ask += 1) answers.push(await check("d", "match"));

    const row = rowOf("d")!;
    for (const answer of answers) {
      expect(answer).toEqual({
        code: "VALIDATION_ERROR",
        reason: "check_paused",
        unavailableInARow: 3,
        candidateId: row.id,
        candidateStatus: "identity_unverified",
        checkFinished: false,
        quarantined: true,
      });
    }
    expect(opened).toEqual([]);
    expect(row.attemptCount).toBe(0);
    expect(listSnowballCandidates({ workflowRunId: run.run.id }).total).toBe(4);
  });

  it("isn't stopped by one profile that is gone, however often it is asked", async () => {
    for (let ask = 0; ask < 5; ask += 1) {
      expect(await check("gone", "unavailable")).toMatchObject({ reason: "profile_unavailable" });
    }
    expect(opened).toHaveLength(6);
    expect(await check("ann", "match")).toBe("ok");
    expect(await isPaused()).toBe(false);
  });

  it.each(["match", "mismatch"] as const)(
    "starts the count again when a profile is shown in between (%s)",
    async (shown) => {
      await check("a", "unavailable");
      await check("b", "unavailable");
      await check("ann", shown);
      await check("c", "unavailable");
      await check("d", "unavailable");
      expect(await isPaused()).toBe(false);
      await check("e", "unavailable");
      expect(await isPaused()).toBe(true);
    },
  );

  it("still knows a profile was shown after a later check of it failed", async () => {
    await check("a", "unavailable");
    await check("b", "mismatch");
    await check("b", "unavailable");
    await check("c", "unavailable");
    expect(await isPaused()).toBe(false);
  });

  it.each(["no name", "signed out", "broken"] as const)(
    "neither counts nor forgets when a check fails in another way (%s)",
    async (other) => {
      await check("a", "unavailable");
      await check("x", other);
      await check("b", "unavailable");
      await check("y", other);
      expect(await isPaused()).toBe(false);
      await check("c", "unavailable");
      expect(await isPaused()).toBe(true);
    },
  );

  it("leaves what is known about a person as it is", async () => {
    await check("known", "mismatch");
    await check("no", "mismatch");
    await check("yes", "mismatch");
    updateSnowballCandidateReviewStatus(rowOf("no")!.id, "dismissed");
    promoteSnowballCandidate(rowOf("yes")!.id, { confirmed: true });
    for (const slug of ["a", "b", "c"]) await check(slug, "unavailable");
    const before = ["known", "no", "yes"].map((slug) => rowOf(slug));

    for (const slug of ["known", "no", "yes"]) {
      expect(await check(slug, "match")).toMatchObject({ reason: "check_paused" });
    }
    expect(["known", "no", "yes"].map((slug) => rowOf(slug))).toEqual(before);
    expect(before.map((row) => row?.status))
      .toEqual(["identity_unverified", "dismissed", "promoted"]);
  });

  it("doesn't hold back another run", async () => {
    for (const slug of ["a", "b", "c"]) await check(slug, "unavailable");
    const saved = rowOf("a")!.id;
    run = createSnowballIdentityEvidenceRun();
    opened = [];
    expect(await check("a", "match")).toBe("ok");
    expect(opened).toEqual(["a"]);
    expect(getSnowballCandidate(saved)?.failureReason).toBe("profile_unavailable");
  });
});
