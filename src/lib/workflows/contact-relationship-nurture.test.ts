import { describe, expect, it } from "vitest";
import {
  NURTURE_TOUCHPOINT_PLAN,
  buildContactNurtureBriefSection,
  buildContactNurtureRunConfig,
  buildContactNurtureTemplateConfig,
  clampContactNurtureSlider,
  isContactNurtureTemplateConfig,
  readContactNurtureConfig,
  resolveNurtureSurface,
} from "@/lib/workflows/contact-relationship-nurture";
import { RELATIONSHIP_GOAL_ENUM } from "@/lib/relationship-goals";
import { getSurfaceCapabilities } from "@/lib/writing/capabilities";
import { readWritingIntentComposition } from "@/lib/workflows/writing-composition";

describe("clampContactNurtureSlider", () => {
  it("clamps maxTargets, maxActionsPerRun, and delayBetweenActionsSeconds", () => {
    expect(clampContactNurtureSlider("maxTargets", 0)).toBe(1);
    expect(clampContactNurtureSlider("maxTargets", 100)).toBe(50);
    expect(clampContactNurtureSlider("maxActionsPerRun", 0)).toBe(1);
    expect(clampContactNurtureSlider("maxActionsPerRun", 50)).toBe(20);
    expect(clampContactNurtureSlider("delayBetweenActionsSeconds", 10)).toBe(15);
    expect(clampContactNurtureSlider("delayBetweenActionsSeconds", 120)).toBe(60);
  });
});

describe("readContactNurtureConfig & buildContactNurtureTemplateConfig", () => {
  it("populates default values cleanly", () => {
    const config = readContactNurtureConfig({});
    expect(config.targetId).toBeNull();
    expect(config.relationshipGoalFilter).toBe("all");
    expect(config.maxTargets).toBe(10);
    expect(config.maxActionsPerRun).toBe(5);
    expect(config.delayBetweenActionsSeconds).toBe(30);
    expect(config.requireApproval).toBe(true);
    expect(config.autoAchieveOnMilestone).toBe(true);
  });

  it("identifies contact nurture template config marker", () => {
    const raw = buildContactNurtureTemplateConfig();
    expect(isContactNurtureTemplateConfig(raw)).toBe(true);
    expect(isContactNurtureTemplateConfig({})).toBe(false);
  });

  it("carries the assist-only writing-intent opt-in", () => {
    expect(readWritingIntentComposition(buildContactNurtureTemplateConfig())).toMatchObject({
      consumer: "contact_relationship_nurture",
      mandate: "assist_only",
      approvalPolicy: "explicit",
    });
  });
});

describe("nurture touchpoint plan", () => {
  it("maps every relationship goal onto a send-less surface", () => {
    for (const goal of RELATIONSHIP_GOAL_ENUM) {
      const plan = NURTURE_TOUCHPOINT_PLAN[goal];
      expect(plan).toBeDefined();
      for (const platform of ["x", "linkedin", "facebook"]) {
        for (const kind of ["comment", "direct_message"] as const) {
          const surface = resolveNurtureSurface(platform, kind);
          expect(surface).not.toBeNull();
          expect(getSurfaceCapabilities(surface!).publish).toBe("draft_only");
          expect(plan.deliverables[kind]).toBeTruthy();
        }
      }
    }
  });

  it("resolves per-platform comment and direct-message surfaces", () => {
    expect(resolveNurtureSurface("x", "comment")).toBe("x/reply");
    expect(resolveNurtureSurface("linkedin", "comment")).toBe("linkedin/comment");
    expect(resolveNurtureSurface("facebook", "comment")).toBe("facebook/comment");
    expect(resolveNurtureSurface("x", "direct_message")).toBe("x/direct_message");
    expect(resolveNurtureSurface("threads", "comment")).toBeNull();
  });
});

