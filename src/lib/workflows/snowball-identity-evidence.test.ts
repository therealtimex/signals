import { rmSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { unavatarCooldownPath } from "@/lib/avatars/unavatar-cooldown";
import { runAvatarCacheSweep } from "@/lib/db/avatar-cache-sweep";
import { AVATAR_THROTTLE_COOLDOWN_SECONDS } from "@/lib/db/queries/profile-pipeline-backlog";
import { handleAttestSnowballLinkedInIdentity } from "@/lib/agent-tools/handlers";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import {
  countContacts,
  createContact,
  getContactById,
  updateContact,
} from "@/lib/db/queries/contacts";
import { createTemplate } from "@/lib/db/queries/workflow-templates";
import { createWorkflowRun, getWorkflowRun, updateWorkflowRun } from "@/lib/db/queries/workflows";
import { resetCoreTables } from "@/test/db";
import { createSnowballIdentityEvidenceRun as createSnowballRun } from "@/test/snowball-identity-evidence-run";
import {
  SNOWBALL_IDENTITY_EVIDENCE_RESULT_KEY,
  SNOWBALL_IDENTITY_PLATFORM_DATA_KEY,
  SNOWBALL_IDENTITY_SCOPE_TOKEN_CONFIG_KEY,
  SnowballIdentityEvidenceError,
  auditSnowballLinkedInIdentityEvidence,
  attestSnowballLinkedInIdentity,
  claimSnowballLinkedInEvidence,
} from "@/lib/workflows/snowball-identity-evidence";
import { buildNetworkSnowballTemplateConfig } from "@/lib/workflows/network-snowball";
import {
  acquireSessionLease,
  getSessionLease,
  releaseSessionLease,
} from "@/lib/leases/session-lease";
import { SNOWBALL_BROWSER_TARGET_CONFIG_KEY } from "@/lib/workflows/network-snowball-target";
import {
  listSnowballCandidates,
  recordSnowballCandidateFailure,
} from "@/lib/workflows/snowball-candidates";

const VIEWER_NAV_THUMB =
  "https://media.licdn.com/dms/image/v2/C5103AQHThgCA9BePxw/profile-displayphoto-shrink_100_100/0/1";
const VIEWER_TOP_CARD =
  "https://media.licdn.com/dms/image/v2/C5103AQHThgCA9BePxw/profile-displayphoto-shrink_400_400/0/1";
const JANE_TOP_CARD =
  "https://media.licdn.com/dms/image/v2/D4E03AQJaneAsset99/profile-displayphoto-shrink_400_400/0/1";

function observe(overrides: Partial<{
  finalUrl: string;
  authenticated: boolean;
  wrongOwner: boolean;
  visibleName: string;
  headline: string;
  topCardText: string;
  affiliationLine: string;
  experiencePreview: import("@/lib/workflows/snowball-identity-evidence").LinkedInExperiencePreview | null;
  unavailable: boolean;
  avatarUrl: string | null;
  sessionViewerAvatarUrl: string | null;
}> = {}) {
  return async () => ({
    finalUrl: "https://www.linkedin.com/in/jane-doe/?trk=public_profile",
    authenticated: true,
    visibleName: "Jane Doe",
    headline: "Founder & CEO at Acme, Inc.",
    topCardText: "Jane Doe Founder & CEO at Acme San Francisco",
    affiliationLine: "Acme, Inc. · Example University",
    experiencePreview: null,
    unavailable: false,
    avatarUrl: null,
    sessionViewerAvatarUrl: null,
    ...overrides,
  });
}

async function attest(
  scopeToken: string,
  overrides: Parameters<typeof observe>[0] = {},
) {
  return attestSnowballLinkedInIdentity(
    {
      snowballScopeToken: scopeToken,
      candidateName: "Jane Doe",
      candidateCompany: "Acme Inc.",
      candidateTitle: "Founder",
      profileUrl: "https://www.linkedin.com/in/guessed-jane/",
    },
    { observe: observe(overrides), now: () => 1_800_000_100 },
  );
}

async function attestCandidate(
  scopeToken: string,
  candidateName: string,
  overrides: Parameters<typeof observe>[0] = {},
) {
  return attestSnowballLinkedInIdentity(
    {
      snowballScopeToken: scopeToken,
      candidateName,
      candidateCompany: "Acme Inc.",
      candidateTitle: "Founder",
      profileUrl: "https://www.linkedin.com/in/guessed-jane/",
    },
    { observe: observe(overrides), now: () => 1_800_000_100 },
  );
}

describe("Snowball LinkedIn identity evidence", () => {
  beforeEach(() => {
    resetCoreTables();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    // The install-wide resolver cooldown lives outside SQLite, so a DB reset leaves it behind.
    rmSync(unavatarCooldownPath(), { force: true });
  });

  it("derives the persisted identity from the final browser URL before auto-commit", async () => {
    const { template, run, scopeToken, sessionName } = createSnowballRun();
    recordSnowballCandidateFailure({
      run,
      candidateName: "Jane Doe",
      candidateCompany: "Acme Inc.",
      candidateTitle: "Founder",
      profileUrl: "https://www.linkedin.com/in/guessed-jane/",
      reason: "profile_corroboration_missing",
      message: "The first pass did not show corroboration",
    });
    const evidence = await attest(scopeToken);

    const created = await invokeAgentTool("create_contact", {
      name: "Jane Doe",
      company: "Acme Inc.",
      title: "Founder",
      platform: "linkedin",
      platformUserId: "guessed-jane",
      platformHandle: "guessed-jane",
      platformUrl: "https://www.linkedin.com/in/guessed-jane/",
      avatarUrl: "https://unavatar.io/linkedin/user:jane-doe",
      identityEvidenceToken: evidence.identityEvidenceToken,
      workflowRunId: run.id,
      templateId: template.id,
    }) as { id: string };

    const contact = getContactById(created.id)!;
    expect(contact.createdWorkflowRunId).toBe(run.id);
    expect(contact.identities).toHaveLength(1);
    expect(contact.identities[0]).toMatchObject({
      platform: "linkedin",
      platformUserId: "jane-doe",
      platformHandle: "jane-doe",
      platformUrl: "https://www.linkedin.com/in/jane-doe/",
      displayName: "Jane Doe",
      headline: "Founder & CEO at Acme, Inc.",
    });
    const platformData = JSON.parse(contact.identities[0].platformData ?? "{}");
    expect(platformData[SNOWBALL_IDENTITY_PLATFORM_DATA_KEY]).toMatchObject({
      version: 1,
      workflowRunId: run.id,
      browserSessionName: sessionName,
      matchedSignals: expect.arrayContaining(["company:Acme Inc.", "title:Founder"]),
    });
    const ledger = JSON.parse(getWorkflowRun(run.id)?.result ?? "{}")[
      SNOWBALL_IDENTITY_EVIDENCE_RESULT_KEY
    ];
    expect(ledger).toEqual([
      expect.objectContaining({
        platformUserId: "jane-doe",
        contactId: created.id,
        identityId: contact.identities[0].id,
        consumedAt: expect.any(Number),
      }),
    ]);
    expect(auditSnowballLinkedInIdentityEvidence(
      getWorkflowRun(run.id)!,
      [created.id],
    )).toEqual({
      errors: [],
      auditedIdentityIds: [contact.identities[0].id],
    });
    expect(listSnowballCandidates({ workflowRunId: run.id }).data[0]).toMatchObject({
      status: "promoted",
      promotedContactId: contact.id,
      promotedIdentityId: contact.identities[0].id,
      promotedOrgId: contact.currentEmployment?.orgId,
    });
  });

  it("rejects direct Snowball create and upsert paths without evidence", async () => {
    const { template, run } = createSnowballRun();

    await expect(invokeAgentTool("create_contact", {
      name: "Bare LinkedIn Candidate",
      company: "Acme Inc.",
      title: "Investor",
      workflowRunId: run.id,
      templateId: template.id,
    })).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      details: { reason: "linkedin_identity_evidence_required" },
    });
    expect(countContacts()).toBe(0);

    await expect(invokeAgentTool("create_contact", {
      name: "Guessed Person",
      platform: "linkedin",
      platformUserId: "guessed-person",
      workflowRunId: run.id,
      templateId: template.id,
    })).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      details: { reason: "linkedin_identity_evidence_required" },
    });

    await expect(invokeAgentTool("create_contact", {
      name: "Unattributed Bypass",
      platform: "linkedin",
      platformUserId: "unattributed-bypass",
    })).rejects.toMatchObject({
      message: expect.stringContaining("Contacts → Add contact or Edit"),
      code: "VALIDATION_ERROR",
      details: { reason: "linkedin_identity_evidence_required" },
    });

    const contact = createContact(
      { name: "Guessed Person" },
      { tag: "agent:create_contact", workflowRunId: run.id, templateId: template.id },
    );
    await expect(invokeAgentTool("upsert_contact_identity", {
      contactId: contact.id,
      platform: "linkedin",
      platformUserId: "guessed-person",
      workflowRunId: run.id,
      templateId: template.id,
    })).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      details: { reason: "linkedin_identity_evidence_required" },
    });
    await expect(invokeAgentTool("upsert_contact_identity", {
      contactId: contact.id,
      platform: "linkedin",
      platformUserId: "unattributed-bypass",
    })).rejects.toMatchObject({
      message: expect.stringContaining("Contacts → Add contact or Edit"),
      details: { reason: "linkedin_identity_evidence_required" },
    });
    expect(getContactById(contact.id)?.identities).toHaveLength(0);
  });

  it("requires every accepted LinkedIn cohort contact to have run-bound evidence", () => {
    const { template, run } = createSnowballRun();
    const bareContact = createContact(
      { name: "Bare Candidate", company: "Acme Inc.", title: "Investor" },
      { tag: "agent:create_contact", workflowRunId: run.id, templateId: template.id },
    );

    expect(auditSnowballLinkedInIdentityEvidence(
      getWorkflowRun(run.id)!,
      [bareContact.id],
    )).toEqual({
      errors: [`snowball_linkedin_identity_missing:${bareContact.id}`],
      auditedIdentityIds: [],
    });
  });

  it("keeps bare contact creation available to X-only Snowball runs", async () => {
    const template = createTemplate({
      name: "Network Snowball",
      templateType: "prospecting",
      status: "active",
      config: JSON.stringify(buildNetworkSnowballTemplateConfig()),
    });
    const run = createWorkflowRun({
      templateId: template.id,
      workflowType: "search",
      status: "running",
      trigger: "template",
      config: JSON.stringify({
        ...buildNetworkSnowballTemplateConfig(),
        targetPlatform: "x",
        [SNOWBALL_BROWSER_TARGET_CONFIG_KEY]: {
          targetId: "target-x",
          platform: "x",
          source: "session",
          sessionName: "signals-publish",
          startUrl: "https://x.com/operator",
          expectedHandle: "@operator",
          verifiedHandle: "@operator",
          leaseId: "lease-x",
          leaseExpiresAt: Math.floor(Date.now() / 1_000) + 1_800,
          preparedAt: Math.floor(Date.now() / 1_000),
        },
      }),
    });

    const created = await invokeAgentTool("create_contact", {
      name: "X Candidate",
      company: "Acme Inc.",
      workflowRunId: run.id,
      templateId: template.id,
    }) as { id: string };

    expect(getContactById(created.id)).toMatchObject({
      name: "X Candidate",
      createdWorkflowRunId: run.id,
      identities: [],
    });
  });

  it("rejects mismatched, uncorroborated, and unauthenticated browser observations", async () => {
    const { scopeToken } = createSnowballRun();

    await expect(attest(scopeToken, { visibleName: "A Different Jane" })).rejects.toMatchObject({
      reason: "profile_name_mismatch",
    });
    await expect(attest(scopeToken, {
      headline: "Independent consultant",
      topCardText: "Jane Doe Independent consultant London",
      affiliationLine: "",
      experiencePreview: null,
    })).rejects.toMatchObject({ reason: "profile_corroboration_missing" });
    await expect(attest(scopeToken, {
      finalUrl: "https://www.linkedin.com/authwall?trk=profile",
      authenticated: false,
    })).rejects.toMatchObject({ reason: "profile_not_authenticated" });
  });

  it.each([
    ["Bryan Downie", "Bryan Downie, Ph.D."],
    ["Cathryn Lavery", "Cathryn Lavery, PhD"],
    ["Jane Doe", "Jane Doe, MBA, CFA"],
    ["Jane Doe", "Jane Doe PE"],
  ])("accepts post-nominal credential pair %s as %s", async (candidateName, visibleName) => {
    const { run, scopeToken } = createSnowballRun();

    await expect(attestCandidate(scopeToken, candidateName, { visibleName })).resolves.toMatchObject({
      workflowRunId: run.id,
      displayName: visibleName,
    });
  });

  it.each([
    ["uppercase MBA", "Jane Doe MBA"],
    ["comma-separated uppercase MBA", "Jane Doe, MBA"],
    ["comma-separated title-case Mba", "Jane Doe, Mba"],
    ["comma-separated lowercase mba", "Jane Doe, mba"],
    ["dotted M.B.A.", "Jane Doe M.B.A."],
  ])("accepts %s as MBA credential evidence", async (_label, visibleName) => {
    const { run, scopeToken } = createSnowballRun();

    await expect(attestCandidate(scopeToken, "Jane Doe", { visibleName })).resolves.toMatchObject({
      workflowRunId: run.id,
      displayName: visibleName,
    });
  });

  it.each(["Mba", "mba"])("treats plain %s without credential evidence as a surname", async (surname) => {
    const { scopeToken } = createSnowballRun();

    await expect(attestCandidate(scopeToken, "John Smith", {
      visibleName: `John Smith ${surname}`,
    })).rejects.toMatchObject({ reason: "profile_name_mismatch" });
  });

  it.each([
    ["Alexandra Burbey", "Alexandra (Lexi) Burbey"],
    ["Chris Liu", "Chris (Xiaochen) Liu"],
    ["Gustaf von Segebaden", "Gustaf (fd Hedborg) von Segebaden"],
    ["Dinh Van An", "Đinh Văn An"],
  ])("accepts equivalent name pair %s as %s", async (candidateName, visibleName) => {
    const { run, scopeToken } = createSnowballRun();

    await expect(attestCandidate(scopeToken, candidateName, { visibleName })).resolves.toMatchObject({
      workflowRunId: run.id,
      displayName: visibleName,
    });
  });

  it.each([
    ["Matt Shumer", "Matt Shumer • 2nd"],
    ["Zane Chee", "Zane Chee • 3rd+"],
    ["Julien Brissonneau", "Julien Brissonneau · 2nd"],
  ])("accepts LinkedIn degree suffix pair %s as %s", async (candidateName, visibleName) => {
    const { run, scopeToken } = createSnowballRun();

    await expect(attestCandidate(scopeToken, candidateName, { visibleName })).resolves.toMatchObject({
      workflowRunId: run.id,
      displayName: visibleName,
    });
  });

  it.each([
    ["Matt Shumer", "Matt Jones • 2nd"],
    ["Zane Chee", "Zane Chen • 3rd+"],
  ])("still rejects a different person behind a LinkedIn degree suffix: %s as %s", async (candidateName, visibleName) => {
    const { scopeToken } = createSnowballRun();

    await expect(attestCandidate(scopeToken, candidateName, { visibleName })).rejects.toMatchObject({
      reason: "profile_name_mismatch",
    });
  });

  it("quarantines distinct short surnames without recording evidence", async () => {
    const { run, scopeToken } = createSnowballRun();
    const observer = vi.fn(observe({ visibleName: "Alex Pe" }));

    await expect(handleAttestSnowballLinkedInIdentity(
      {
        snowballScopeToken: scopeToken,
        candidateName: "Alex Do",
        candidateCompany: "Acme Inc.",
        candidateTitle: "Founder",
        profileUrl: "https://www.linkedin.com/in/guessed-jane/",
      },
      {
        attest: (input) => attestSnowballLinkedInIdentity(input, {
          observe: observer,
          now: () => 1_800_000_100,
        }),
      },
    )).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      details: expect.objectContaining({ quarantined: true }),
    });

    expect(listSnowballCandidates({ workflowRunId: run.id }).data[0]).toMatchObject({
      failureReason: "profile_name_mismatch",
    });
    expect(JSON.parse(getWorkflowRun(run.id)?.result ?? "{}")[
      SNOWBALL_IDENTITY_EVIDENCE_RESULT_KEY
    ] ?? []).toEqual([]);
    expect(countContacts()).toBe(0);
  });

  it.each(["Sukarno", "王小明", "Alex DO"])("accepts the identical single-script or exact-cased name %s", async (name) => {
    const { run, scopeToken } = createSnowballRun();

    await expect(attestCandidate(scopeToken, name, { visibleName: name })).resolves.toMatchObject({
      workflowRunId: run.id,
      displayName: name,
    });
  });

  it.each([
    ["Alex Do", "Alex DO, PhD"],
    ["Alex Do", "Alex ĐỖ, MBA"],
    ["Minh Anh Do", "Minh Anh ĐỖ, Ph.D."],
  ])("accepts surname %s beside credentials as %s", async (name, visibleName) => {
    const { run, scopeToken } = createSnowballRun();

    await expect(attestCandidate(scopeToken, name, { visibleName })).resolves.toMatchObject({
      workflowRunId: run.id,
      displayName: visibleName,
    });
  });

  it("retains a non-ASCII uppercase surname as a wrong-person control", async () => {
    const { scopeToken } = createSnowballRun();

    await expect(attestCandidate(scopeToken, "Minh Anh", {
      visibleName: "Minh Anh ĐỖ",
    })).rejects.toMatchObject({ reason: "profile_name_mismatch" });
  });

  it("still rejects a genuinely different person after name normalization", async () => {
    const { scopeToken } = createSnowballRun();

    await expect(attestCandidate(scopeToken, "Jane Doe", {
      visibleName: "Jane Smith, Ph.D.",
    })).rejects.toMatchObject({ reason: "profile_name_mismatch" });
    await expect(attestCandidate(scopeToken, "Alexandra Burbey", {
      visibleName: "Alice (Lexi) Burbey",
    })).rejects.toMatchObject({ reason: "profile_name_mismatch" });
  });

  it("retries a transient navigation race once and recovers", async () => {
    const { run, scopeToken } = createSnowballRun();
    const observer = vi.fn()
      .mockRejectedValueOnce(new Error("Execution context was destroyed, most likely because of a navigation"))
      .mockImplementation(observe());

    await expect(attestSnowballLinkedInIdentity(
      {
        snowballScopeToken: scopeToken,
        candidateName: "Jane Doe",
        candidateCompany: "Acme Inc.",
        candidateTitle: "Founder",
        profileUrl: "https://www.linkedin.com/in/guessed-jane/",
      },
      { observe: observer, now: () => 1_800_000_100 },
    )).resolves.toMatchObject({ workflowRunId: run.id });
    expect(observer).toHaveBeenCalledTimes(2);
  });

  it("retries an authentication session hiccup once and recovers", async () => {
    const { run, scopeToken } = createSnowballRun();
    const observer = vi.fn()
      .mockImplementationOnce(async () => ({
        finalUrl: "https://www.linkedin.com/authwall?trk=profile",
        authenticated: false,
        visibleName: "",
        headline: "",
        topCardText: "",
        affiliationLine: "",
        experiencePreview: null,
        unavailable: false,
        avatarUrl: null,
        sessionViewerAvatarUrl: null,
      }))
      .mockImplementation(observe());

    await expect(attestSnowballLinkedInIdentity(
      {
        snowballScopeToken: scopeToken,
        candidateName: "Jane Doe",
        candidateCompany: "Acme Inc.",
        candidateTitle: "Founder",
        profileUrl: "https://www.linkedin.com/in/guessed-jane/",
      },
      { observe: observer, now: () => 1_800_000_100 },
    )).resolves.toMatchObject({ workflowRunId: run.id });
    expect(observer).toHaveBeenCalledTimes(2);
  });

  it("retries a browser-target lease loss once and recovers", async () => {
    const { run, scopeToken } = createSnowballRun();
    const observer = vi.fn()
      .mockRejectedValueOnce(new SnowballIdentityEvidenceError(
        "browser_target_unavailable",
        "The server-bound LinkedIn browser-session lease changed before identity evidence could be recorded.",
        { code: "LEASE_LOST" },
      ))
      .mockImplementation(observe());

    await expect(attestSnowballLinkedInIdentity(
      {
        snowballScopeToken: scopeToken,
        candidateName: "Jane Doe",
        candidateCompany: "Acme Inc.",
        candidateTitle: "Founder",
        profileUrl: "https://www.linkedin.com/in/guessed-jane/",
      },
      { observe: observer, now: () => 1_800_000_100 },
    )).resolves.toMatchObject({ workflowRunId: run.id });
    expect(observer).toHaveBeenCalledTimes(2);
  });

  it("fails a persistent authentication wall after exactly one retry", async () => {
    const { scopeToken } = createSnowballRun();
    const observer = vi.fn(observe({
      finalUrl: "https://www.linkedin.com/authwall?trk=profile",
      authenticated: false,
      visibleName: "",
      headline: "",
      topCardText: "",
      affiliationLine: "",
    }));

    await expect(attestSnowballLinkedInIdentity(
      {
        snowballScopeToken: scopeToken,
        candidateName: "Jane Doe",
        candidateCompany: "Acme Inc.",
        candidateTitle: "Founder",
        profileUrl: "https://www.linkedin.com/in/guessed-jane/",
      },
      { observe: observer, now: () => 1_800_000_100 },
    )).rejects.toMatchObject({ reason: "profile_not_authenticated" });
    expect(observer).toHaveBeenCalledTimes(2);
  });

  it("records a persistent transient execution failure only after the one retry", async () => {
    const { run, scopeToken } = createSnowballRun();
    const observer = vi.fn().mockRejectedValue(new Error("Timeout 30000ms exceeded"));

    await expect(handleAttestSnowballLinkedInIdentity(
      {
        snowballScopeToken: scopeToken,
        candidateName: "Jane Doe",
        candidateCompany: "Acme Inc.",
        candidateTitle: "Founder",
        profileUrl: "https://www.linkedin.com/in/guessed-jane/",
      },
      {
        attest: (input) => attestSnowballLinkedInIdentity(input, {
          observe: observer,
          now: () => 1_800_000_100,
        }),
      },
    )).rejects.toMatchObject({
      code: "EXECUTION_ERROR",
      details: expect.objectContaining({ quarantined: true }),
    });
    expect(observer).toHaveBeenCalledTimes(2);
    expect(listSnowballCandidates({ workflowRunId: run.id }).data[0]).toMatchObject({
      failureReason: "attestation_execution_error",
      attemptCount: 1,
    });
  });

  it("does not retry a genuine wrong-person mismatch", async () => {
    const { scopeToken } = createSnowballRun();
    const observer = vi.fn(observe({ visibleName: "A Different Jane" }));

    await expect(attestSnowballLinkedInIdentity(
      {
        snowballScopeToken: scopeToken,
        candidateName: "Jane Doe",
        candidateCompany: "Acme Inc.",
        candidateTitle: "Founder",
        profileUrl: "https://www.linkedin.com/in/guessed-jane/",
      },
      { observe: observer, now: () => 1_800_000_100 },
    )).rejects.toMatchObject({ reason: "profile_name_mismatch" });
    expect(observer).toHaveBeenCalledTimes(1);
  });

  it("does not retry a confirmed account-owner mismatch", async () => {
    const { scopeToken } = createSnowballRun();
    const observer = vi.fn(observe({
      authenticated: false,
      wrongOwner: true,
      visibleName: "",
      headline: "",
      topCardText: "",
      affiliationLine: "",
    }));

    await expect(attestSnowballLinkedInIdentity(
      {
        snowballScopeToken: scopeToken,
        candidateName: "Jane Doe",
        candidateCompany: "Acme Inc.",
        candidateTitle: "Founder",
        profileUrl: "https://www.linkedin.com/in/guessed-jane/",
      },
      { observe: observer, now: () => 1_800_000_100 },
    )).rejects.toMatchObject({
      reason: "profile_not_authenticated",
      details: expect.objectContaining({ ownerMismatch: true }),
    });
    expect(observer).toHaveBeenCalledTimes(1);
  });

  it("records observedProfile on quarantine when company corroboration fails", async () => {
    const { run, scopeToken } = createSnowballRun();
    const observation = observe({
      visibleName: "Hoang Le",
      headline: "Engineer at Vybe",
      topCardText: "Hoang Le Engineer at Vybe",
      affiliationLine: "Vybe",
      experiencePreview: {
        roleTitle: "Senior Engineer",
        roleCompany: "Vybe",
        snippet: "Senior Engineer · Vybe",
      },
    });
    await expect(
      handleAttestSnowballLinkedInIdentity(
        {
          snowballScopeToken: scopeToken,
          candidateName: "Hoang Le",
          candidateCompany: "Zalos",
          candidateTitle: "Co-Founder",
          profileUrl: "https://www.linkedin.com/in/hoangleitvn/",
        },
        {
          attest: (input) => attestSnowballLinkedInIdentity(input, {
            observe: observation,
            now: () => 1_800_000_200,
          }),
        },
      ),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    expect(listSnowballCandidates({ workflowRunId: run.id }).data[0]).toMatchObject({
      proposedCompany: "Zalos",
      failureReason: "profile_corroboration_missing",
      failureDetails: {
        observedProfile: {
          headline: "Engineer at Vybe",
          affiliationLine: "Vybe",
          experience: {
            roleTitle: "Senior Engineer",
            roleCompany: "Vybe",
            snippet: "Senior Engineer · Vybe",
          },
        },
      },
    });
  });

  it("binds direct create and upsert writes to the corroborated company and title", async () => {
    const { template, run, scopeToken } = createSnowballRun();
    const evidence = await attest(scopeToken);

    await expect(invokeAgentTool("create_contact", {
      name: "Jane Doe",
      company: "Different Company",
      title: "Founder",
      platform: "linkedin",
      identityEvidenceToken: evidence.identityEvidenceToken,
      workflowRunId: run.id,
      templateId: template.id,
    })).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      details: {
        reason: "evidence_candidate_mismatch",
        candidateField: "company",
      },
    });
    expect(countContacts()).toBe(0);

    const existing = createContact(
      {
        name: "Jane Doe",
        company: "Acme Inc.",
        title: "Chief Financial Officer",
      },
      { tag: "agent:create_contact", workflowRunId: run.id, templateId: template.id },
    );
    await expect(invokeAgentTool("upsert_contact_identity", {
      contactId: existing.id,
      platform: "linkedin",
      candidateCompany: "Acme Inc.",
      candidateTitle: "Founder",
      identityEvidenceToken: evidence.identityEvidenceToken,
      workflowRunId: run.id,
      templateId: template.id,
    })).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      details: {
        reason: "evidence_candidate_mismatch",
        candidateField: "title",
      },
    });
    expect(getContactById(existing.id)).toMatchObject({
      company: "Acme Inc.",
      title: "Chief Financial Officer",
      identities: [],
    });
    expect(JSON.parse(getWorkflowRun(run.id)?.result ?? "{}")[
      SNOWBALL_IDENTITY_EVIDENCE_RESULT_KEY
    ]).toEqual([
      expect.objectContaining({ consumedAt: null, contactId: null, identityId: null }),
    ]);
  });

  it("keeps accepted evidence valid when employment changes later", async () => {
    const { template, run, scopeToken } = createSnowballRun();
    const evidence = await attest(scopeToken);
    const created = await invokeAgentTool("create_contact", {
      name: "Jane Doe",
      company: "Acme Inc.",
      title: "Founder",
      platform: "linkedin",
      identityEvidenceToken: evidence.identityEvidenceToken,
      workflowRunId: run.id,
      templateId: template.id,
    }) as { id: string };

    updateContact(created.id, { title: "Chief Financial Officer" }, "test:context-drift");
    const identityId = getContactById(created.id)!.identities[0].id;
    expect(auditSnowballLinkedInIdentityEvidence(
      getWorkflowRun(run.id)!,
      [created.id],
    )).toEqual({
      errors: [],
      auditedIdentityIds: [identityId],
    });
    await expect(invokeAgentTool("upsert_contact_identity", {
      contactId: created.id,
      identityEvidenceToken: evidence.identityEvidenceToken,
      workflowRunId: run.id,
      templateId: template.id,
    })).resolves.toMatchObject({
      id: identityId,
      identityEvidenceReplay: true,
    });
  });

  it("binds tokens to one run and candidate and accepts exact replay", async () => {
    const first = createSnowballRun();
    const second = createSnowballRun();
    const evidence = await attest(first.scopeToken);

    await expect(invokeAgentTool("create_contact", {
      name: "Jane Doe",
      platform: "linkedin",
      identityEvidenceToken: evidence.identityEvidenceToken,
      workflowRunId: second.run.id,
      templateId: second.template.id,
    })).rejects.toMatchObject({
      details: { reason: "evidence_run_mismatch" },
    });

    await expect(invokeAgentTool("create_contact", {
      name: "Someone Else",
      platform: "linkedin",
      identityEvidenceToken: evidence.identityEvidenceToken,
      workflowRunId: first.run.id,
      templateId: first.template.id,
    })).rejects.toMatchObject({
      details: { reason: "evidence_candidate_mismatch" },
    });

    const created = await invokeAgentTool("create_contact", {
      name: "Jane Doe",
      company: "Acme Inc.",
      title: "Founder",
      platform: "linkedin",
      identityEvidenceToken: evidence.identityEvidenceToken,
      workflowRunId: first.run.id,
      templateId: first.template.id,
    }) as { id: string };
    const replay = await invokeAgentTool("create_contact", {
      name: "Jane Doe",
      company: "Acme Inc.",
      title: "Founder",
      platform: "linkedin",
      identityEvidenceToken: evidence.identityEvidenceToken,
      workflowRunId: first.run.id,
      templateId: first.template.id,
    }) as { id: string; identityEvidenceReplay: boolean };
    expect(replay).toMatchObject({ id: created.id, identityEvidenceReplay: true });
    expect(replay).not.toHaveProperty("avatarNotSaved");
    expect(await invokeAgentTool("create_contact", {
      name: "Jane Doe",
      company: "Acme Inc.",
      title: "Founder",
      platform: "linkedin",
      avatarUrl: "https:///a.png",
      identityEvidenceToken: evidence.identityEvidenceToken,
      workflowRunId: first.run.id,
      templateId: first.template.id,
    })).toMatchObject({
      identityEvidenceReplay: true,
      avatarNotSaved: { avatarUrl: "https:///a.png" },
      message: expect.stringMatching(/with a host\. A person can upload a picture on the contact's page\.$/),
    });
    const ledger = JSON.parse(getWorkflowRun(first.run.id)?.result ?? "{}")[
      SNOWBALL_IDENTITY_EVIDENCE_RESULT_KEY
    ];
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({
      contactId: created.id,
      identityId: expect.any(String),
      consumedAt: expect.any(Number),
    });
  });

  it("accepts fresh evidence for an identity whose latest marker belongs to another run", async () => {
    const first = createSnowballRun();
    const firstEvidence = await attest(first.scopeToken);
    const created = await invokeAgentTool("create_contact", {
      name: "Jane Doe",
      company: "Acme Inc.",
      title: "Founder",
      platform: "linkedin",
      identityEvidenceToken: firstEvidence.identityEvidenceToken,
      workflowRunId: first.run.id,
      templateId: first.template.id,
    }) as { id: string };
    const identityId = getContactById(created.id)!.identities[0].id;

    const second = createSnowballRun();
    const secondEvidence = await attest(second.scopeToken);
    const refreshed = await invokeAgentTool("create_contact", {
      name: "Jane Doe",
      company: "Acme Inc.",
      title: "Founder",
      platform: "linkedin",
      identityEvidenceToken: secondEvidence.identityEvidenceToken,
      workflowRunId: second.run.id,
      templateId: second.template.id,
    }) as { id: string; identityEvidenceReplay: boolean };

    expect(refreshed).toMatchObject({ id: created.id, identityEvidenceReplay: false });
    expect(auditSnowballLinkedInIdentityEvidence(
      getWorkflowRun(first.run.id)!,
      [created.id],
    )).toEqual({ errors: [], auditedIdentityIds: [identityId] });
    expect(auditSnowballLinkedInIdentityEvidence(
      getWorkflowRun(second.run.id)!,
      [created.id],
    )).toEqual({ errors: [], auditedIdentityIds: [identityId] });

    const oldReplay = await invokeAgentTool("create_contact", {
      name: "Jane Doe",
      company: "Acme Inc.",
      title: "Founder",
      platform: "linkedin",
      identityEvidenceToken: firstEvidence.identityEvidenceToken,
      workflowRunId: first.run.id,
      templateId: first.template.id,
    }) as { id: string; identityEvidenceReplay: boolean };
    expect(oldReplay).toMatchObject({ id: created.id, identityEvidenceReplay: true });
  });

  it("retains bound evidence when later observations exceed the unbound ledger cap", async () => {
    const { template, run, scopeToken } = createSnowballRun();
    const acceptedEvidence = await attest(scopeToken);
    const created = await invokeAgentTool("create_contact", {
      name: "Jane Doe",
      company: "Acme Inc.",
      title: "Founder",
      platform: "linkedin",
      identityEvidenceToken: acceptedEvidence.identityEvidenceToken,
      workflowRunId: run.id,
      templateId: template.id,
    }) as { id: string };

    for (let index = 0; index < 105; index += 1) {
      await attest(scopeToken);
    }

    const contact = getContactById(created.id)!;
    const ledger = JSON.parse(getWorkflowRun(run.id)?.result ?? "{}")[
      SNOWBALL_IDENTITY_EVIDENCE_RESULT_KEY
    ];
    expect(ledger).toHaveLength(101);
    expect(ledger).toContainEqual(expect.objectContaining({
      contactId: created.id,
      identityId: contact.identities[0].id,
      consumedAt: expect.any(Number),
    }));
    expect(auditSnowballLinkedInIdentityEvidence(
      getWorkflowRun(run.id)!,
      [created.id],
    )).toEqual({ errors: [], auditedIdentityIds: [contact.identities[0].id] });
  });

  it("rejects expired evidence before a Snowball write can consume it", async () => {
    const { template, run, scopeToken } = createSnowballRun();
    const evidence = await attest(scopeToken);

    try {
      claimSnowballLinkedInEvidence({
        identityEvidenceToken: evidence.identityEvidenceToken,
        candidateName: "Jane Doe",
        candidateCompany: "Acme Inc.",
        candidateTitle: "Founder",
        workflowRunId: run.id,
        templateId: template.id,
        now: 1_800_001_001,
      });
      throw new Error("Expected expired Snowball identity evidence to be rejected.");
    } catch (error) {
      expect(error).toBeInstanceOf(SnowballIdentityEvidenceError);
      expect(error).toMatchObject({ reason: "evidence_expired" });
    }
  });

  it("rejects malformed partial evidence bindings", async () => {
    const { template, run, scopeToken } = createSnowballRun();
    const evidence = await attest(scopeToken);
    const result = JSON.parse(getWorkflowRun(run.id)?.result ?? "{}") as Record<string, unknown>;
    const ledger = result[SNOWBALL_IDENTITY_EVIDENCE_RESULT_KEY] as Array<Record<string, unknown>>;
    updateWorkflowRun(run.id, {
      result: JSON.stringify({
        ...result,
        [SNOWBALL_IDENTITY_EVIDENCE_RESULT_KEY]: [{
          ...ledger[0],
          consumedAt: 1_800_000_200,
          contactId: "contact-partial",
          identityId: null,
        }],
      }),
    });

    expect(() => claimSnowballLinkedInEvidence({
      identityEvidenceToken: evidence.identityEvidenceToken,
      candidateName: "Jane Doe",
      candidateCompany: "Acme Inc.",
      candidateTitle: "Founder",
      workflowRunId: run.id,
      templateId: template.id,
    })).toThrow(expect.objectContaining({ reason: "evidence_invalid" }));
  });

  it("binds the attested top-card avatar and drops a session-viewer navbar thumb", async () => {
    const { template, run, scopeToken } = createSnowballRun();
    const evidence = await attest(scopeToken, {
      avatarUrl: JANE_TOP_CARD,
      sessionViewerAvatarUrl: VIEWER_NAV_THUMB,
    });
    expect(evidence.avatarUrl).toBe(JANE_TOP_CARD);

    const created = await invokeAgentTool("create_contact", {
      name: "Jane Doe",
      company: "Acme Inc.",
      title: "Founder",
      platform: "linkedin",
      avatarUrl: VIEWER_NAV_THUMB,
      identityEvidenceToken: evidence.identityEvidenceToken,
      workflowRunId: run.id,
      templateId: template.id,
    }) as { id: string };

    const contact = getContactById(created.id)!;
    expect(contact.identities[0].avatarUrl).toBe(JANE_TOP_CARD);
  });

  function expectNotTaken(answer: unknown) {
    const reason = "it is one of LinkedIn's small pictures (50 or 100 pixels) or the picture of the signed-in account";
    expect(answer).toMatchObject({
      avatarNotSaved: { reason },
      message: expect.stringMatching(/the picture of the signed-in account\. A person can upload a picture on the contact's page\.$/),
    });
  }

  it.each([["a new", false], ["a known", true]])(
    "names only the upload when an invalid address came with evidence for %s contact", async (_who, isExisting) => {
      if (isExisting) createContact({ name: "Jane Doe", company: "Acme Inc.", title: "Founder" });
      const { template, run, scopeToken } = createSnowballRun();
      const evidence = await attest(scopeToken, { avatarUrl: VIEWER_TOP_CARD, sessionViewerAvatarUrl: VIEWER_NAV_THUMB });
      const sent = {
        name: "Jane Doe", company: "Acme Inc.", title: "Founder", platform: "linkedin",
        identityEvidenceToken: evidence.identityEvidenceToken, workflowRunId: run.id, templateId: template.id,
      };
      const answer = await invokeAgentTool("create_contact", { ...sent, avatarUrl: "https:///a.png" }) as { id: string };
      expect(answer).toMatchObject({
        isExisting,
        avatarNotSaved: { avatarUrl: "https:///a.png" },
        message: expect.stringMatching(/with a host\. A person can upload a picture on the contact's page\.$/),
      });
      // Why no call is named: the evidence is used up, so the same call with a good address adds no picture.
      expect(await invokeAgentTool("create_contact", { ...sent, avatarUrl: "https://example.test/jane.png" }))
        .toMatchObject({ id: answer.id, identityEvidenceReplay: true });
      expect(getContactById(answer.id)!.identities[0].avatarUrl).toBeNull();
    },
  );

  it("drops an attested CDN photo that collides with the session viewer's asset", async () => {
    const { template, run, scopeToken } = createSnowballRun();
    const evidence = await attest(scopeToken, {
      avatarUrl: VIEWER_TOP_CARD,
      sessionViewerAvatarUrl: VIEWER_NAV_THUMB,
    });
    expect(evidence.avatarUrl).toBeNull();

    const created = await invokeAgentTool("create_contact", {
      name: "Jane Doe",
      company: "Acme Inc.",
      title: "Founder",
      platform: "linkedin",
      avatarUrl: VIEWER_TOP_CARD,
      identityEvidenceToken: evidence.identityEvidenceToken,
      workflowRunId: run.id,
      templateId: template.id,
    }) as { id: string };

    const contact = getContactById(created.id)!;
    expect(contact.identities[0].avatarUrl).toBeNull();
    expectNotTaken(created);
  });

  it("drops a navbar thumbnail when attestation did not bind a top-card photo", async () => {
    const { template, run, scopeToken } = createSnowballRun();
    const evidence = await attest(scopeToken, {
      avatarUrl: VIEWER_NAV_THUMB,
      sessionViewerAvatarUrl: VIEWER_NAV_THUMB,
    });
    expect(evidence.avatarUrl).toBeNull();

    const created = await invokeAgentTool("create_contact", {
      name: "Jane Doe",
      company: "Acme Inc.",
      title: "Founder",
      platform: "linkedin",
      avatarUrl: VIEWER_NAV_THUMB,
      identityEvidenceToken: evidence.identityEvidenceToken,
      workflowRunId: run.id,
      templateId: template.id,
    }) as { id: string };

    const contact = getContactById(created.id)!;
    expect(contact.identities[0].avatarUrl).toBeNull();
    expectNotTaken(created);
  });

  it.each(["create_contact", "upsert_contact_identity"] as const)(
    "%s excludes the viewer asset from both auto lookup and the sweep retry", async tool => {
      const contact = createContact({
        name: "Jane Doe", company: "Acme Inc.", title: "Founder",
        metadata: JSON.stringify({ legacyAvatarUrl: VIEWER_TOP_CARD }),
      });
      const { run, scopeToken } = createSnowballRun();
      const evidence = await attest(scopeToken, { avatarUrl: null, sessionViewerAvatarUrl: VIEWER_NAV_THUMB });
      const attempts: string[] = [];
      let available = false;
      const fetch = vi.fn(async (url: string) => {
        attempts.push(String(url));
        if (String(url).startsWith("https://unavatar.io/") && !available) throw new Error("offline");
        return new Response("fixture", { headers: { "content-type": "image/png" } });
      });
      vi.stubGlobal("fetch", fetch);
      const result = await invokeAgentTool(tool, {
        contactId: contact.id, name: "Jane Doe", company: "Acme Inc.", title: "Founder",
        platform: "linkedin", avatarUrl: "auto", identityEvidenceToken: evidence.identityEvidenceToken,
        workflowRunId: run.id, platformData: { photoUrl: VIEWER_TOP_CARD },
      });
      await new Promise(resolve => setImmediate(resolve));
      expect(attempts).not.toContain(VIEWER_TOP_CARD);
      expect(result).toMatchObject({ avatarOutcome: "queued" });
      expect(attempts.length).toBeGreaterThan(0);

      available = true;
      attempts.length = 0;
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + (AVATAR_THROTTLE_COOLDOWN_SECONDS + 2) * 1000);
      const sweep = await runAvatarCacheSweep({ fetchImpl: fetch as typeof globalThis.fetch });
      expect(sweep.cached).toBe(1);
      expect(attempts).not.toContain(VIEWER_TOP_CARD);
      expect(attempts).toEqual([expect.stringMatching(/^https:\/\/unavatar\.io\/linkedin\//)]);
    },
  );

  it("drops a larger CDN photo that collides with the session viewer's asset", async () => {
    const { template, run, scopeToken } = createSnowballRun();
    const evidence = await attest(scopeToken, {
      avatarUrl: null,
      sessionViewerAvatarUrl: VIEWER_NAV_THUMB,
    });

    const created = await invokeAgentTool("create_contact", {
      name: "Jane Doe",
      company: "Acme Inc.",
      title: "Founder",
      platform: "linkedin",
      avatarUrl: VIEWER_TOP_CARD,
      identityEvidenceToken: evidence.identityEvidenceToken,
      workflowRunId: run.id,
      templateId: template.id,
    }) as { id: string };

    const contact = getContactById(created.id)!;
    expect(contact.identities[0].avatarUrl).toBeNull();
  });

  it("drops a scale_100_100 caller thumb when attestation did not bind a top-card photo", async () => {
    const viewerScale =
      "https://media.licdn.com/dms/image/v2/C5103AQHThgCA9BePxw/profile-displayphoto-scale_100_100/0/1";
    const { template, run, scopeToken } = createSnowballRun();
    const evidence = await attest(scopeToken, {
      avatarUrl: null,
      sessionViewerAvatarUrl: null,
    });

    const created = await invokeAgentTool("create_contact", {
      name: "Jane Doe",
      company: "Acme Inc.",
      title: "Founder",
      platform: "linkedin",
      avatarUrl: viewerScale,
      identityEvidenceToken: evidence.identityEvidenceToken,
      workflowRunId: run.id,
      templateId: template.id,
    }) as { id: string };

    const contact = getContactById(created.id)!;
    expect(contact.identities[0].avatarUrl).toBeNull();
  });

  it("rejects an avatar resolver slug that differs from the attested identity", async () => {
    const { template, run, scopeToken } = createSnowballRun();
    const evidence = await attest(scopeToken);

    await expect(invokeAgentTool("create_contact", {
      name: "Jane Doe",
      company: "Acme Inc.",
      title: "Founder",
      platform: "linkedin",
      avatarUrl: "https://unavatar.io/linkedin/user:guessed-jane",
      identityEvidenceToken: evidence.identityEvidenceToken,
      workflowRunId: run.id,
      templateId: template.id,
    })).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      message: "A LinkedIn Unavatar URL must use the exact profile slug derived from browser evidence.",
    });
  });

  it("fails closed when the scope token belongs to another dispatch", async () => {
    const first = createSnowballRun();
    const second = createSnowballRun();
    await expect(attestSnowballLinkedInIdentity(
      {
        snowballScopeToken: `${first.run.id}.${second.scopeToken.split(".").at(-1)}`,
        candidateName: "Jane Doe",
        candidateCompany: "Acme",
        profileUrl: "https://www.linkedin.com/in/jane-doe/",
      },
      { observe: observe() },
    )).rejects.toBeInstanceOf(SnowballIdentityEvidenceError);
  });

  it("rejects attestation before browser navigation when the bound lease is gone", async () => {
    const { run, scopeToken } = createSnowballRun();
    const config = JSON.parse(run.config ?? "{}") as Record<string, unknown>;
    const target = config[SNOWBALL_BROWSER_TARGET_CONFIG_KEY] as { leaseId: string };
    releaseSessionLease(target.leaseId);
    const observer = vi.fn(observe());

    await expect(attestSnowballLinkedInIdentity(
      {
        snowballScopeToken: scopeToken,
        candidateName: "Jane Doe",
        candidateCompany: "Acme Inc.",
        candidateTitle: "Founder",
        profileUrl: "https://www.linkedin.com/in/jane-doe/",
      },
      { observe: observer },
    )).rejects.toMatchObject({ reason: "browser_target_unavailable" });
    expect(observer).not.toHaveBeenCalled();
  });

  it("recovers an expired same-owner lease and persists the replacement binding", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-19T12:00:00Z"));
    const { run, scopeToken, lease } = createSnowballRun();
    vi.advanceTimersByTime(1_801_000);

    await attest(scopeToken);

    const recovered = JSON.parse(getWorkflowRun(run.id)?.config ?? "{}")[
      SNOWBALL_BROWSER_TARGET_CONFIG_KEY
    ] as { leaseId: string; leaseExpiresAt: number };
    expect(recovered.leaseId).not.toBe(lease.leaseId);
    expect(recovered.leaseExpiresAt).toBeGreaterThan(Math.floor(Date.now() / 1_000));
    await expect(attest(scopeToken)).resolves.toMatchObject({
      workflowRunId: run.id,
      platform: "linkedin",
    });
  });

  it("renews the existing lease at the exact expiry boundary", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-19T12:00:00Z"));
    const { run, scopeToken, lease } = createSnowballRun();
    vi.advanceTimersByTime(1_800_000);

    await attest(scopeToken);

    const renewed = JSON.parse(getWorkflowRun(run.id)?.config ?? "{}")[
      SNOWBALL_BROWSER_TARGET_CONFIG_KEY
    ] as { leaseId: string; leaseExpiresAt: number };
    expect(renewed.leaseId).toBe(lease.leaseId);
    expect(renewed.leaseExpiresAt).toBe(Math.floor(Date.now() / 1_000) + 1_800);
  });

  it("adopts a current same-owner replacement but never steals another holder", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-19T12:00:00Z"));
    const { run, scopeToken, connection, target, lease } = createSnowballRun();
    vi.advanceTimersByTime(1_801_000);
    const replacement = acquireSessionLease(connection.id, {
      holder: `network-snowball:${run.id}`,
      targetId: target.id,
      intent: "browse",
      ttlSeconds: 1_800,
    });
    expect(replacement.leaseId).not.toBe(lease.leaseId);

    await attest(scopeToken);
    expect(
      (JSON.parse(getWorkflowRun(run.id)?.config ?? "{}")[
        SNOWBALL_BROWSER_TARGET_CONFIG_KEY
      ] as { leaseId: string }).leaseId,
    ).toBe(replacement.leaseId);

    vi.advanceTimersByTime(1_801_000);
    const competing = acquireSessionLease(connection.id, {
      holder: "network-snowball:another-run",
      targetId: target.id,
      intent: "browse",
      ttlSeconds: 1_800,
    });
    const observer = vi.fn(observe());
    await expect(attestSnowballLinkedInIdentity(
      {
        snowballScopeToken: scopeToken,
        candidateName: "Jane Doe",
        candidateCompany: "Acme Inc.",
        candidateTitle: "Founder",
        profileUrl: "https://www.linkedin.com/in/jane-doe/",
      },
      { observe: observer },
    )).rejects.toMatchObject({
      reason: "browser_target_unavailable",
      details: expect.objectContaining({ holder: "network-snowball:another-run" }),
    });
    expect(observer).not.toHaveBeenCalled();
    expect(getSessionLease(connection.id)?.leaseId).toBe(competing.leaseId);
  });

  it("records no evidence when the run completes during browser observation", async () => {
    const { run, scopeToken } = createSnowballRun();
    const observer = vi.fn(async () => {
      updateWorkflowRun(run.id, { status: "completed" });
      return observe()();
    });

    await expect(attestSnowballLinkedInIdentity(
      {
        snowballScopeToken: scopeToken,
        candidateName: "Jane Doe",
        candidateCompany: "Acme Inc.",
        candidateTitle: "Founder",
        profileUrl: "https://www.linkedin.com/in/jane-doe/",
      },
      { observe: observer },
    )).rejects.toMatchObject({ reason: "run_not_active" });
    expect(JSON.parse(getWorkflowRun(run.id)?.result ?? "{}"))
      .not.toHaveProperty(SNOWBALL_IDENTITY_EVIDENCE_RESULT_KEY);
  });

  it("records no evidence when ownership changes during browser observation", async () => {
    const { run, scopeToken, connection, target, lease } = createSnowballRun();
    const observer = vi.fn(async () => {
      releaseSessionLease(lease.leaseId);
      acquireSessionLease(connection.id, {
        holder: "network-snowball:successor",
        targetId: target.id,
        intent: "browse",
        ttlSeconds: 1_800,
      });
      return observe()();
    });

    await expect(attestSnowballLinkedInIdentity(
      {
        snowballScopeToken: scopeToken,
        candidateName: "Jane Doe",
        candidateCompany: "Acme Inc.",
        candidateTitle: "Founder",
        profileUrl: "https://www.linkedin.com/in/jane-doe/",
      },
      { observe: observer },
    )).rejects.toMatchObject({ reason: "browser_target_unavailable" });
    expect(JSON.parse(getWorkflowRun(run.id)?.result ?? "{}"))
      .not.toHaveProperty(SNOWBALL_IDENTITY_EVIDENCE_RESULT_KEY);
  });

  it("preserves evidence from concurrent attestations", async () => {
    const { run, scopeToken } = createSnowballRun();
    await Promise.all([attest(scopeToken), attest(scopeToken)]);

    expect(
      JSON.parse(getWorkflowRun(run.id)?.result ?? "{}")[
        SNOWBALL_IDENTITY_EVIDENCE_RESULT_KEY
      ],
    ).toHaveLength(2);
  });
});
