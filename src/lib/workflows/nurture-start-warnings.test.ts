import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/workflows/templates/[id]/start-warnings/route";
import { POST } from "@/app/api/workflows/templates/[id]/run/route";
import { createOrg } from "@/lib/db/queries/orgs";
import { forgetPlatformTarget, registerPlatformTarget, setDefaultTarget } from "@/lib/db/queries/platform-targets";
import { createTemplate } from "@/lib/db/queries/workflow-templates";
import { proposePersonalityProjection } from "@/lib/personality/proposal";
import type { PersonalityStatusDependencies } from "@/lib/personality/status";
import { resetPersonalityStore } from "@/lib/personality/store-paths";
import { setRepresentedOrganization } from "@/lib/personality/use-cases";
import type { PersonalityWorkspace } from "@/lib/personality/workspace";
import { probeHostCapabilities } from "@/lib/rtx/capabilities";
import { setRepresentedOrgId } from "@/lib/settings/signals-config";
import {
  CONTACT_NURTURE_CONFIG_KEY,
  buildContactNurtureTemplateConfig,
  isContactNurtureTemplateConfig,
} from "@/lib/workflows/contact-relationship-nurture";
import { nurtureStartWarnings } from "@/lib/workflows/dispatch-goal-tactic";
import { stampVariantPersonality, withPersonalityWritingGuard, type PersonalityGuardDependencies } from "@/lib/writing/personality-guard";
import { resetWritingStore } from "@/lib/writing/voice-profile-store";
import { resetCoreTables } from "@/test/db";
import { seedDispatchFixture, seedIncompatibleXDefaultTarget } from "@/test/dispatch-goal-fixture";
import {
  approveFixturePersonalityProposal,
  personalityWorkspace,
  unbindPersonalityBinding,
} from "@/test/personality-writing-fixture";

const state = vi.hoisted(() => ({
  view: async (_dependencies: PersonalityStatusDependencies): Promise<unknown> => ({}),
  started: [] as unknown[],
}));

vi.mock("@/lib/personality/status", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/personality/status")>()),
  getPersonalityBindingView: (dependencies: PersonalityStatusDependencies) => state.view(dependencies),
}));
vi.mock("@/lib/agents/run-template-via-rtx", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agents/run-template-via-rtx")>()),
  runTemplateViaRtx: async (input: unknown) => {
    state.started.push(input);
    return {
      success: true,
      workflowRunId: "run-1",
      workflowRun: { status: "running", workflowType: "agent" },
      threadSlug: "thread",
      threadPath: "path",
    };
  },
}));

type Status = { status: string; detail?: unknown; capability?: string; compatibleTargets?: string[] };
const say = ({ status, detail, capability = "available", compatibleTargets = [] }: Status) => {
  state.view = async () => ({ status: { status, detail, compatibleTargets, host: { capability, version: 1 } } });
};
const nurture = (targetId: string | null = null) => ({ ...buildContactNurtureTemplateConfig(), targetId });
const templateWith = (config: Record<string, unknown>) =>
  createTemplate({ name: "Synthetic", templateType: "nurture", status: "active", config: JSON.stringify(config) }).id;
const context = (id: string) => ({ params: Promise.resolve({ id }) });
const run = async (id: string, config?: Record<string, unknown>) => {
  const response = await POST(
    new NextRequest("http://localhost/run", { method: "POST", body: JSON.stringify({ config }) }), context(id));
  return { status: response.status, body: await response.json() };
};

