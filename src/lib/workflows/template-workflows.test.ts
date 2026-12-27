import { describe, expect, it } from "vitest";
import {
  buildTemplateConfig,
  extractLimitsFromConfig,
  parseTemplateConfig,
} from "@/lib/workflows/template-config";
import { buildAgentWorkflowBrief, getTemplateToolsHint } from "@/lib/workflows/template-brief";
import { buildSocialPatrolTemplateConfig } from "@/lib/workflows/social-patrol";
import { buildProfilePublishTemplateConfig } from "@/lib/workflows/profile-publish";
import { serializeTemplateForUi } from "@/lib/workflows/template-serializer";
import { SEED_TEMPLATES } from "@/lib/db/seed-templates";
import { NETWORK_SNOWBALL_TEMPLATE_NAME } from "@/lib/workflows/network-snowball";
import { buildContactWebResearchTemplateConfig } from "@/lib/workflows/contact-web-research";

describe("template-config", () => {
  it("builds prospecting limits into config JSON", () => {
    const config = buildTemplateConfig("prospecting", { maxResults: 15 });
    expect(parseTemplateConfig(config)).toEqual({ maxResults: 15 });
  });

  it("replaces stale limit keys when category changes", () => {
    const config = buildTemplateConfig(
      "content",
      { topics: ["AI"], tone: "casual" },
      JSON.stringify({ maxResults: 20, topics: ["old"], tone: "formal" })
    );
    expect(parseTemplateConfig(config)).toEqual({
      topics: ["AI"],
      tone: "casual",
    });
  });

  it("extracts enrichment limits from stored config", () => {
    const limits = extractLimitsFromConfig(
      "enrichment",
      JSON.stringify({ maxContacts: 5, maxEnrichmentScore: 40 })
    );
    expect(limits).toEqual({ maxContacts: 5, maxEnrichmentScore: 40 });
  });
});