describe("buildContactNurtureRunConfig", () => {
  it("constructs clamped runtime config payload with version marker", () => {
    const runConfig = buildContactNurtureRunConfig({
      targetId: "target-123",
      relationshipGoalFilter: "follow_back",
      maxTargets: 99,
      maxActionsPerRun: 0,
      delayBetweenActionsSeconds: 10,
      waitDaysAfterTouch: 31,
      requireApproval: false,
      autoAchieveOnMilestone: true,
    });

    expect(runConfig).toMatchObject({
      contactNurture: { version: 1 },
      targetId: "target-123",
      relationshipGoalFilter: "follow_back",
      maxTargets: 50,
      maxActionsPerRun: 1,
      delayBetweenActionsSeconds: 15,
      waitDaysAfterTouch: 30,
      requireApproval: false,
      autoAchieveOnMilestone: true,
    });
    expect(readWritingIntentComposition(runConfig)?.consumer).toBe(
      "contact_relationship_nurture",
    );
  });
});

describe("nurture refusal completion contract", () => {
  it("reports all-refused/no-draft separately from ordinary completion and skips task/goal write-back", () => {
    const brief = buildContactNurtureBriefSection({
      workflowRunId: "run-nurture-refused",
      config: buildContactNurtureTemplateConfig(),
      signalsBaseUrl: "http://127.0.0.1:3000",
    });
    expect(brief).toContain('result.writingOutcome: "refused_no_draft"');
    expect(brief).toContain("Skip N7c/d in that case");
    expect(brief).toContain("zero drafts alone is not a refusal");
  });
});

describe("nurture task completion (#614)", () => {
  it("closes the dispatch task with the run-tagged update_task", () => {
    const brief = buildContactNurtureBriefSection({
      workflowRunId: "run-nurture-task",
      config: buildContactNurtureTemplateConfig(),
      signalsBaseUrl: "http://127.0.0.1:3000",
    });
    expect(brief).toContain(
      '{ "tool": "update_task", "input": { "taskId": "<taskId>", "runId": "run-nurture-task", "status": "done" } }',
    );
  });
});

