import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { PATCH as updateCandidateRoute } from "@/app/api/snowball-candidates/[id]/route";
import { handleAttestSnowballLinkedInIdentity, handleCreateContact } from "@/lib/agent-tools/handlers";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { AgentToolError } from "@/lib/agent-tools/types";
import { db } from "@/lib/db/client";
import { scheduledJobs, snowballCandidates } from "@/lib/db/schema";
import { createContact, getContactById } from "@/lib/db/queries/contacts";
import { createIdentity } from "@/lib/db/queries/identities";
import { createMediaAsset } from "@/lib/db/queries/media";
import { createMediaAttachment } from "@/lib/db/queries/media-attachments";
import { getSystemTemplateByName } from "@/lib/db/queries/workflow-templates";
import { getWorkflowRun } from "@/lib/db/queries/workflows";
import { CONTACT_PROFILE_PIPELINE_TEMPLATE_NAME, seedTemplates } from "@/lib/db/seed-templates";
import { runPipelineTemplate } from "@/lib/workflows/pipeline/run-pipeline-template";
import { listSnowballCandidates } from "@/lib/workflows/snowball-candidates";
import {
  attestSnowballLinkedInIdentity,
  type LinkedInProfileObservation,
} from "@/lib/workflows/snowball-identity-evidence";
import { resetCoreTables } from "@/test/db";
import { createSnowballIdentityEvidenceRun } from "@/test/snowball-identity-evidence-run";

const PROFILE = "https://www.linkedin.com/in/jane-doe/";
const photo = (asset: string, size = 400, query = "") =>
  `https://media.licdn.com/dms/image/v2/${asset}/profile-displayphoto-shrink_${size}_${size}/0/1${query}`;
const JANE = photo("D4E03AQJaneAsset99");
const VIEWER = "C5103AQHThgCA9BePxw";

/** A profile page whose company and role don't match what the agent proposed. */
const PAGE: LinkedInProfileObservation = {
  finalUrl: PROFILE,
  authenticated: true,
  visibleName: "Jane Doe",
  headline: "Engineer at Vybe",
  topCardText: "Jane Doe Engineer at Vybe",
  affiliationLine: "Vybe",
  experiencePreview: null,
  avatarUrl: JANE,
  sessionViewerAvatarUrl: photo(VIEWER, 100),
};

let run: ReturnType<typeof createSnowballIdentityEvidenceRun>;
const fetchSpy = vi.fn<(url: string | URL | Request) => Promise<Response>>();

/** Runs the identity check the way the agent tool does. It fails; returns what the agent got. */
async function failCheck(page: Partial<LinkedInProfileObservation> = {}): Promise<AgentToolError> {
  const error = await handleAttestSnowballLinkedInIdentity(
    {
      snowballScopeToken: run.scopeToken,
      candidateName: "Jane Doe",
      candidateCompany: "Acme",
      candidateTitle: "Founder",
      profileUrl: PROFILE,
    },
    {
      attest: (input) =>
        attestSnowballLinkedInIdentity(input, { observe: async () => ({ ...PAGE, ...page }) }),
    },
  ).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(AgentToolError);
  return error as AgentToolError;
}

const candidateId = () => listSnowballCandidates({ workflowRunId: run.run.id }).data[0]!.id;

/** Confirms the quarantined person as the review dialog does, and returns the contact. */
async function promote(changes: Record<string, unknown> = {}) {
  const response = await updateCandidateRoute(
    new Request("http://signals.local", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "promote", confirmed: true, profileUrl: PROFILE, ...changes }),
    }),
    { params: Promise.resolve({ id: candidateId() }) },
  );
  expect(response.status).toBe(200);
  const body = await response.json() as { status: string; promotedContactId: string };
  expect(body.status).toBe("promoted");
  return getContactById(body.promotedContactId)!;
}

