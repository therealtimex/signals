import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { ContactExploreCardView } from "@/components/contact-explore-card";
import { getContactById } from "@/lib/db/queries/contacts";
import { createContact } from "@/lib/db/queries/contacts";
import { createIdentity } from "@/lib/db/queries/identities";
import { getContactExploreCard } from "@/lib/db/queries/contact-explore";
import { upsertPersona } from "@/lib/db/queries/personas";
import type { PersonalityStatusDependencies } from "@/lib/personality/status";
import { resetPersonalityStore } from "@/lib/personality/store-paths";
import { resetWritingStore } from "@/lib/writing/voice-profile-store";
import { resetCoreTables } from "@/test/db";
import { seedDispatchFixture } from "@/test/dispatch-goal-fixture";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

const state = vi.hoisted(() => ({
  rtxCalls: [] as Array<{ systemPrompt?: string; config?: Record<string, unknown> }>,
  personality: {} as Record<string, unknown>,
}));

vi.mock("@/lib/agents/run-template-via-rtx", () => ({
  runTemplateViaRtx: vi.fn(async (input: { systemPrompt?: string; config?: Record<string, unknown> }) => {
    state.rtxCalls.push(input);
    return { success: true, workflowRunId: "run-playbook-parity", threadPath: "Signals/Contact Relationship Nurture" };
  }),
}));

vi.mock("@/lib/personality/status", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/personality/status")>();
  return {
    ...actual,
    getPersonalityBindingView: (dependencies: PersonalityStatusDependencies = {}) =>
      actual.getPersonalityBindingView({ ...dependencies, ...state.personality }),
  };
});

/**
 * #733 review: batch imports give every row the same one-second createdAt, so the preview and
 * dispatch tie-break on input order. The explore query used to order by primary/followers while the
 * dispatch reader returns insertion order, so the card could instruct one platform while the run
 * targeted another. The card's list keeps its display order and carries each identity's import order.
 */