describe("buildContactNurtureBriefSection", () => {
  it("emits writing intents instead of drafting prose from its own instructions", () => {
    const brief = buildContactNurtureBriefSection({
      workflowRunId: "run-nurture-123",
      config: buildContactNurtureTemplateConfig({
        relationshipGoalFilter: "repost_amplification",
        maxActionsPerRun: 8,
      }),
      signalsBaseUrl: "http://127.0.0.1:3000",
      platformTarget: { id: "tgt_x_1", platform: "x", name: "Acting", handle: "acting" },
    });

    expect(brief).toContain("Contact Relationship Nurture execution contract");
    expect(brief).toContain("repost_amplification");
    expect(brief).toContain("Mandate: assist_only");
    expect(brief).toContain("emit one writing intent per contact");
    expect(brief).toContain("Do not draft prose from these instructions");
    expect(brief).toContain("surface=x/reply");
    expect(brief).toContain("metadata.writing.intent");
    expect(brief).toContain("run-nurture-123");
  });

  it("points N4 at the account objective only when the run carries one (#549)", () => {
    const objective = {
      schemaVersion: 2,
      objectiveId: "aobj_fixture1",
      kind: "relationship_only",
      brief: null,
      parsed: null,
      mentions: [],
      offering: null,
      limitations: [],
      sourceHash: "source-hash",
      source: "default",
      authoredAt: 1_760_000_000,
      hash: "objective-hash",
    };
    const withObjective = buildContactNurtureBriefSection({
      workflowRunId: "run-nurture-123",
      config: { ...buildContactNurtureTemplateConfig(), accountObjective: objective },
      signalsBaseUrl: "http://127.0.0.1:3000",
    });
    const n4 = withObjective.split("N4.")[1]?.split("N5.")[0] ?? "";
    expect(n4).toContain("Account objective: every intent carries this run's `objective` reference and an `ask`");
    expect(n4).toContain("serve the ask, not the reverse");

    const before549 = buildContactNurtureBriefSection({
      workflowRunId: "run-nurture-123",
      config: buildContactNurtureTemplateConfig(),
      signalsBaseUrl: "http://127.0.0.1:3000",
    });
    expect(before549).not.toContain("Account objective");
  });

  it("keeps recipient context separate from the speaker identity", () => {
    const brief = buildContactNurtureBriefSection({
      workflowRunId: "run-nurture-123",
      config: buildContactNurtureTemplateConfig(),
      signalsBaseUrl: "http://127.0.0.1:3000",
    });

    expect(brief).toContain("who is receiving and what is relevant");
    expect(brief).toContain("Personality is the speaker; the contact is the recipient");
    expect(brief).toContain("IDENTITY.md, SOUL.md, VOICE.md, or BRAND.md");
  });

  it("uses one persisted-state approval instruction for both legacy config values", () => {
    for (const requireApproval of [true, false]) {
      const brief = buildContactNurtureBriefSection({
        workflowRunId: "run-nurture-123",
        config: buildContactNurtureTemplateConfig({ requireApproval }),
        signalsBaseUrl: "http://127.0.0.1:3000",
      });

      expect(brief).toContain("Approval gate: locked_explicit (assist_only_mandate)");
      expect(brief).toContain("Approvals, rejections, and revision requests may also be made by the operator on the Signals run page");
      expect(brief).toContain("revisionRequest");
      expect(brief).toContain("Never manufacture approval evidence");
      expect(brief).not.toContain("still required");
      expect(brief).not.toContain("Toggle off");
    }
  });

  it("never instructs publishing, sending, or submission verification", () => {
    for (const requireApproval of [true, false]) {
      const brief = buildContactNurtureBriefSection({
        workflowRunId: "run-nurture-123",
        config: buildContactNurtureTemplateConfig({ requireApproval }),
        signalsBaseUrl: "http://127.0.0.1:3000",
      });

      expect(brief).not.toMatch(/Submission & Verification|native submit button|DOM snapshot/);
      expect(brief).not.toContain('"status": "published"');
      expect(brief).not.toMatch(/before publishing|then follow\b|send connection request/);
      expect(brief).toContain("It never publishes, comments, replies, sends a message");
    }
  });

  it("does not claim X when no acting target is configured", () => {
    const brief = buildContactNurtureBriefSection({
      workflowRunId: "run-nurture-123",
      config: buildContactNurtureTemplateConfig(),
      signalsBaseUrl: "http://127.0.0.1:3000",
    });

    expect(brief).toContain("Active Platform: unresolved — detect per contact");
    expect(brief).toContain("resolve the acting profile for this contact's platform");
    expect(brief).not.toContain("surface=x/reply");
  });

  it("uses the resolved target row over a stale config platform", () => {
    const brief = buildContactNurtureBriefSection({
      workflowRunId: "run-nurture-123",
      config: { ...buildContactNurtureTemplateConfig(), targetPlatform: "x" },
      signalsBaseUrl: "http://127.0.0.1:3000",
      platformTarget: {
        id: "tgt_fb_1",
        platform: "facebook",
        name: "Page",
        handle: "page",
      },
    });

    expect(brief).toContain("Active Platform: facebook");
    expect(brief).toContain("surface=facebook/comment");
    expect(brief).not.toContain("surface=x/reply");
  });

  it("customizes surfaces and interaction type for a LinkedIn acting target", () => {
    const brief = buildContactNurtureBriefSection({
      workflowRunId: "run-linkedin-456",
      config: buildContactNurtureTemplateConfig({
        targetId: "tgt_linkedin_1",
        relationshipGoalFilter: "warm_conversation",
      }),
      signalsBaseUrl: "http://localhost:3010",
      platformTarget: {
        id: "tgt_linkedin_1",
        platform: "linkedin",
        name: "Trung Le",
        handle: "ledangtrung",
      },
    });

    expect(brief).toContain("LinkedIn: Trung Le (ledangtrung) [ID: tgt_linkedin_1]");
    expect(brief).toContain("Active Platform: linkedin");
    expect(brief).toContain("surface=linkedin/direct_message");
    expect(brief).toContain('"interactionType": "dm"');
    expect(brief).toContain("Observe only");
  });
});