describe("template-brief", () => {
  it("includes instructions and tools in the launch brief", () => {
    const brief = buildAgentWorkflowBrief({
      template: {
        id: "tpl_1",
        name: "Founder Search",
        description: "Find AI founders",
        templateType: "prospecting",
        platform: "x",
        systemPrompt: "Search X for founders.",
        targetPersona: "AI founders",
      },
      workflowRunId: "run_1",
      config: { maxResults: 10 },
      signalsBaseUrl: "http://localhost:3000",
    });

    expect(brief).toContain("Founder Search");
    expect(brief).toContain("Search X for founders.");
    expect(brief).toContain(getTemplateToolsHint("prospecting").join(", "));
    expect(brief).toContain("run-signals-pp-cli.sh import contacts");
    expect(brief).toContain(
      "--workflow-run-id run_1 --template-id tpl_1",
    );
    expect(brief).toContain("run-signals-pp-cli.sh health");
    expect(brief).toContain('export SIGNALS_BASE_URL="http://localhost:3000"');
    expect(brief).toContain("AGENTS.md");
    expect(brief).toContain("http://localhost:3000/api/agent-tools");
    expect(brief).toContain("do not start or manage Local Apps via pp-cli");
    expect(brief).not.toContain("Load the `realtimex-signals` skill");
    expect(brief).not.toContain("Social Intent Patrol execution contract");
  });

  it("keeps seed bookkeeping out of the agent's runtime config", () => {
    const brief = buildAgentWorkflowBrief({
      template: {
        id: "tpl_dedupe",
        name: "Deduplicate & Merge Contacts",
        description: "Consolidate duplicate records",
        templateType: "pruning",
        platform: null,
        systemPrompt: "Merge duplicates.",
        targetPersona: null,
      },
      workflowRunId: "run_dedupe",
      config: { tiers: [1, 2], minConfidence: 0.8, limit: 25, _seedVersion: 5 },
      signalsBaseUrl: "http://localhost:3010",
    });

    expect(brief).toContain('"minConfidence": 0.8');
    expect(brief).not.toContain("_seedVersion");
  });

  it("appends the patrol contract only for social patrol configs", () => {
    const brief = buildAgentWorkflowBrief({
      template: {
        id: "tpl_patrol",
        name: "Social Intent Patrol",
        description: "Patrol communities",
        templateType: "engagement",
        platform: null,
        systemPrompt: "Patrol the feed.",
        targetPersona: "High-intent posters",
      },
      workflowRunId: "run_2",
      config: buildSocialPatrolTemplateConfig(),
      signalsBaseUrl: "http://localhost:3000",
    });

    expect(brief).toContain("Social Intent Patrol execution contract");
    expect(brief).toContain("run-signals-pp-cli.sh targets prepare");
    expect(brief).not.toContain("Profile Publishing & Repost execution contract");
    // The shared execution requirements still apply.
    expect(brief).toContain("Do not call legacy in-process workflow runners.");
  });

  it("keeps a retired patrol key out of the runtime config block", () => {
    const brief = buildAgentWorkflowBrief({
      template: {
        id: "tpl_patrol_clone",
        name: "My patrol clone",
        description: "Cloned before the personal-post budget was retired",
        templateType: "engagement",
        platform: null,
        systemPrompt: "Patrol the feed.",
        targetPersona: null,
      },
      workflowRunId: "run_clone",
      // A clone (isSystem=0) never re-seeds, so the strip has to happen here too.
      config: { ...buildSocialPatrolTemplateConfig(), maxPosts: 2, _seedVersion: 5 },
      signalsBaseUrl: "http://localhost:3000",
    });

    expect(brief).not.toContain("maxPosts");
    expect(brief).not.toContain("durationMinutes");
    expect(brief).not.toContain("_seedVersion");
    expect(brief).toContain('"maxComments"');
  });

  it("appends the publishing contract only for profile publish configs", () => {
    const brief = buildAgentWorkflowBrief({
      template: {
        id: "tpl_publish",
        name: "Profile Publishing & Repost",
        description: "Broadcast to your own timelines",
        templateType: "content",
        platform: null,
        systemPrompt: "Publish the notes.",
        targetPersona: "Your own audience",
      },
      workflowRunId: "run_3",
      config: { ...buildProfilePublishTemplateConfig(), targetIds: ["tgt_x"] },
      signalsBaseUrl: "http://localhost:3000",
    });

    expect(brief).toContain("Profile Publishing & Repost execution contract");
    expect(brief).toContain("upload_publish_media, create_publish_draft, send_content_to_agent");
    expect(brief).not.toContain("create_content_draft");
    expect(brief).not.toContain("/api/content");
    expect(brief).not.toContain("Social Intent Patrol execution contract");
    expect(brief).toContain("Do not call legacy in-process workflow runners.");
  });

  it("appends the snowball contract only for network snowball configs", () => {
    const brief = buildAgentWorkflowBrief({
      template: {
        id: "tpl_snow",
        name: "Network Snowball",
        description: "Expand network from seed event",
        templateType: "prospecting",
        platform: null,
        systemPrompt: "Snowball the network.",
        targetPersona: "Investors and angels",
      },
      workflowRunId: "run_snow_2",
      config: {
        networkSnowball: { version: 1 },
        seedType: "event_url",
        seedValue: "https://x.com/seed/status/456",
        focus: "investors_and_angels",
        maxContacts: 10,
        maxHops: 1,
      },
      signalsBaseUrl: "http://localhost:3000",
      snowballIdentityScopeToken: "run_snow_2.scope-secret",
      snowballBrowserTarget: {
        targetId: "target-linkedin",
        platform: "linkedin",
        source: "session",
        sessionName: "signals-publish",
        startUrl: "https://www.linkedin.com/in/operator",
        expectedHandle: "/in/operator",
        verifiedHandle: "/in/operator",
        leaseId: "lease-snowball",
        leaseExpiresAt: 1_800_000_000,
        preparedAt: 1_799_999_400,
      },
    });

    expect(brief).toContain("Network Snowball execution contract:");
    expect(brief).toContain("https://x.com/seed/status/456");
    expect(brief).toContain("Hop 0 Seed Ingestion");
    expect(brief).toContain("create_org");
    expect(brief).toContain("link_contact_to_org");
    expect(brief).toContain("Lead VCs, participating funds, and angel investors");
    expect(brief).toContain("Anti-Hallucination & Bot Filter Gate");
    expect(brief).toContain("attest_snowball_linkedin_identity");
    expect(brief).toContain('snowballScopeToken: "run_snow_2.scope-secret"');
    expect(brief).not.toContain("Social Intent Patrol execution contract");
    expect(getTemplateToolsHint("prospecting", {
      networkSnowball: { version: 1 },
    })).toEqual(expect.arrayContaining([
      "create_org",
      "link_contact_to_org",
      "upsert_edge",
      "attest_snowball_linkedin_identity",
    ]));
  });

  it("tells every agent which browser sessions the end of its run stops (#388)", () => {
    const teardownStep = (config: Record<string, unknown>) =>
      buildAgentWorkflowBrief({
        template: {
          id: "tpl",
          name: "Template",
          description: null,
          templateType: "prospecting",
          platform: null,
          systemPrompt: null,
          targetPersona: null,
        },
        workflowRunId: "run",
        config,
        signalsBaseUrl: "http://localhost:3000",
      }).split("\n").find((line) => line.startsWith("11. TEARDOWN & RESOURCE RELEASE:"));

    const snowball = teardownStep({ networkSnowball: { version: 1 }, seedType: "event_url", seedValue: "https://x.com/a/status/1" });
    expect(snowball).toContain(
      "Signals releases this run's browser lease, stops the browser sessions created from this thread when no other active run uses it, leaves the shared `signals-publish` session and the sessions the user set up running, and schedules release of the linked terminal session after the chat-linked turn finishes — do not continue working in this thread after completion.",
    );
    for (const step of [snowball, teardownStep({})]) {
      expect(step).toContain("stops the browser sessions created from this thread when no other active run uses it");
      expect(step).toContain("When RealTimeX runs on another computer than Signals, Signals stops no browser session.");
      expect(step).not.toContain("launcher-owned");
    }
  });

  it("tells an agent with several runs to go on after the first one (#556)", () => {
    const lines = buildAgentWorkflowBrief({
      template: {
        id: "tpl",
        name: "Template",
        description: null,
        templateType: "prospecting",
        platform: null,
        systemPrompt: null,
        targetPersona: null,
      },
      workflowRunId: "run-7",
      config: {},
      signalsBaseUrl: "http://localhost:3000",
    }).split("\n");
    expect(lines.find((line) => line.startsWith("11. "))).toContain(
      "do not continue working in this thread after completion",
    );
    expect(lines.find((line) => line.startsWith("12. "))).toBe(
      "12. SEVERAL RUNS IN ONE THREAD: This thread can hold other runs of this template, and this brief can reach you while you still work on one of them. It doesn't replace that run: take one run to its end, or to the question it needs answered, before you go on with the other, and call complete_workflow_run for each with its own run ID. Complete each run as soon as it is finished. Where this brief tells you to stop working or writing in this thread after that, do so only once no other run you were given here is open. Name run run-7 in every question and approval request you write here. If an answer here names no run and more than one run is waiting for an answer, ask which run it is for before you act on it.",
    );
  });

  it("covers every place where a Network Snowball brief says to stop (#556)", () => {
    const seed = SEED_TEMPLATES.find((candidate) => candidate.name === NETWORK_SNOWBALL_TEMPLATE_NAME)!;
    const brief = buildAgentWorkflowBrief({
      template: {
        id: "tpl",
        name: seed.name,
        description: null,
        templateType: seed.templateType,
        platform: null,
        systemPrompt: seed.systemPrompt ?? null,
        targetPersona: null,
      },
      workflowRunId: "run-8",
      config: { networkSnowball: { version: 1 }, seedType: "event_url", seedValue: "https://x.com/a/status/1" },
      signalsBaseUrl: "http://localhost:3000",
    });
    const stops = brief.match(/do not (?:continue|send further|write|work)[^.,;]* in this thread[^.,;]*/gi);
    expect(stops?.toSorted()).toEqual([
      "do not continue in this thread",
      "do not continue working in this thread after completion",
      "do not send further messages in this thread after completion",
    ]);
    expect(brief).toContain(
      "Complete each run as soon as it is finished. Where this brief tells you to stop working or writing in this thread after that, do so only once no other run you were given here is open.",
    );
  });

  it("appends the contact web research contract and focused tool hints", () => {
    const config = { ...buildContactWebResearchTemplateConfig(), contactId: "contact-1" };
    const brief = buildAgentWorkflowBrief({
      template: {
        id: "tpl_contact_web",
        name: "Contact Web Research",
        description: "Research a sparse contact",
        templateType: "enrichment",
        platform: null,
        systemPrompt: "Use scored browser research.",
        targetPersona: "Sparse contacts",
      },
      workflowRunId: "run_contact_web",
      config,
      signalsBaseUrl: "http://localhost:3010",
      contactWebResearchContext: {
        contact: {
          id: "contact-1",
          name: "Ryan Carson",
          company: "Untangle",
          title: "Founder & CEO",
          headline: null,
          location: null,
          website: null,
          profileUrl: null,
          enrichmentScore: 20,
          identities: [],
          email: null,
        },
        arppMissing: ["sameAs (linked public profile)"],
        researchTarget: {
          targetId: "target-linkedin",
          platform: "linkedin",
          source: "default",
          sessionName: "signals-publish",
          startUrl: "https://www.linkedin.com/in/current",
          expectedHandle: "/in/current",
          verifiedHandle: "/in/current",
          leaseId: "lease-research",
          leaseExpiresAt: 1_800_000_000,
          preparedAt: 1_799_999_400,
        },
      },
    });

    expect(brief).toContain("Contact web research execution contract");
    expect(brief).toContain("workflow-runs/run_contact_web/serp-candidates.json");
    expect(brief).toContain("get_contact, get_contact_arpp, upsert_contact_identity");
    expect(getTemplateToolsHint("enrichment", config)).toContain("complete_workflow_run");
  });
});

describe("template-serializer", () => {
  it("strips estimatedCost from API payloads", () => {
    const serialized = serializeTemplateForUi({
      id: "tpl_1",
      name: "Test",
      description: null,
      platform: null,
      templateType: "prospecting",
      status: "active",
      config: "{}",
      goalMetrics: null,
      startsAt: null,
      endsAt: null,
      systemPrompt: null,
      targetPersona: null,
      estimatedCost: 0.5,
      totalRuns: 0,
      lastRunAt: null,
      rtxThreadSlug: null,
      isSystem: 1,
      sourceTemplateId: null,
      createdAt: 1,
      updatedAt: 1,
    });

    expect(serialized).not.toHaveProperty("estimatedCost");
    expect(serialized.name).toBe("Test");
  });
});