describe("playbook preview and dispatch identity parity on tied imports (#733)", () => {
  let storageDir = "";

  beforeEach(async () => {
    resetCoreTables();
    resetPersonalityStore();
    resetWritingStore();
    state.rtxCalls.length = 0;
    storageDir = mkdtempSync(join(tmpdir(), "signals-dispatch-playbook-parity-"));
    const fixture = await seedDispatchFixture(storageDir, { voice: "approved", defaultTarget: "verified" });
    state.personality = fixture.personality;
  });

  afterEach(() => {
    rmSync(storageDir, { recursive: true, force: true });
  });

  function importLinkedInThenXWithTiedTimestamps(contactId: string, tag: string, options: { xPrimary?: boolean } = {}) {
    const createdAt = 1_700_000_000;
    createIdentity({
      contactId,
      platform: "linkedin",
      platformUserId: `li-${tag}`,
      platformHandle: `li-${tag}`,
      followersCount: 10,
      createdAt,
    });
    createIdentity({
      contactId,
      platform: "x",
      platformUserId: `x-${tag}`,
      platformHandle: `x-${tag}`,
      followersCount: 300,
      createdAt,
      isPrimary: options.xPrimary ? 1 : 0,
    });
  }

  function seedReadySharedPersona(contactId: string) {
    upsertPersona({
      contactId,
      confidence: 0.82,
      interests: ["Open source"],
      conversionTriggers: [],
      engagementFormats: [],
      scope: "shared",
    });
  }

  function renderAudienceCard(contactId: string) {
    const explore = getContactExploreCard(contactId);
    expect(explore).toBeDefined();
    return {
      explore: explore!,
      html: renderToStaticMarkup(createElement(ContactExploreCardView, { contactId, explore: explore! })),
    };
  }

  it("follow_back: the preview and the run share the first-imported identity when createdAt ties", async () => {
    const contact = createContact({ name: "Tied Followback", relationshipGoal: "follow_back" });
    importLinkedInThenXWithTiedTimestamps(contact.id, "fb");
    seedReadySharedPersona(contact.id);

    const { explore, html } = renderAudienceCard(contact.id);
    expect(explore.identities.map((identity) => identity.platform)).toEqual(["x", "linkedin"]);
    expect(getContactById(contact.id)!.identities.map((identity) => identity.platform)).toEqual(["linkedin", "x"]);

    await invokeAgentTool("dispatch_goal_tactic", { contactId: contact.id, goal: "follow_back" });

    expect(state.rtxCalls[0]?.config?.targetPlatform).toBe("linkedin");
    expect(html).toContain("Send a connection request to @li-fb");
    expect(html).not.toContain("Follow @x-fb from the acting profile");
  });

  // Gmail import adds a mailbox to contacts Signals already has, synced just now.
  it.each([
    { platform: "linkedin" as const, gmailPrimary: false, step: "Send a connection request to @social" },
    { platform: "linkedin" as const, gmailPrimary: true, step: "Send a connection request to @social" },
    { platform: "x" as const, gmailPrimary: false, step: "Follow @social" },
    { platform: "x" as const, gmailPrimary: true, step: "Follow @social" },
  ])("$platform with a later-synced Gmail identity (primary $gmailPrimary): both use $platform", async ({ platform, gmailPrimary, step }) => {
    if (platform === "x") {
      resetCoreTables();
      resetPersonalityStore();
      resetWritingStore();
      state.personality = (await seedDispatchFixture(storageDir, { voice: "approved", defaultTarget: "verified", platform })).personality;
    }
    const contact = createContact({ name: "Imported Mail", relationshipGoal: "follow_back" });
    createIdentity({ contactId: contact.id, platform, platformUserId: "social", platformHandle: "social", lastSyncedAt: 1_700_000_000 });
    createIdentity({
      contactId: contact.id,
      platform: "gmail",
      platformUserId: "u@example.com",
      platformHandle: "u@example.com",
      lastSyncedAt: 1_800_000_000,
      isPrimary: gmailPrimary ? 1 : 0,
    });
    seedReadySharedPersona(contact.id);

    const { html } = renderAudienceCard(contact.id);
    await invokeAgentTool("dispatch_goal_tactic", { contactId: contact.id, goal: "follow_back" });

    expect(state.rtxCalls[0]?.config?.targetPlatform).toBe(platform);
    expect(state.rtxCalls[0]?.systemPrompt).toContain('"handle": "@social"');
    expect(html).toContain(step);
    expect(html).not.toContain("@u@example.com");
  });

  it.each([
    { others: ["x", "linkedin"] as const, used: "linkedin" },
    { others: ["x"] as const, used: "gmail" },
  ])("a first-imported mailbox with $others, no X acting target: the run uses $used", async ({ others, used }) => {
    const contact = createContact({ name: "Mailbox First", relationshipGoal: "follow_back" });
    for (const platform of ["gmail", ...others] as const) {
      createIdentity({
        contactId: contact.id,
        platform,
        platformUserId: `first-${platform}`,
        platformHandle: `first-${platform}`,
        isPrimary: platform === "x" ? 1 : 0,
      });
    }

    await invokeAgentTool("dispatch_goal_tactic", { contactId: contact.id, goal: "follow_back" });

    expect(state.rtxCalls[0]?.config?.targetPlatform).toBe(used);
    const { systemPrompt } = state.rtxCalls[0]!;
    // A mailbox is no public profile, so the agent gets no handle of it (#743).
    if (used === "gmail") expect(systemPrompt).not.toContain('"handle"');
    else expect(systemPrompt).toContain(`"handle": "@first-${used}"`);
  });

  it("connect: the preview and the run share the eligible first-imported LinkedIn identity when createdAt ties and X is primary", async () => {
    const contact = createContact({ name: "Tied Connect", relationshipGoal: "connect" });
    importLinkedInThenXWithTiedTimestamps(contact.id, "cn", { xPrimary: true });
    seedReadySharedPersona(contact.id);

    const { explore, html } = renderAudienceCard(contact.id);
    expect(explore.identities.map((identity) => identity.platform)).toEqual(["x", "linkedin"]);
    expect(getContactById(contact.id)!.identities.map((identity) => identity.platform)).toEqual(["linkedin", "x"]);

    await invokeAgentTool("dispatch_goal_tactic", { contactId: contact.id, goal: "connect" });

    expect(state.rtxCalls[0]?.config?.targetPlatform).toBe("linkedin");
    expect(html).toContain("Send a connection request to @li-cn");
    expect(html).not.toContain("Connect is LinkedIn-only");
  });
});