describe("warnings before a nurture run starts as a template (#516)", () => {
  beforeEach(() => {
    resetCoreTables();
    state.started = [];
  });

  it.each([
    ["another workspace, with a way back",
      { status: "unavailable", detail: { unavailable: "workspace_mismatch", recoveryAvailable: true } },
      ["approved for another RealTimeX workspace", "Create a workspace recovery proposal in Settings → Personality."]],
    ["no workspace", { status: "unavailable", detail: { unavailable: "Could not resolve it." } },
      ["Personality is unavailable: Could not resolve it. Check that the workspace of Signals still exists in RealTimeX, then restart"]],
    ["drift", { status: "drifted" }, ["the files of the workspace Personality differ from the approved ones", "Review the changes"]],
    ["no connection", { status: "unbound" }, ["isn't connected", "Connect it in Settings → Personality."]],
    ["no permission", { status: "bound", capability: "not_granted" }, ["hasn't allowed Signals", "Allow it"]],
    ["a host without the capability", { status: "bound", capability: "unsupported" }, ["doesn't offer what Signals needs", "Update RealTimeX"]],
    ["no host", { status: "bound", capability: "unreachable" }, ["gets no usable answer from RealTimeX", "is running and up to date"]],
  ] as Array<[string, Status, string[]]>)("%s is named with its way out, and the run starts", async (_name, status, words) => {
    say(status);
    const id = templateWith(nurture());
    const { status: http, body } = await run(id);
    expect(http).toBe(201);
    expect(state.started).toHaveLength(1);
    expect(body.warnings).toEqual([{ code: "personality_not_ready", message: expect.any(String) }]);
    for (const part of words) expect(body.warnings[0].message).toContain(part);
    expect(body.warnings[0].message).not.toMatch(/workspace_mismatch|capability|unbound|drifted/);
    const shown = await GET(new NextRequest("http://localhost/start-warnings"), context(id));
    expect((await shown.json()).warnings).toEqual(body.warnings);
    expect(state.started).toHaveLength(1);
  });

  it("names an update as a way out for an older RealTimeX, which answers 404", async () => {
    const { state: capability } = await probeHostCapabilities({
      env: { RTX_APP_ID: "synthetic-signals", RTX_API_BASE_URL: "http://127.0.0.1:3001" },
      fetchImpl: async () => Response.json({ error: "Not found" }, { status: 404 }),
      uncached: true,
    });
    say({ status: "bound", capability });
    expect((await nurtureStartWarnings(nurture()))[0]!.message).toContain("Check that RealTimeX is running and up to date.");
  });

  it("asks RealTimeX anew each time, not for the answer of a moment ago", async () => {
    vi.stubEnv("RTX_APP_ID", "synthetic-signals");
    vi.stubEnv("RTX_API_BASE_URL", "http://127.0.0.1:3001");
    const asked = vi.fn(async () => Response.json({}, { status: 404 }));
    vi.stubGlobal("fetch", asked);
    try {
      state.view = async ({ probeCapability }) => {
        const { state: capability } = await probeCapability!();
        return { status: { status: "bound", compatibleTargets: [], host: { capability } } };
      };
      for (const _ of [1, 2]) expect(await nurtureStartWarnings(nurture())).toHaveLength(1);
      expect(asked).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  /** A really connected Personality, and a write that the guard lets through or refuses. */
  async function withConnectedPersonality(check: (connected: {
    warned: () => ReturnType<typeof nurtureStartWarnings>;
    write: () => Promise<unknown>;
    representAnotherOrg: () => Promise<unknown>;
    dependencies: PersonalityGuardDependencies;
    workspace: PersonalityWorkspace;
  }) => Promise<void>) {
    const storageDir = mkdtempSync(join(tmpdir(), "signals-start-warnings-"));
    try {
      resetPersonalityStore();
      resetWritingStore();
      const { authority, personality, verified } = await seedDispatchFixture(storageDir, { voice: "approved", defaultTarget: "verified" });
      const actual = await vi.importActual<typeof import("@/lib/personality/status")>("@/lib/personality/status");
      state.view = () => actual.getPersonalityBindingView(personality);
      await check({
        warned: () => nurtureStartWarnings(nurture(verified.id)),
        write: () => withPersonalityWritingGuard(
          (guard) => stampVariantPersonality({ guard, bindingId: authority.binding.id, targetId: verified.id, requireCompatibleTarget: true }),
          authority.dependencies),
        representAnotherOrg: () => setRepresentedOrganization(
          createOrg({ name: "Synthetic Works", source: "manual", ownerContactId: authority.self.id }).id),
        dependencies: authority.dependencies,
        workspace: personalityWorkspace(storageDir),
      });
    } finally {
      setRepresentedOrgId(null);
      rmSync(storageDir, { recursive: true, force: true });
    }
  }

  it("says that the user represents somebody else now, just when the writing guard refuses", async () => {
    await withConnectedPersonality(async ({ warned, write, representAnotherOrg }) => {
      const refused = { details: { reason: "personality_identity_mismatch" } };
      expect(await warned()).toEqual([]);
      await expect(write()).resolves.toBeDefined();

      await representAnotherOrg();
      expect(await warned()).toEqual([
        { code: "personality_not_ready", message: expect.stringContaining("whom the Personality represents has changed since it was approved.") },
      ]);
      await expect(write()).rejects.toMatchObject(refused);

      setRepresentedOrgId("missing-org");
      expect((await warned())[0]!.message).toContain("can't read whom the Personality represents");
      await expect(write()).rejects.toMatchObject(refused);
    });
  });

  it("gives advice that works when the user represents somebody else now", async () => {
    await withConnectedPersonality(async ({ warned, representAnotherOrg, dependencies, workspace }) => {
      await representAnotherOrg();
      expect((await warned())[0]!.message).toMatch(
        /choose Propose disconnect and approve it, then create and approve a new proposal\. Or represent the same one as before\.$/);
      // Why the disconnect comes first.
      await expect(proposePersonalityProjection({}, dependencies)).rejects
        .toMatchObject({ details: { reason: "identity_replacement_requires_unbind" } });
      await unbindPersonalityBinding(workspace, dependencies);
      await approveFixturePersonalityProposal(await proposePersonalityProjection({}, dependencies), workspace, dependencies);
      expect(await warned()).toEqual([]);

      await setRepresentedOrganization(null);
      expect(await warned()).toHaveLength(1);
    });
    await withConnectedPersonality(async ({ warned, representAnotherOrg }) => {
      await representAnotherOrg();
      await setRepresentedOrganization(null);
      expect(await warned()).toEqual([]);
    });
  });

  it("promises no recovery when there is none", async () => {
    say({ status: "unavailable", detail: { unavailable: "workspace_mismatch", recoveryAvailable: false } });
    const [warning] = await nurtureStartWarnings(nurture());
    expect(warning!.message).toContain("Signals can't recover it.");
    expect(warning!.message).not.toContain("recovery proposal");
  });

  it("names a chosen profile that doesn't fit, and one that does", async () => {
    const target = seedIncompatibleXDefaultTarget();
    const fitting = registerPlatformTarget({
      connectionId: target.connectionId, platform: "x", kind: "account", name: "Second account", handle: "fitting-x",
      capabilities: ["browse", "publish"], source: "test",
    });
    const unnamed = registerPlatformTarget({
      connectionId: target.connectionId, platform: "x", kind: "account", name: "Third account", handle: null,
      capabilities: ["browse", "publish"], source: "test",
    });
    setDefaultTarget(fitting.id);
    const id = templateWith(nurture());
    say({ status: "bound", compatibleTargets: [fitting.id, unnamed.id] });
    expect((await run(id, { targetId: target.id })).body.warnings).toEqual([
      { code: "target_incompatible", message: expect.stringMatching(/the X profile X \(incompatible-x\) isn't compatible.*Choose (?=.*Second account \(fitting-x\))(?=.*Third account( |\.)).* or .* instead\.$/) },
    ]);
    const shown = await GET(new NextRequest(`http://localhost/start-warnings?targetId=${target.id}`), context(id));
    expect((await shown.json()).warnings).toHaveLength(1);
    expect((await run(id)).body).not.toHaveProperty("warnings");
    say({ status: "bound" });
    expect((await run(id, { targetId: target.id })).body.warnings[0].message).toMatch(/shows whom each profile represents\.$/);
    say({ status: "source_stale", compatibleTargets: [target.id] });
    expect((await run(id, { targetId: target.id })).body).not.toHaveProperty("warnings");
  });

  it("says that a chosen profile is gone", async () => {
    const target = seedIncompatibleXDefaultTarget();
    forgetPlatformTarget(target.id);
    say({ status: "bound", compatibleTargets: ["another"] });
    expect((await nurtureStartWarnings(nurture(target.id)))[0]!.message)
      .toMatch(/the X profile X \(incompatible-x\) is no longer an acting profile\. Choose another one\.$/);
    expect((await nurtureStartWarnings(nurture("unknown")))[0]!.message).toMatch(/no longer exists\. Choose another one\.$/);
  });

  it("lets the dialog's empty choice count before the template's profile", async () => {
    const target = seedIncompatibleXDefaultTarget();
    const id = templateWith(nurture(target.id));
    say({ status: "bound", compatibleTargets: ["another"] });
    const ask = async (query: string) =>
      (await (await GET(new NextRequest(`http://localhost/start-warnings${query}`), context(id))).json()).warnings;
    expect(await ask("")).toHaveLength(1);
    expect(await ask("?targetId=")).toEqual([]);
    say({ status: "bound" });
    expect(await ask("?targetId=")).toEqual([
      { code: "target_incompatible", message: expect.stringContaining("no acting profile represents the connected Personality") },
    ]);
    forgetPlatformTarget(target.id);
    expect(await ask("?targetId=")).toEqual([
      { code: "target_incompatible", message: expect.stringMatching(/no acting profile is connected\. Connect one in Settings → Platform connections\.$/) },
    ]);
  });

  it.each([
    ["fails", () => Promise.reject(new Error("Synthetic"))],
    ["hangs", () => new Promise(() => {})],
  ])("says nothing when the check %s", async (_name, view) => {
    state.view = view;
    expect(await nurtureStartWarnings(nurture(), {}, 20)).toEqual([]);
  }, 5_000);

  it("starts at once and answers soon when the check hangs", async () => {
    state.view = () => new Promise(() => {});
    const answer = run(templateWith(nurture()));
    await vi.waitFor(() => expect(state.started).toHaveLength(1), { timeout: 1_000 });
    const soon = await Promise.race([answer, new Promise<null>((resolve) => setTimeout(() => resolve(null), 1_000))]);
    expect(soon).toMatchObject({ status: 201 });
    expect(soon!.body).not.toHaveProperty("warnings");
  });

  it("goes by the template's kind of run, not by the caller's", async () => {
    say({ status: "drifted" });
    const kind = { [CONTACT_NURTURE_CONFIG_KEY]: (nurture() as Record<string, unknown>)[CONTACT_NURTURE_CONFIG_KEY] };
    expect(isContactNurtureTemplateConfig(kind)).toBe(true);
    expect((await run(templateWith({}), kind)).body).not.toHaveProperty("warnings");
    expect((await run(templateWith(nurture()), { [CONTACT_NURTURE_CONFIG_KEY]: null })).body.warnings).toHaveLength(1);
  });

  it("asks nothing for another template", async () => {
    const asked = vi.fn();
    state.view = async () => asked();
    expect((await run(templateWith({}))).body).not.toHaveProperty("warnings");
    expect(asked).not.toHaveBeenCalled();
  });

  it("answers 404 for a template that doesn't exist", async () => {
    expect((await GET(new NextRequest("http://localhost/start-warnings"), context("none"))).status).toBe(404);
  });
});