describe("the brief's browser lines agree with the platform the dispatch check read (#645)", () => {
  const checked = (platform: "linkedin" | "x") => ({
    nurtureBrowserTarget: {
      sessionName: "signals-publish",
      platform,
      targetId: `target-${platform}`,
      verifiedHandle: platform === "linkedin" ? "/in/session-owner" : "@session_owner",
      verifiedAt: 1,
    },
  });

  it("says the check covered LinkedIn only when the run names no platform and reaches contacts elsewhere", () => {
    const brief = buildContactNurtureBriefSection({
      workflowRunId: "run-unresolved",
      config: { ...buildContactNurtureTemplateConfig(), ...checked("linkedin") },
      signalsBaseUrl: "http://127.0.0.1:3000",
    });
    expect(brief).toContain("Active Platform: unresolved — detect per contact");
    expect(brief).toContain(
      "Signals checked only LinkedIn. Before you read a page on another platform, confirm `signals-publish` is signed in there; if it is not, treat it as not signed in.",
    );
  });

  it("asks for a tab of its own, and for a look at the page before a contact is written (#556)", () => {
    const brief = buildContactNurtureBriefSection({
      workflowRunId: "run-tab",
      config: { ...buildContactNurtureTemplateConfig(), targetPlatform: "linkedin", ...checked("linkedin") },
      signalsBaseUrl: "http://127.0.0.1:3000",
    });
    expect(brief).toContain("Other agents can use `signals-publish` at the same time. Open a tab of your own in it, work only in that tab");
    expect(brief).toContain("check in your tab that the page's address and the name on it are that contact's.");
  });

  it("says how to open that tab in RealTimeX, and how to stay in it (#947)", () => {
    const brief = buildContactNurtureBriefSection({
      workflowRunId: "run-tab",
      config: { ...buildContactNurtureTemplateConfig(), targetPlatform: "linkedin", ...checked("linkedin") },
      signalsBaseUrl: "http://127.0.0.1:3000",
    });
    // RealTimeX refuses agent-browser's own way to open a tab.
    expect(brief).toContain("RealTimeX refuses `agent-browser tab new`");
    expect(brief).toContain("`realtimex-pp-cli start-browser-session signals-publish --url '<address of the first page>'`");
    // Publishing uses the session's name, and two runs can work at once, so each connection has a name of its own.
    expect(brief).toContain("`agent-browser --session signals-publish-nurture-run-tab connect <remoteDebugPort>`");
    expect(brief).toContain("`agent-browser --session signals-publish-nurture-run-tab --pin-tab tab <its targetId>`");
    // While the run waits for the operator, its tab can be in the way of publishing, and its connection is a process.
    expect(brief).toContain(
      "As soon as you have read the pages, and always before you wait for the operator or end the run, close it with `agent-browser --session signals-publish-nurture-run-tab tab close <its targetId, or its ID before 0.34.0>`",
    );
    expect(brief).toContain("and then run `agent-browser --session signals-publish-nurture-run-tab close`");
    expect(brief).toContain('it prints "Browser closed", but the RealTimeX Browser stays open.');
    // Without the connection, agent-browser opens the page in a browser of its own and reports no error.
    expect(brief).toContain("If you need a page later, run `agent-browser --session signals-publish-nurture-run-tab connect <remoteDebugPort>` again first");
    // The tab is closed by the time the run records something.
    expect(brief).toContain("While a contact's page is open, and before you use anything from it, check in your tab");
    expect(brief).toContain("Never run `close` without `--session signals-publish-nurture-run-tab`, and never `close --all`.");
    expect(brief).toContain("That command opens only the websites allowed for this session");
    expect(brief).not.toContain("never use another session name");
    expect(brief).not.toMatch(/--session signals-publish[ `]/);
    expect(brief).toContain('"Unknown command: --pin-tab"');
  });

  it("adds no caveat when the run's platform is the checked one", () => {
    const brief = buildContactNurtureBriefSection({
      workflowRunId: "run-linkedin",
      config: { ...buildContactNurtureTemplateConfig(), targetPlatform: "linkedin", ...checked("linkedin") },
      signalsBaseUrl: "http://127.0.0.1:3000",
    });
    expect(brief).not.toContain("Signals checked only");
  });

  it("reads the run's platform the same way as the dispatch check, case included", () => {
    const brief = buildContactNurtureBriefSection({
      workflowRunId: "run-upper-x",
      config: { ...buildContactNurtureTemplateConfig(), targetPlatform: "X", ...checked("x") },
      signalsBaseUrl: "http://127.0.0.1:3000",
    });
    expect(brief).toContain("Active Platform: x.");
    expect(brief).not.toContain("Signals checked only");
  });
});