describe("picture of a person promoted from quarantine", () => {
  beforeEach(() => {
    resetCoreTables();
    // As in an installed app: nothing fetches a picture later on its own.
    vi.stubEnv("SIGNALS_SCHEDULER_ENABLED", "0");
    vi.stubGlobal("fetch", fetchSpy);
    fetchSpy.mockReset();
    fetchSpy.mockRejectedValue(new Error("no network call is expected here"));
    run = createSnowballIdentityEvidenceRun();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it.each([
    ["profile_corroboration_missing", {}],
    ["profile_name_mismatch", { visibleName: "Janet Roe" }],
    ["profile_name_missing", { visibleName: "" }],
  ])("is the one the failed check saw (%s)", async (reason, page) => {
    await failCheck(page);
    expect(listSnowballCandidates().data[0]!.failureReason).toBe(reason);

    const contact = await promote();
    expect(contact.resolvedAvatarUrl).toBe(JANE);
    expect(contact.identities).toMatchObject([{ platformUserId: "jane-doe", avatarUrl: JANE }]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(db.select().from(scheduledJobs).all()).toHaveLength(0);
  });

  it("is still used when the address is only written differently", async () => {
    await failCheck();
    const contact = await promote({ profileUrl: "https://linkedin.com/in/Jane-Doe?trk=search" });
    expect(contact.resolvedAvatarUrl).toBe(JANE);
  });

  it("isn't used when the profile address is corrected", async () => {
    await failCheck();
    const contact = await promote({ profileUrl: "https://www.linkedin.com/in/other-jane/" });
    expect(contact.identities).toMatchObject([{ platformUserId: "other-jane", avatarUrl: null }]);
    expect(contact.resolvedAvatarUrl).toBeNull();
  });

  it.each([PROFILE, "https://www.linkedin.com/in/someone-else/"])(
    "isn't used when the check ended on another profile (promoted as %s)",
    async (profileUrl) => {
      await failCheck({ finalUrl: "https://www.linkedin.com/in/someone-else/" });
      expect((await promote({ profileUrl })).resolvedAvatarUrl).toBeNull();
    },
  );

  it.each([
    ["the signed-in viewer's photo", { avatarUrl: photo(VIEWER, 400) }],
    ["a navigation bar thumbnail", { avatarUrl: photo("D4E03AQJaneAsset99", 100) }],
    ["no photo", { avatarUrl: null }],
    ["a page that isn't signed in", { authenticated: false }],
    ["a page that doesn't exist", { unavailable: true }],
  ])("stays empty for %s", async (_case, page) => {
    await failCheck(page);
    expect(db.select().from(snowballCandidates).all()[0]!.failureDetails).not.toContain("licdn");
    expect((await promote()).resolvedAvatarUrl).toBeNull();
  });

  it("isn't stored once the address has expired, so a later lookup can still find one", async () => {
    const now = Math.floor(Date.now() / 1_000);
    await failCheck({ avatarUrl: photo("D4E03AQJaneAsset99", 400, `?e=${now - 1}&v=beta&t=x`) });
    const contact = await promote();
    expect(contact.identities).toMatchObject([{ avatarUrl: null }]);
    expect(contact.resolvedAvatarUrl).toBeNull();
  });

  it("is used while the address still works", async () => {
    const now = Math.floor(Date.now() / 1_000);
    const avatarUrl = photo("D4E03AQJaneAsset99", 400, `?e=${now + 3_600}&v=beta&t=x`);
    await failCheck({ avatarUrl });
    expect((await promote()).resolvedAvatarUrl).toBe(avatarUrl);
  });

  it("survives a later failure that never read the page, and follows one that did", async () => {
    await failCheck();
    await failCheck({ authenticated: false });
    const saved = () => db.select().from(snowballCandidates).all()[0]!.failureDetails;
    expect(saved()).toContain(JANE);

    const newer = photo("D4E03AQNewerAsset1");
    await failCheck({ avatarUrl: newer });
    expect(saved()).toContain(newer);
    await failCheck({ avatarUrl: null });
    expect(saved()).not.toContain("licdn");
  });

  it("never blocks the promotion when the saved value is damaged", async () => {
    await failCheck();
    for (const observedPicture of ["x", { url: 1, profileUrl: PROFILE }, { url: JANE, profileUrl: "?" }]) {
      db.update(snowballCandidates)
        .set({
          status: "identity_unverified",
          failureDetails: JSON.stringify({ observedPicture }),
        })
        .where(eq(snowballCandidates.id, candidateId()))
        .run();
      expect((await promote()).resolvedAvatarUrl).toBeNull();
    }
  });

  it("is used for an existing contact only when that shows no picture", async () => {
    const existing = createContact({ name: "Jane Existing" });
    const account = { contactId: existing.id, platform: "linkedin" as const, isActive: 1 };
    createIdentity({ ...account, platformUserId: "jane-doe" });
    await failCheck();
    const contact = await promote();
    expect(contact.id).toBe(existing.id);
    expect(contact.resolvedAvatarUrl).toBe(JANE);

    run = createSnowballIdentityEvidenceRun();
    await failCheck({ avatarUrl: photo("D4E03AQNewerAsset1") });
    expect((await promote()).resolvedAvatarUrl).toBe(JANE);
  });

  it("doesn't replace the picture an existing contact shows from another account", async () => {
    const shown = "https://pbs.twimg.com/profile_images/1/jane.jpg";
    const existing = createContact({ name: "Jane Existing" });
    createIdentity({ contactId: existing.id, platform: "linkedin", platformUserId: "jane-doe", isActive: 1, isPrimary: 1 });
    createIdentity({ contactId: existing.id, platform: "x", platformUserId: "x-jane", avatarUrl: shown, isActive: 1 });
    expect(getContactById(existing.id)!.resolvedAvatarUrl).toBe(shown);

    await failCheck();
    const contact = await promote();
    expect(contact.id).toBe(existing.id);
    expect(contact.resolvedAvatarUrl).toBe(shown);
  });

  it("isn't added to an existing contact that shows an uploaded picture", async () => {
    const existing = createContact({ name: "Jane Existing" });
    createIdentity({ contactId: existing.id, platform: "linkedin", platformUserId: "jane-doe", isActive: 1 });
    const upload = createMediaAsset({ filename: "jane.png", storagePath: "jane.png", mimeType: "image/png", fileSize: 5 });
    createMediaAttachment({ mediaAssetId: upload.id, parentType: "contact", parentId: existing.id, role: "avatar" });

    await failCheck();
    const contact = await promote();
    expect(contact.resolvedAvatarUrl).toBe(`/api/media/${upload.id}`);
    expect(contact.identities).toMatchObject([{ platformUserId: "jane-doe", avatarUrl: null }]);
  });

  it.each([
    ["keeps the picture given at creation", "https://example.test/jane.png", "https://example.test/jane.png", null],
    ["gets the saved one when creation gave no picture", undefined, JANE, JANE],
    ["gets the saved one when the picture given at creation can't be shown", "file:///jane.png", JANE, JANE],
  ])("a contact added by hand during the run %s (#561)", async (_case, given, shown, onAccount) => {
    // The manual path of #561: no platform fields while the run is active, the account comes later.
    const created = await handleCreateContact({ name: "Jane Existing", avatarUrl: given });
    createIdentity({ contactId: created.id, platform: "linkedin", platformUserId: "jane-doe", isActive: 1 });

    await failCheck();
    const contact = await promote();
    expect(contact.id).toBe(created.id);
    expect(contact.resolvedAvatarUrl).toBe(shown);
    expect(contact.identities).toMatchObject([{ platformUserId: "jane-doe", avatarUrl: onAccount }]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("isn't handed to the agent, whose check failed", async () => {
    const error = await failCheck();
    expect(JSON.stringify(error.details)).not.toContain("licdn");
    const listed = await invokeAgentTool("list_snowball_candidates", { workflowRunId: run.run.id });
    expect(JSON.stringify(listed)).toContain("Engineer at Vybe");
    expect(JSON.stringify(listed)).not.toContain("licdn");
  });

  it("can be filled in for people promoted earlier with the Contact profile pipeline", async () => {
    await failCheck({ avatarUrl: null });
    const contact = await promote();
    expect(contact.resolvedAvatarUrl).toBeNull();

    seedTemplates();
    fetchSpy.mockImplementation(async (url) =>
      String(url) === "https://unavatar.io/linkedin/user:jane-doe"
        ? new Response("image", { headers: { "content-type": "image/png" } })
        : new Response(null, { status: 404 }));
    const result = await runPipelineTemplate({
      templateId: getSystemTemplateByName(CONTACT_PROFILE_PIPELINE_TEMPLATE_NAME)!.id,
      input: { contactIds: [contact.id] },
      waitForCompletion: true,
      env: {},
    });
    expect(result).toMatchObject({ success: true });
    if (result.success) {
      expect(JSON.parse(getWorkflowRun(result.workflowRunId)!.result ?? "{}"))
        .toMatchObject({ avatarsUpdated: 1 });
    }
    expect(getContactById(contact.id)!.resolvedAvatarUrl).toMatch(/^\/api\/media\//);
  });
});
