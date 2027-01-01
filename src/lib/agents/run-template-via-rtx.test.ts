import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const researchTargetMocks = vi.hoisted(() => ({
  prepareContactWebResearchTarget: vi.fn(),
  releaseContactWebResearchTarget: vi.fn(),
}));

const snowballTargetMocks = vi.hoisted(() => ({
  prepareNetworkSnowballTarget: vi.fn(),
  releaseNetworkSnowballTargetForRun: vi.fn(),
}));

// #645: every nurture dispatch checks the signed-in browser session first. These tests are about
// other parts of the dispatch, so the check passes as if signals-publish were signed in.
vi.mock("@/lib/workflows/contact-nurture-browser-preflight", () => ({
  verifyContactNurtureBrowserTarget: async () => ({
    ok: true,
    target: {
      sessionName: "signals-publish",
      platform: "linkedin",
      targetId: "target-nurture-signed-in",
      verifiedHandle: "/in/session-owner",
      verifiedAt: 1_800_000_000,
    },
  }),
}));
vi.mock("@/lib/workflows/contact-web-research-target", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("@/lib/workflows/contact-web-research-target")
  >();
  return { ...actual, ...researchTargetMocks };
});

vi.mock("@/lib/workflows/network-snowball-target", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("@/lib/workflows/network-snowball-target")
  >();
  return { ...actual, ...snowballTargetMocks };
});

import { runTemplateViaRtx } from "@/lib/agents/run-template-via-rtx";
import { createTemplate } from "@/lib/db/queries/workflow-templates";
import * as workflowTemplates from "@/lib/db/queries/workflow-templates";
import { getWorkflowRun, listActiveContactWebResearchRuns, listWorkflowSteps } from "@/lib/db/queries/workflows";
import { createContactChannel } from "@/lib/db/queries/contact-channels";
import { createContactEmployment } from "@/lib/db/queries/contact-employments";
import { createContact } from "@/lib/db/queries/contacts";
import { getLaunchById, upsertLaunch } from "@/lib/db/queries/launches";
import { createOrg } from "@/lib/db/queries/orgs";
import { buildWritingTemplateConfig } from "@/lib/workflows/signals-writing";
import { buildContactNurtureTemplateConfig } from "@/lib/workflows/contact-relationship-nurture";
import { db } from "@/lib/db/client";
import { contentItems, launches, workflowRuns } from "@/lib/db/schema";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { resolveComposedRunAuthorityByToken } from "@/lib/writing/writing-intent-authority";
import { sha256 } from "@/lib/writing/hash";
import { WRITING_SCOPE_TOKEN_CONFIG_KEY } from "@/lib/writing/writing-scope-token";
import { buildContactWebResearchTemplateConfig } from "@/lib/workflows/contact-web-research";
import { buildNetworkSnowballTemplateConfig } from "@/lib/workflows/network-snowball";
import { assertPublicSnowballSourceDestination } from "@/lib/workflows/snowball-sources/public-fetch";
import { SNOWBALL_IDENTITY_SCOPE_TOKEN_CONFIG_KEY } from "@/lib/workflows/snowball-identity-evidence";
import { SNOWBALL_BROWSER_TARGET_CONFIG_KEY } from "@/lib/workflows/network-snowball-target";
import * as resourceTeardown from "@/lib/rtx/resource-teardown";
import * as researchTab from "@/lib/workflows/contact-web-research-tab";
import { NO_TERMINAL_AGENT_MESSAGE } from "@/lib/rtx/runtime-sessions";
import terminalDispatchRequired from "@/lib/rtx/host-fixtures/send-message-terminal-dispatch-required.json";
import { resetCoreTables } from "@/test/db";
import { readableXPostTransport } from "@/test/x-post-pages";
import { readWorkflowTerminalLifecycle } from "@/lib/rtx/workflow-terminal-lifecycle";

const preparedResearchTarget = {
  targetId: "target-linkedin",
  platform: "linkedin" as const,
  source: "default" as const,
  sessionName: "signals-publish",
  startUrl: "https://www.linkedin.com/in/current",
  expectedHandle: "/in/current",
  verifiedHandle: "/in/current",
  leaseId: "lease-research",
  leaseExpiresAt: 1_800_000_000,
  preparedAt: 1_799_999_400,
};

const preparedSnowballTarget = {
  targetId: "target-snowball-linkedin",
  platform: "linkedin" as const,
  source: "session" as const,
  sessionName: "signals-publish",
  startUrl: "https://www.linkedin.com/in/session-owner",
  expectedHandle: "/in/session-owner",
  verifiedHandle: "/in/session-owner",
  leaseId: "lease-snowball",
  leaseExpiresAt: 1_800_000_000,
  preparedAt: 1_799_999_400,
};

const allowPublicSourceDestination = async () => undefined;

describe("runTemplateViaRtx health preflight", () => {
  let storageDir = "";

  beforeEach(() => {
    resetCoreTables();
    storageDir = mkdtempSync(join(tmpdir(), "signals-writing-run-tests-"));
    vi.restoreAllMocks();
    researchTargetMocks.prepareContactWebResearchTarget.mockReset();
    researchTargetMocks.releaseContactWebResearchTarget.mockReset().mockReturnValue({
      leaseId: "lease-research",
      released: true,
      alreadyGone: false,
    });
    snowballTargetMocks.prepareNetworkSnowballTarget.mockReset().mockResolvedValue({
      ok: true,
      target: preparedSnowballTarget,
    });
    snowballTargetMocks.releaseNetworkSnowballTargetForRun.mockReset().mockReturnValue({
      leaseId: "lease-snowball",
      released: true,
      alreadyGone: false,
    });
  });

  afterEach(() => {
    rmSync(storageDir, { recursive: true, force: true });
  });

  it("rejects unsafe source links before health checks or dispatch", async () => {
    const template = createTemplate({
      name: "Network Snowball",
      templateType: "prospecting",
      status: "active",
      config: JSON.stringify(buildNetworkSnowballTemplateConfig()),
      isSystem: 1,
    });
    const fetchImpl = vi.fn();
    const result = await runTemplateViaRtx(
      {
        templateId: template.id,
        config: { seedValue: "http://169.254.169.254/latest/meta-data" },
        signalsBaseUrl: "http://127.0.0.1:3099",
      },
      { ...process.env, RTX_APP_ID: "test-app-id", STORAGE_DIR: storageDir },
      fetchImpl as unknown as typeof fetch,
    );
    expect(result).toMatchObject({
      success: false,
      errorCode: "invalid_source_url",
      httpStatus: 422,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("launches the legacy empty-seed default so the agent can choose the seed", async () => {
    const template = createTemplate({
      name: "Network Snowball",
      templateType: "prospecting",
      status: "active",
      config: JSON.stringify(buildNetworkSnowballTemplateConfig()),
      isSystem: 1,
    });
    const destinationValidator = vi.fn(allowPublicSourceDestination);
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/health")) {
        return new Response(JSON.stringify({ app: "signals", status: "ok" }), { status: 200 });
      }
      if (url.endsWith("/cli/get-workspace/signals")) {
        return new Response(JSON.stringify({ workspace: { slug: "signals" } }), { status: 200 });
      }
      if (url.includes("/cli/create-thread/")) {
        return new Response(JSON.stringify({ thread: { slug: "network-snowball" } }), { status: 200 });
      }
      if (url.endsWith("/cli/send-message/signals/network-snowball")) {
        return new Response(JSON.stringify({
          success: true,
          terminalDispatchAccepted: true,
          descriptor: { id: "runtime-empty-seed" },
        }), { status: 200 });
      }
      if (url.endsWith("/sdk/desktop/runtime-sessions/open-launcher")) {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: `Unexpected request: ${url}` }), { status: 500 });
    }) as unknown as typeof fetch;

    const result = await runTemplateViaRtx(
      { templateId: template.id, signalsBaseUrl: "http://127.0.0.1:3099" },
      {
        ...process.env,
        RTX_APP_ID: "test-app-id",
        RTX_API_BASE_URL: "http://127.0.0.1:3001",
        STORAGE_DIR: storageDir,
      },
      fetchImpl,
      undefined,
      destinationValidator,
    );

    expect(result).toMatchObject({ success: true, workflowRunId: expect.any(String) });
    if (!result.success) throw new Error(result.error);
    expect(destinationValidator).not.toHaveBeenCalled();
    expect(listWorkflowSteps(result.workflowRunId).some(
      (step) => step.tool === "snowball_source_ingest",
    )).toBe(false);
    const brief = readFileSync(join(
      storageDir,
      "working-data/signals/workflow-runs",
      result.workflowRunId,
      "brief.md",
    ), "utf8");
    expect(brief).toContain("the target entity provided in this run");
    expect(brief).not.toContain("In-process agent orchestration was removed");
  });

  it.each([
    {
      seedValue: "https://127.0.0.1/admin",
      validate: assertPublicSnowballSourceDestination,
    },
    {
      seedValue: "https://private.example/admin",
      validate: (value: string) => assertPublicSnowballSourceDestination(value, {
        lookup: async () => [{ address: "10.0.0.8", family: 4 }],
      }),
    },
  ])("rejects private source destination $seedValue before creating a run", async ({ seedValue, validate }) => {
    const template = createTemplate({
      name: "Network Snowball",
      templateType: "prospecting",
      status: "active",
      config: JSON.stringify({ ...buildNetworkSnowballTemplateConfig(), seedValue }),
      isSystem: 1,
    });
    const runsBefore = db.select().from(workflowRuns).all().length;
    const fetchImpl = vi.fn() as unknown as typeof fetch;

    const result = await runTemplateViaRtx(
      { templateId: template.id, signalsBaseUrl: "http://127.0.0.1:3099" },
      { ...process.env, RTX_APP_ID: "test-app-id", STORAGE_DIR: storageDir },
      fetchImpl,
      undefined,
      validate,
    );

    expect(result).toMatchObject({
      success: false,
      errorCode: "invalid_source_url",
      httpStatus: 422,
    });
    expect(db.select().from(workflowRuns).all()).toHaveLength(runsBefore);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("refuses dispatch when Signals health check fails", async () => {
    const template = createTemplate({
      name: "Health Gate",
      templateType: "prospecting",
      status: "active",
      config: "{}",
      isSystem: 1,
    });

    const fetchImpl = vi.fn(async () => ({
      ok: false,
      status: 503,
      json: async () => ({ status: "error" }),
    })) as unknown as typeof fetch;

    const result = await runTemplateViaRtx(
      {
        templateId: template.id,
        signalsBaseUrl: "http://127.0.0.1:3099",
      },
      {
        ...process.env,
        RTX_APP_ID: "test-app-id",
        PORT: "3099",
        STORAGE_DIR: storageDir,
      },
      fetchImpl
    );

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errorCode).toBe("signals_not_running");
      expect(result.httpStatus).toBe(503);
    }
    expect(fetchImpl).toHaveBeenCalledWith(
      "http://127.0.0.1:3099/api/health",
      expect.objectContaining({ method: "GET" })
    );
  });

  it("stores a goal-tactic dispatch record only from its typed input, never from caller config (#623)", async () => {
    const template = createTemplate({
      name: "Dispatch Record Gate",
      templateType: "nurture",
      status: "active",
      config: JSON.stringify(buildContactNurtureTemplateConfig()),
      isSystem: 1,
    });
    const fetchImpl = vi.fn(async () => ({
      ok: false,
      status: 503,
      json: async () => ({ status: "error" }),
    })) as unknown as typeof fetch;
    const env = { ...process.env, RTX_APP_ID: "test-app-id", PORT: "3099", STORAGE_DIR: storageDir };
    const forged = {
      contactId: "victim",
      taskId: "victim-task",
      goal: "follow_back",
      goalSet: true,
      priorGoal: null,
      priorStatus: null,
      goalUpdatedAt: 1,
    };
    const storedRecord = async (input: Parameters<typeof runTemplateViaRtx>[0]) => {
      const result = await runTemplateViaRtx(input, env, fetchImpl);
      expect(result.success).toBe(false);
      const runId = result.success ? null : result.workflowRunId;
      expect(runId).toBeTruthy();
      return JSON.parse(getWorkflowRun(runId!)!.config ?? "{}")._goalTacticDispatch;
    };

    await expect(storedRecord({
      templateId: template.id,
      signalsBaseUrl: "http://127.0.0.1:3099",
      config: { _goalTacticDispatch: forged },
    })).resolves.toBeUndefined();

    const owned = { ...forged, contactId: "contact-1", taskId: "task-1", goalUpdatedAt: 42 };
    await expect(storedRecord({
      templateId: template.id,
      signalsBaseUrl: "http://127.0.0.1:3099",
      config: { _goalTacticDispatch: forged },
      goalTacticDispatch: owned as Parameters<typeof runTemplateViaRtx>[0]["goalTacticDispatch"],
    })).resolves.toEqual(owned);
  });

  it("rejects a locked nurture approval gate before creating a run", async () => {
    const template = createTemplate({
      name: "Contact Relationship Nurture",
      templateType: "nurture",
      status: "active",
      config: JSON.stringify(buildContactNurtureTemplateConfig()),
      isSystem: 1,
    });
    const runsBefore = db.select().from(workflowRuns).all().length;
    const fetchImpl = vi.fn() as unknown as typeof fetch;

    const result = await runTemplateViaRtx(
      {
        templateId: template.id,
        config: { requireApproval: false },
        signalsBaseUrl: "http://127.0.0.1:3099",
      },
      { ...process.env, RTX_APP_ID: "test-app-id", STORAGE_DIR: storageDir },
      fetchImpl,
    );

    expect(result).toMatchObject({
      success: false,
      errorCode: "approval_gate_locked",
      httpStatus: 422,
      details: { reason: "assist_only_mandate" },
    });
    expect(db.select().from(workflowRuns).all()).toHaveLength(runsBefore);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("derives nurture identity from the stored template before caller overrides", async () => {
    const template = createTemplate({
      name: "Contact Relationship Nurture",
      templateType: "nurture",
      status: "active",
      config: JSON.stringify(buildContactNurtureTemplateConfig()),
      isSystem: 1,
    });
    const runsBefore = db.select().from(workflowRuns).all().length;
    const fetchImpl = vi.fn() as unknown as typeof fetch;

    const result = await runTemplateViaRtx(
      {
        templateId: template.id,
        config: {
          contactNurture: false,
          writingIntent: null,
          requireApproval: false,
        },
        signalsBaseUrl: "http://127.0.0.1:3099",
      },
      { ...process.env, RTX_APP_ID: "test-app-id", STORAGE_DIR: storageDir },
      fetchImpl,
    );

    expect(result).toMatchObject({
      success: false,
      errorCode: "approval_gate_locked",
      httpStatus: 422,
      details: { reason: "assist_only_mandate" },
    });
    expect(db.select().from(workflowRuns).all()).toHaveLength(runsBefore);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("records a successful writing dispatch on its launch", async () => {
    const launch = upsertLaunch({
      name: "Launch",
      metadata: { writing: { sources: [], runs: [], preserve: true, approvalPolicy: "auto" } },
    });
    const template = createTemplate({
      name: "Platform-native writing",
      templateType: "content",
      status: "active",
      config: JSON.stringify(buildWritingTemplateConfig({ launchId: launch.id })),
      isSystem: 1,
    });
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/health")) {
        return new Response(JSON.stringify({ app: "signals", status: "ok" }), { status: 200 });
      }
      if (url.endsWith("/cli/get-workspace/signals")) {
        return new Response(JSON.stringify({ workspace: { slug: "signals" } }), { status: 200 });
      }
      if (url.endsWith("/cli/create-thread/signals")) {
        return new Response(JSON.stringify({ thread: { slug: "writing-thread" } }), {
          status: 200,
        });
      }
      if (url.endsWith("/cli/send-message/signals/writing-thread")) {
        return new Response(
          JSON.stringify({
            success: true,
            terminalDispatchAccepted: true,
            descriptor: { id: "runtime-writing" },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/sdk/desktop/runtime-sessions/open-launcher")) {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: `Unexpected request: ${url}` }), {
        status: 500,
      });
    }) as unknown as typeof fetch;

    const result = await runTemplateViaRtx(
      {
        templateId: template.id,
        signalsBaseUrl: "http://127.0.0.1:3099",
      },
      {
        ...process.env,
        RTX_APP_ID: "test-app-id",
        RTX_API_BASE_URL: "http://127.0.0.1:3001",
        STORAGE_DIR: storageDir,
      },
      fetchImpl,
    );
    expect(result.success).toBe(true);
    if (!result.success) throw new Error(result.error);
    const updated = getLaunchById(launch.id)!;
    expect(updated.status).toBe("generating");
    expect(JSON.parse(updated.metadata ?? "{}")).toMatchObject({
      writing: {
        approvalPolicy: "auto",
        preserve: true,
        runs: [
          {
            workflowRunId: result.workflowRunId,
            mode: "draft",
            rtxThreadSlug: "writing-thread",
          },
        ],
      },
    });
  });

  it("mints and persists the Snowball identity scope before dispatch", async () => {
    const templateConfig = {
      ...buildNetworkSnowballTemplateConfig(),
      seedType: "topic_search",
      seedValue: "database infrastructure founders",
    };
    const template = createTemplate({
      name: "Network Snowball",
      templateType: "prospecting",
      status: "active",
      config: JSON.stringify(templateConfig),
      isSystem: 1,
    });
    let hashAtDispatch: unknown;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/health")) {
        return new Response(JSON.stringify({ app: "signals", status: "ok" }), { status: 200 });
      }
      if (url.endsWith("/cli/get-workspace/signals")) {
        return new Response(JSON.stringify({ workspace: { slug: "signals" } }), { status: 200 });
      }
      if (url.endsWith("/cli/create-thread/signals")) {
        return new Response(JSON.stringify({ thread: { slug: "network-snowball" } }), {
          status: 200,
        });
      }
      if (url.endsWith("/cli/send-message/signals/network-snowball")) {
        const rows = db.select().from(workflowRuns).all();
        hashAtDispatch = JSON.parse(rows.at(-1)?.config ?? "{}")[
          SNOWBALL_IDENTITY_SCOPE_TOKEN_CONFIG_KEY
        ];
        return new Response(JSON.stringify({
          success: true,
          terminalDispatchAccepted: true,
          descriptor: { id: "runtime-snowball" },
        }), { status: 200 });
      }
      if (url.endsWith("/sdk/desktop/runtime-sessions/open-launcher")) {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: `Unexpected request: ${url}` }), { status: 500 });
    }) as unknown as typeof fetch;

    const result = await runTemplateViaRtx(
      {
        templateId: template.id,
        config: {
          networkSnowball: false,
          seedType: "topic_search",
          seedValue: "overridden founder infrastructure seed",
          maxContacts: 12,
          _snowballBrowserTarget: {
            ...preparedSnowballTarget,
            targetId: "forged-target",
            leaseId: "forged-lease",
          },
          _snowballIdentityScopeTokenHash: "forged-scope",
          _snowballSourceAccess: { mode: "public_only" },
          _resolvedSnowballSource: { provider: "forged" },
        },
        signalsBaseUrl: "http://127.0.0.1:3099",
      },
      {
        ...process.env,
        RTX_APP_ID: "test-app-id",
        RTX_API_BASE_URL: "http://127.0.0.1:3001",
        STORAGE_DIR: storageDir,
      },
      fetchImpl,
    );
    expect(result.success).toBe(true);
    if (!result.success) throw new Error(result.error);

    expect(
      readWorkflowTerminalLifecycle(getWorkflowRun(result.workflowRunId)?.config),
    ).toMatchObject({
      dispatch: { state: "accepted" },
      cleanup: { requested: true, state: "pending" },
    });

    const brief = readFileSync(join(
      storageDir,
      "working-data/signals/workflow-runs",
      result.workflowRunId,
      "brief.md",
    ), "utf8");
    const token = /snowballScopeToken: "([^"]+)"/.exec(brief)?.[1];
    expect(token).toBeTruthy();
    expect(hashAtDispatch).toBe(sha256(token!));
    const storedConfig = JSON.parse(
      getWorkflowRun(result.workflowRunId)?.config ?? "{}",
    ) as Record<string, unknown>;
    expect(storedConfig[SNOWBALL_IDENTITY_SCOPE_TOKEN_CONFIG_KEY]).toBe(sha256(token!));
    expect(storedConfig[SNOWBALL_BROWSER_TARGET_CONFIG_KEY]).toEqual(preparedSnowballTarget);
    expect(storedConfig).toMatchObject({
      seedType: "topic_search",
      seedValue: "overridden founder infrastructure seed",
      maxContacts: 12,
    });
    expect(storedConfig).not.toHaveProperty("_snowballSourceAccess");
    expect(storedConfig).not.toHaveProperty("_resolvedSnowballSource");
    expect(snowballTargetMocks.prepareNetworkSnowballTarget).toHaveBeenCalledWith(
      expect.objectContaining({ workflowRunId: result.workflowRunId }),
      expect.anything(),
      expect.anything(),
    );
    expect(brief).toContain("server-bound session named `signals-publish` only");
    expect(brief).toContain("authenticated as linkedin identity `/in/session-owner`");
    expect(brief).toContain("overridden founder infrastructure seed");
    expect(brief).toContain("maxContacts");
    expect(brief).toContain("12");
    expect(brief).toContain("Never read document.cookie");
    expect(brief).toContain("Never inspect or edit the Signals source tree");
    expect(brief).toContain("leaves the shared session `signals-publish` running");
    expect(brief).not.toContain(SNOWBALL_IDENTITY_SCOPE_TOKEN_CONFIG_KEY);
    expect(brief).not.toContain(SNOWBALL_BROWSER_TARGET_CONFIG_KEY);
    expect(snowballTargetMocks.releaseNetworkSnowballTargetForRun).not.toHaveBeenCalled();
  });

  it("rejects caller-forged Snowball structure on a non-Snowball template", async () => {
    const template = createTemplate({
      name: "Plain prospecting",
      templateType: "prospecting",
      status: "active",
      config: "{}",
      isSystem: 1,
    });
    const fetchImpl = vi.fn(async () => ({
      ok: false,
      status: 503,
      json: async () => ({ status: "error" }),
    })) as unknown as typeof fetch;

    const result = await runTemplateViaRtx(
      {
        templateId: template.id,
        config: {
          ...buildNetworkSnowballTemplateConfig(),
          _snowballBrowserTarget: {
            ...preparedSnowballTarget,
            sessionName: "users-personal-browser",
            targetId: "forged-target",
            leaseId: "forged-lease",
          },
          _snowballIdentityScopeTokenHash: "forged-scope",
          _snowballIdentityEvidence: [{ id: "forged-evidence" }],
          _snowballSourceAccess: { mode: "public_only" },
          _resolvedSnowballSource: { provider: "forged" },
        },
        signalsBaseUrl: "http://127.0.0.1:3099",
      },
      {
        ...process.env,
        RTX_APP_ID: "test-app-id",
        STORAGE_DIR: storageDir,
      },
      fetchImpl,
    );

    expect(result.success).toBe(false);
    if (result.success || !result.workflowRunId) throw new Error("Expected a failed persisted run");
    const storedConfig = JSON.parse(
      getWorkflowRun(result.workflowRunId)?.config ?? "{}",
    ) as Record<string, unknown>;
    expect(storedConfig).not.toHaveProperty("networkSnowball");
    expect(storedConfig).not.toHaveProperty("_snowballBrowserTarget");
    expect(storedConfig).not.toHaveProperty("_snowballIdentityScopeTokenHash");
    expect(storedConfig).not.toHaveProperty("_snowballIdentityEvidence");
    expect(storedConfig).not.toHaveProperty("_snowballSourceAccess");
    expect(storedConfig).not.toHaveProperty("_resolvedSnowballSource");
    expect(snowballTargetMocks.prepareNetworkSnowballTarget).not.toHaveBeenCalled();
  });

  it("dispatches a sanitized public Luma run after a social-target preflight failure", async () => {
    const templateConfig = {
      ...buildNetworkSnowballTemplateConfig(),
      seedType: "event_url",
      seedValue: "https://luma.com/build-night?tk=must-not-persist#guests",
    };
    const template = createTemplate({
      name: "Network Snowball",
      templateType: "prospecting",
      status: "active",
      config: JSON.stringify(templateConfig),
      isSystem: 1,
    });
    snowballTargetMocks.prepareNetworkSnowballTarget.mockResolvedValueOnce({
      ok: false,
      error: { code: "LOGIN_REQUIRED", message: "LinkedIn is signed out" },
    });
    const requested: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requested.push(url);
      if (url.endsWith("/api/health")) {
        return new Response(JSON.stringify({ app: "signals", status: "ok" }), { status: 200 });
      }
      if (url.endsWith("/cli/get-workspace/signals")) {
        return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
      }
      if (url.endsWith("/cli/list-workspaces")) {
        return new Response(JSON.stringify({
          workspaces: [{ slug: "signals-resolved", name: "Signals" }],
        }), { status: 200 });
      }
      if (url.endsWith("/cli/create-thread/signals-resolved")) {
        return new Response(JSON.stringify({ thread: { slug: "network-snowball" } }), {
          status: 200,
        });
      }
      if (url === "https://luma.com/build-night") {
        return new Response(`<script type="application/ld+json">{
          "@context":"https://schema.org","@type":"Event","name":"Build Night"
        }</script><p>Register to View Guest List</p>`, { status: 200 });
      }
      if (url.endsWith("/cli/send-message/signals-resolved/network-snowball")) {
        return new Response(JSON.stringify({
          success: true,
          terminalDispatchAccepted: true,
          descriptor: { id: "runtime-snowball-public" },
        }), { status: 200 });
      }
      if (url.endsWith("/sdk/desktop/runtime-sessions/open-launcher")) {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: `Unexpected request: ${url}` }), { status: 500 });
    }) as unknown as typeof fetch;

    const result = await runTemplateViaRtx(
      { templateId: template.id, signalsBaseUrl: "http://127.0.0.1:3099" },
      {
        ...process.env,
        RTX_APP_ID: "test-app-id",
        RTX_API_BASE_URL: "http://127.0.0.1:3001",
        STORAGE_DIR: storageDir,
      },
      fetchImpl,
      undefined,
      allowPublicSourceDestination,
    );

    expect(result).toMatchObject({ success: true, workflowRunId: expect.any(String) });
    if (!result.success) throw new Error(result.error);
    expect(requested).toContain("https://luma.com/build-night");
    expect(requested.join("\n")).not.toContain("must-not-persist");
    expect(JSON.stringify({
      run: getWorkflowRun(result.workflowRunId),
      content: db.select().from(contentItems).all(),
      steps: listWorkflowSteps(result.workflowRunId),
    })).not.toContain("must-not-persist");
    expect(JSON.parse(getWorkflowRun(result.workflowRunId)?.result ?? "{}")).toMatchObject({
      eventSource: {
        canonicalSeedUrl: "https://luma.com/build-night",
        events: [{ title: "Build Night" }],
      },
      partial: true,
      browserFallback: {
        code: "LOGIN_REQUIRED",
        message: "LinkedIn is signed out",
      },
    });
    expect(db.select().from(contentItems).all()).toEqual([
      expect.objectContaining({ title: "Build Night", origin: "imported", aiGenerated: false }),
    ]);
    const brief = readFileSync(join(
      storageDir,
      "working-data/signals-resolved/workflow-runs",
      result.workflowRunId,
      "brief.md",
    ), "utf8");
    expect(brief).toContain("Build Night");
    expect(brief).toContain("Guest list gated: event registration is required");
    expect(brief).toContain("Continue in public-only mode");
    expect(brief).toContain("Public-Only Identity Gate");
    expect(brief).not.toContain("snowballScopeToken");
    expect(listWorkflowSteps(result.workflowRunId)).toContainEqual(
      expect.objectContaining({
        tool: "snowball_browser_target_preflight",
        status: "failed",
      }),
    );
    expect(listWorkflowSteps(result.workflowRunId)).toContainEqual(
      expect.objectContaining({
        tool: "snowball_source_ingest",
        status: "completed",
        output: expect.stringContaining('"provider":"luma"'),
      }),
    );
  });

  it("keeps the LinkedIn identity gate for a public-only X post seed", async () => {
    const template = createTemplate({
      name: "Network Snowball",
      templateType: "prospecting",
      status: "active",
      config: JSON.stringify({
        ...buildNetworkSnowballTemplateConfig(),
        seedType: "event_url",
        seedValue: "https://x.com/acme_ai/status/123456789",
      }),
      isSystem: 1,
    });
    const requested: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requested.push(url);
      if (url.endsWith("/api/health")) {
        return new Response(JSON.stringify({ app: "signals", status: "ok" }), { status: 200 });
      }
      if (url.endsWith("/cli/get-workspace/signals")) {
        return new Response(JSON.stringify({ workspace: { slug: "signals" } }), { status: 200 });
      }
      if (url.endsWith("/cli/create-thread/signals")) {
        return new Response(JSON.stringify({ thread: { slug: "network-snowball" } }), {
          status: 200,
        });
      }
      if (url.endsWith("/cli/send-message/signals/network-snowball")) {
        return new Response(JSON.stringify({
          success: true,
          terminalDispatchAccepted: true,
          descriptor: { id: "runtime-generic-public" },
        }), { status: 200 });
      }
      if (url.endsWith("/sdk/desktop/runtime-sessions/open-launcher")) {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: `Unexpected request: ${url}` }), { status: 500 });
    }) as unknown as typeof fetch;

    const result = await runTemplateViaRtx(
      { templateId: template.id, signalsBaseUrl: "http://127.0.0.1:3099" },
      {
        ...process.env,
        RTX_APP_ID: "test-app-id",
        RTX_API_BASE_URL: "http://127.0.0.1:3001",
        STORAGE_DIR: storageDir,
      },
      fetchImpl,
      readableXPostTransport,
      allowPublicSourceDestination,
    );

    expect(result.success).toBe(true);
    if (!result.success) throw new Error(result.error);
    expect(snowballTargetMocks.prepareNetworkSnowballTarget).toHaveBeenCalledOnce();
    expect(requested.some((url) => url.includes("list-browser-sessions"))).toBe(false);
    const brief = readFileSync(join(
      storageDir,
      "working-data/signals/workflow-runs",
      result.workflowRunId,
      "brief.md",
    ), "utf8");
    expect(brief).toContain("resolved this link server-side as x/post");
    expect(brief).toContain("Do not attach agent-browser");
    expect(brief).toContain("Server-Enforced LinkedIn Gate");
    expect(brief).toContain("S5. Auto-commit & Graph Edge Linking");
    expect(brief).toContain("snowballScopeToken");
    expect(JSON.parse(getWorkflowRun(result.workflowRunId)?.config ?? "{}"))
      .toHaveProperty(SNOWBALL_BROWSER_TARGET_CONFIG_KEY);
  });

  it("falls back publicly when a generic source has no safe signed-in adapter", async () => {
    const template = createTemplate({
      name: "Network Snowball",
      templateType: "prospecting",
      status: "active",
      config: JSON.stringify({
        ...buildNetworkSnowballTemplateConfig(),
        seedType: "event_url",
        seedValue: "https://events.example.test/member-night",
        participantAccess: {
          enabled: true,
          browserSessionName: "personal-browser",
        },
      }),
      isSystem: 1,
    });
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/health")) {
        return new Response(JSON.stringify({ app: "signals", status: "ok" }), { status: 200 });
      }
      if (url.endsWith("/cli/get-workspace/signals")) {
        return new Response(JSON.stringify({ workspace: { slug: "signals" } }), { status: 200 });
      }
      if (url.endsWith("/cli/create-thread/signals")) {
        return new Response(JSON.stringify({ thread: { slug: "network-snowball" } }), {
          status: 200,
        });
      }
      if (url.endsWith("/cli/send-message/signals/network-snowball")) {
        return new Response(JSON.stringify({
          success: true,
          terminalDispatchAccepted: true,
          descriptor: { id: "runtime-generic-signed-in" },
        }), { status: 200 });
      }
      if (url.endsWith("/sdk/desktop/runtime-sessions/open-launcher")) {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: `Unexpected request: ${url}` }), { status: 500 });
    }) as unknown as typeof fetch;

    const result = await runTemplateViaRtx(
      { templateId: template.id, signalsBaseUrl: "http://127.0.0.1:3099" },
      {
        ...process.env,
        RTX_APP_ID: "test-app-id",
        RTX_API_BASE_URL: "http://127.0.0.1:3001",
        STORAGE_DIR: storageDir,
      },
      fetchImpl,
      // The page can't be read: what a lookup of this name answers.
      async () => { throw Object.assign(new Error("getaddrinfo ENOTFOUND events.example.test"), { code: "ENOTFOUND" }); },
      allowPublicSourceDestination,
    );

    expect(result.success).toBe(true);
    if (!result.success) throw new Error(result.error);
    expect(snowballTargetMocks.prepareNetworkSnowballTarget).toHaveBeenCalledOnce();
    const storedConfig = JSON.parse(getWorkflowRun(result.workflowRunId)?.config ?? "{}");
    expect(storedConfig).toHaveProperty(SNOWBALL_BROWSER_TARGET_CONFIG_KEY);
    const storedRun = getWorkflowRun(result.workflowRunId);
    expect(storedRun).toMatchObject({ errorItems: 0 });
    expect(JSON.parse(storedRun?.errors ?? "[]")).toEqual([]);
    expect(JSON.parse(storedRun?.result ?? "{}")).toMatchObject({
      partial: true,
      source: {
        resolvedSource: { provider: "generic", kind: "unknown" },
        accessPlan: {
          mode: "public_only",
          signedInRequested: true,
          signedInSupported: false,
        },
      },
    });
    const brief = readFileSync(join(
      storageDir,
      "working-data/signals/workflow-runs",
      result.workflowRunId,
      "brief.md",
    ), "utf8");
    expect(brief).toContain("resolved this link server-side as generic/unknown");
    expect(brief).toContain("This source supports public-only source reading");
    expect(brief).toContain("Do not attach agent-browser");
    expect(brief).not.toContain("personal-browser");
    expect(brief).toContain("Server-Enforced LinkedIn Gate");
    expect(brief).toContain("S5. Auto-commit & Graph Edge Linking");
    expect(brief).toContain("snowballScopeToken");
    expect(listWorkflowSteps(result.workflowRunId)).toContainEqual(
      expect.objectContaining({
        tool: "snowball_source_access_preflight",
        status: "completed",
        output: expect.stringContaining('"signedInSupported":false'),
      }),
    );
  });

  it("releases the lease and leaves the connected session open when dispatch is refused (#388)", async () => {
    const templateConfig = buildNetworkSnowballTemplateConfig();
    templateConfig.seedType = "topic_search";
    templateConfig.seedValue = "database infrastructure founders";
    templateConfig.participantAccess = {
      enabled: true,
      browserSessionName: preparedSnowballTarget.sessionName,
    };
    const template = createTemplate({
      name: "Network Snowball",
      templateType: "prospecting",
      status: "active",
      config: JSON.stringify(templateConfig),
      isSystem: 1,
    });
    const stopSpy = vi.spyOn(
      resourceTeardown,
      "stopRunningRtxBrowserSessions",
    ).mockResolvedValue({ stopped: [], failed: [] });
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/health")) {
        return new Response(JSON.stringify({ app: "signals", status: "ok" }), { status: 200 });
      }
      if (url.endsWith("/cli/get-workspace/signals")) {
        return new Response(JSON.stringify({ workspace: { slug: "signals" } }), { status: 200 });
      }
      if (url.endsWith("/cli/create-thread/signals")) {
        return new Response(JSON.stringify({ thread: { slug: "network-snowball" } }), {
          status: 200,
        });
      }
      if (url.endsWith("/cli/send-message/signals/network-snowball")) {
        return Response.json(terminalDispatchRequired, { status: 409 });
      }
      return new Response(JSON.stringify({ error: `Unexpected request: ${url}` }), { status: 500 });
    }) as unknown as typeof fetch;

    const result = await runTemplateViaRtx(
      { templateId: template.id, signalsBaseUrl: "http://127.0.0.1:3099" },
      {
        ...process.env,
        RTX_APP_ID: "test-app-id",
        RTX_API_BASE_URL: "http://127.0.0.1:3001",
        STORAGE_DIR: storageDir,
      },
      fetchImpl,
    );

    expect(result.success).toBe(false);
    if (result.success || !result.workflowRunId) throw new Error("expected rejected dispatch");
    expect(snowballTargetMocks.releaseNetworkSnowballTargetForRun).toHaveBeenCalledOnce();
    expect(snowballTargetMocks.releaseNetworkSnowballTargetForRun).toHaveBeenCalledWith(
      result.workflowRunId,
    );
    expect(stopSpy).not.toHaveBeenCalled();
    const rejectedRun = getWorkflowRun(result.workflowRunId);
    // The person reads this text in the dialog, on the run and in its last step.
    expect(result).toMatchObject({
      error: NO_TERMINAL_AGENT_MESSAGE,
      errorCode: "terminal_dispatch_required",
      httpStatus: 409,
    });
    expect(JSON.parse(rejectedRun?.errors ?? "[]")).toEqual([NO_TERMINAL_AGENT_MESSAGE]);
    expect(JSON.parse(rejectedRun?.result ?? "{}")).toMatchObject({
      message: NO_TERMINAL_AGENT_MESSAGE,
      errorCode: "terminal_dispatch_required",
    });
    expect(listWorkflowSteps(result.workflowRunId).at(-1)).toMatchObject({
      status: "failed",
      error: NO_TERMINAL_AGENT_MESSAGE,
    });
    expect(JSON.parse(rejectedRun?.config ?? "{}"))
      .not.toHaveProperty(SNOWBALL_IDENTITY_SCOPE_TOKEN_CONFIG_KEY);
    expect(readWorkflowTerminalLifecycle(rejectedRun?.config)).toMatchObject({
      dispatch: { state: "failed" },
      cleanup: { requested: false, state: "not_requested" },
    });
  });

  it("retains exact routing evidence and cleanup intent when dispatch is ambiguous", async () => {
    const template = createTemplate({
      name: "Ambiguous Dispatch",
      templateType: "prospecting",
      status: "active",
      config: "{}",
      isSystem: 1,
    });
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/health")) {
        return new Response(JSON.stringify({ app: "signals", status: "ok" }), {
          status: 200,
        });
      }
      if (url.endsWith("/cli/get-workspace/signals")) {
        return new Response(JSON.stringify({ workspace: { slug: "signals" } }), {
          status: 200,
        });
      }
      if (url.endsWith("/cli/create-thread/signals")) {
        return new Response(JSON.stringify({ thread: { slug: "ambiguous-dispatch" } }), {
          status: 200,
        });
      }
      if (url.endsWith("/cli/send-message/signals/ambiguous-dispatch")) {
        throw new Error("desktop relay timed out after launch");
      }
      if (url.includes("/cli/list-browser-sessions")) {
        return new Response(JSON.stringify({ success: true, sessions: [] }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ error: `Unexpected request: ${url}` }), {
        status: 500,
      });
    }) as unknown as typeof fetch;

    const result = await runTemplateViaRtx(
      { templateId: template.id, signalsBaseUrl: "http://127.0.0.1:3099" },
      {
        ...process.env,
        RTX_APP_ID: "test-app-id",
        RTX_API_BASE_URL: "http://127.0.0.1:3001",
        STORAGE_DIR: storageDir,
      },
      fetchImpl,
    );

    // RTX answered the workspace and thread calls, so a lost send is a launch failure (#572).
    expect(result).toMatchObject({
      success: false,
      errorCode: "launch_failed",
      httpStatus: 502,
      details: { dispatchState: "uncertain", rtxErrorCode: "rtx_unavailable" },
    });
    if (result.success || !result.workflowRunId) throw new Error("expected uncertain dispatch");
    const lifecycle = readWorkflowTerminalLifecycle(
      getWorkflowRun(result.workflowRunId)?.config,
    );
    expect(lifecycle).toMatchObject({
      dispatch: {
        state: "uncertain",
        routing: {
          runId: result.workflowRunId,
          workspaceSlug: "signals",
          threadSlug: "ambiguous-dispatch",
        },
      },
      cleanup: { requested: true, state: "pending" },
    });
    expect(lifecycle?.dispatch.routing.briefPath).toContain(
      `workflow-runs/${result.workflowRunId}/brief.md`,
    );
    expect(lifecycle?.dispatch.routing.message).toContain(result.workflowRunId);
    expect(lifecycle?.dispatch.routing.message).toContain(
      lifecycle?.dispatch.routing.briefPath,
    );
  });

  it("persists the writing scope hash before the brief or dispatch leaves the server", async () => {
    // Ordering matters: an accepted dispatch holding a capability whose hash is not yet stored
    // would verify against nothing, permanently if the process died before the post-dispatch write.
    const template = createTemplate({
      name: "Contact Relationship Nurture",
      templateType: "nurture",
      status: "active",
      config: JSON.stringify(buildContactNurtureTemplateConfig()),
      isSystem: 1,
    });

    let hashAtDispatch: unknown;
    let runIdAtDispatch: string | undefined;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/health")) {
        return new Response(JSON.stringify({ app: "signals", status: "ok" }), { status: 200 });
      }
      if (url.endsWith("/cli/get-workspace/signals")) {
        return new Response(JSON.stringify({ workspace: { slug: "signals" } }), { status: 200 });
      }
      if (url.endsWith("/cli/create-thread/signals")) {
        return new Response(JSON.stringify({ thread: { slug: "nurture-thread" } }), { status: 200 });
      }
      if (url.endsWith("/cli/send-message/signals/nurture-thread")) {
        // Read the run row at the moment dispatch is being accepted.
        const run = db.select().from(workflowRuns).all().at(-1);
        runIdAtDispatch = run?.id;
        hashAtDispatch = JSON.parse(run?.config ?? "{}")[WRITING_SCOPE_TOKEN_CONFIG_KEY];
        return new Response(
          JSON.stringify({
            success: true,
            terminalDispatchAccepted: true,
            descriptor: { id: "runtime-nurture" },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/sdk/desktop/runtime-sessions/open-launcher")) {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: `Unexpected request: ${url}` }), { status: 500 });
    }) as unknown as typeof fetch;

    const result = await runTemplateViaRtx(
      {
        templateId: template.id,
        config: { approvalGate: { mode: "operator_choice", reason: "caller_owned" } },
        signalsBaseUrl: "http://127.0.0.1:3099",
      },
      {
        ...process.env,
        RTX_APP_ID: "test-app-id",
        RTX_API_BASE_URL: "http://127.0.0.1:3001",
        STORAGE_DIR: storageDir,
      },
      fetchImpl,
    );
    expect(result.success).toBe(true);
    if (!result.success) throw new Error(result.error);

    expect(runIdAtDispatch).toBe(result.workflowRunId);
    expect(hashAtDispatch).toMatch(/^[a-f0-9]{64}$/);

    const brief = readFileSync(
      join(storageDir, "working-data/signals/workflow-runs", result.workflowRunId, "brief.md"),
      "utf8",
    );
    const token = /writingScopeToken: "([^"]+)"/.exec(brief)?.[1];
    expect(token).toBeDefined();
    // The brief carries the plaintext capability and never the stored hash.
    expect(brief).not.toContain(String(hashAtDispatch));
    expect(brief).not.toContain(WRITING_SCOPE_TOKEN_CONFIG_KEY);
    // The token the agent was handed verifies against what was already persisted.
    expect(sha256(token!)).toBe(hashAtDispatch);
    expect(token!.startsWith(`${result.workflowRunId}.`)).toBe(true);
    // The hash survives the post-dispatch config write.
    expect(JSON.parse(getWorkflowRun(result.workflowRunId)?.config ?? "{}"))
      .toMatchObject({
        [WRITING_SCOPE_TOKEN_CONFIG_KEY]: hashAtDispatch,
        approvalGate: {
          schemaVersion: 1,
          mode: "locked_explicit",
          reason: "assist_only_mandate",
        },
      });
  });

  /** RealTimeX + Signals host stub for a composed nurture dispatch that is accepted. */
  function acceptedNurtureFetch(onDispatch?: (run: typeof workflowRuns.$inferSelect | undefined) => void) {
    return vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/health")) {
        return new Response(JSON.stringify({ app: "signals", status: "ok" }), { status: 200 });
      }
      if (url.endsWith("/cli/get-workspace/signals")) {
        return new Response(JSON.stringify({ workspace: { slug: "signals" } }), { status: 200 });
      }
      if (url.endsWith("/cli/create-thread/signals")) {
        return new Response(JSON.stringify({ thread: { slug: "nurture-thread" } }), { status: 200 });
      }
      if (url.endsWith("/cli/send-message/signals/nurture-thread")) {
        onDispatch?.(db.select().from(workflowRuns).all().at(-1));
        return new Response(
          JSON.stringify({ success: true, terminalDispatchAccepted: true, descriptor: { id: "runtime-nurture" } }),
          { status: 200 },
        );
      }
      if (url.endsWith("/sdk/desktop/runtime-sessions/open-launcher")) {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: `Unexpected request: ${url}` }), { status: 500 });
    }) as unknown as typeof fetch;
  }

  function nurtureTemplate(extra: Record<string, unknown> = {}) {
    return createTemplate({
      name: "Contact Relationship Nurture",
      templateType: "nurture",
      status: "active",
      config: JSON.stringify({ ...buildContactNurtureTemplateConfig(), ...extra }),
      isSystem: 1,
    });
  }

  it("stamps a default objective in the same write as the scope hash (#549)", async () => {
    const template = nurtureTemplate();
    let atDispatch: Record<string, unknown> = {};
    const result = await runTemplateViaRtx(
      { templateId: template.id, signalsBaseUrl: "http://127.0.0.1:3099" },
      { ...process.env, RTX_APP_ID: "test-app-id", RTX_API_BASE_URL: "http://127.0.0.1:3001", STORAGE_DIR: storageDir },
      acceptedNurtureFetch((run) => { atDispatch = JSON.parse(run?.config ?? "{}"); }),
    );
    if (!result.success) throw new Error(result.error);

    expect(atDispatch[WRITING_SCOPE_TOKEN_CONFIG_KEY]).toMatch(/^[a-f0-9]{64}$/);
    expect(atDispatch.accountObjective).toMatchObject({
      schemaVersion: 2,
      kind: "relationship_only",
      source: "default",
      objectiveId: expect.stringMatching(/^aobj_/),
    });
    const stored = JSON.parse(getWorkflowRun(result.workflowRunId)?.config ?? "{}");
    expect(stored.accountObjective).toEqual(atDispatch.accountObjective);
  });

  it("records template and run provenance, and the run override wins (#549)", async () => {
    const env = { ...process.env, RTX_APP_ID: "test-app-id", RTX_API_BASE_URL: "http://127.0.0.1:3001", STORAGE_DIR: storageDir };
    const template = nurtureTemplate({ accountObjective: { kind: "relationship_only" } });

    const fromTemplate = await runTemplateViaRtx(
      { templateId: template.id, signalsBaseUrl: "http://127.0.0.1:3099", freshThread: true },
      env,
      acceptedNurtureFetch(),
    );
    if (!fromTemplate.success) throw new Error(fromTemplate.error);
    expect(JSON.parse(getWorkflowRun(fromTemplate.workflowRunId)?.config ?? "{}").accountObjective)
      .toMatchObject({ kind: "relationship_only", source: "template_config" });

    const fromRun = await runTemplateViaRtx(
      {
        templateId: template.id,
        config: { accountObjective: { kind: "commercial", brief: { kind: "inline", text: "## Outcome\nBook an evaluation call." } } },
        signalsBaseUrl: "http://127.0.0.1:3099",
        freshThread: true,
      },
      env,
      acceptedNurtureFetch(),
    );
    if (!fromRun.success) throw new Error(fromRun.error);
    expect(JSON.parse(getWorkflowRun(fromRun.workflowRunId)?.config ?? "{}").accountObjective).toMatchObject({
      kind: "commercial",
      source: "run_config",
      parsed: { outcome: "Book an evaluation call." },
      limitations: ["offering_missing", "fit_missing", "success_missing"],
    });
  });

  it("refuses an invalid account objective with a typed 422 before creating a run (#549)", async () => {
    const template = nurtureTemplate();
    const runsBefore = db.select().from(workflowRuns).all().length;
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const env = { ...process.env, RTX_APP_ID: "test-app-id", STORAGE_DIR: storageDir };
    const refuse = (accountObjective: unknown) => runTemplateViaRtx(
      { templateId: template.id, config: { accountObjective }, signalsBaseUrl: "http://127.0.0.1:3099" },
      env,
      fetchImpl,
    );

    await expect(refuse({ kind: "commercial", brief: { kind: "inline", text: "## Fit\nFounders." } })).resolves.toMatchObject({
      success: false,
      errorCode: "invalid_account_objective",
      httpStatus: 422,
      details: { reason: "outcome_missing" },
    });
    await expect(refuse({ kind: "sales" })).resolves.toMatchObject({
      errorCode: "invalid_account_objective",
      details: { reason: "invalid", issues: expect.any(Array) },
    });
    await expect(refuse({ kind: "commercial", brief: { kind: "inline", text: `## Outcome\n${"x".repeat(16_400)}` } }))
      .resolves.toMatchObject({ details: { reason: "too_large" } });
    // A brief that needs the workspace cannot be read without one; nothing is started.
    await expect(refuse({ kind: "commercial", brief: { kind: "inline", text: "## Outcome\nPitch @PRODUCTS.md#engineering-workflow." } }))
      .resolves.toMatchObject({ details: { reason: "workspace_unavailable" } });
    await expect(refuse({ kind: "commercial", brief: { kind: "saved", path: "objectives/eng.md" } }))
      .resolves.toMatchObject({ details: { reason: "workspace_unavailable" } });

    expect(db.select().from(workflowRuns).all()).toHaveLength(runsBefore);
    // Only the workspace lookup ran: no health preflight, thread or dispatch.
    const urls = vi.mocked(fetchImpl).mock.calls.map(([request]) => String(request));
    expect(urls.filter((url) => /\/api\/health|\/cli\/(create-thread|send-message)/.test(url))).toEqual([]);
  });

  it("revokes the writing scope when terminal dispatch is rejected", async () => {
    // The plaintext token is already on disk in the brief by the time a send can be rejected, so a
    // live hash would let a filesystem reader mint a scope for a dispatch that never happened.
    const template = createTemplate({
      name: "Contact Relationship Nurture",
      templateType: "nurture",
      status: "active",
      config: JSON.stringify(buildContactNurtureTemplateConfig()),
      isSystem: 1,
    });

    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/health")) {
        return new Response(JSON.stringify({ app: "signals", status: "ok" }), { status: 200 });
      }
      if (url.endsWith("/cli/get-workspace/signals")) {
        return new Response(JSON.stringify({ workspace: { slug: "signals" } }), { status: 200 });
      }
      if (url.endsWith("/cli/create-thread/signals")) {
        return new Response(JSON.stringify({ thread: { slug: "nurture-thread" } }), { status: 200 });
      }
      if (url.endsWith("/cli/send-message/signals/nurture-thread")) {
        return new Response(
          JSON.stringify({
            success: false,
            terminalDispatchAccepted: false,
            code: "TERMINAL_DISPATCH_REQUIRED",
            error: "No terminal agent configured",
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/sdk/desktop/runtime-sessions/open-launcher")) {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: `Unexpected request: ${url}` }), { status: 500 });
    }) as unknown as typeof fetch;

    const result = await runTemplateViaRtx(
      { templateId: template.id, signalsBaseUrl: "http://127.0.0.1:3099" },
      {
        ...process.env,
        RTX_APP_ID: "test-app-id",
        RTX_API_BASE_URL: "http://127.0.0.1:3001",
        STORAGE_DIR: storageDir,
      },
      fetchImpl,
    );
    expect(result.success).toBe(false);
    if (result.success || !result.workflowRunId) throw new Error("expected a rejected dispatch");
    expect(getWorkflowRun(result.workflowRunId)).toMatchObject({ status: "failed" });

    // The brief was already written, so the plaintext token is recoverable from disk.
    const brief = readFileSync(
      join(storageDir, "working-data/signals/workflow-runs", result.workflowRunId, "brief.md"),
      "utf8",
    );
    const token = /writingScopeToken: "([^"]+)"/.exec(brief)?.[1];
    expect(token).toBeDefined();

    // The hash is gone, so that token now resolves to nothing and can stamp no scope.
    expect(JSON.parse(getWorkflowRun(result.workflowRunId)?.config ?? "{}"))
      .not.toHaveProperty(WRITING_SCOPE_TOKEN_CONFIG_KEY);
    expect(resolveComposedRunAuthorityByToken(db, token!)).toBeNull();

    const launchesBefore = db.select().from(launches).all().length;
    await expect(invokeAgentTool("upsert_launch", {
      name: "Launch from a rejected dispatch",
      writingScopeToken: token,
    })).rejects.toMatchObject({ details: { reason: "writing_scope_token_invalid" } });
    expect(db.select().from(launches).all()).toHaveLength(launchesBefore);
  });

  it("keeps the capability when dispatch was accepted but later bookkeeping fails", async () => {
    // The revocation guard is `!dispatchAccepted`: an agent that really was handed the brief must
    // not lose its capability because post-dispatch bookkeeping threw.
    const template = createTemplate({
      name: "Contact Relationship Nurture",
      templateType: "nurture",
      status: "active",
      config: JSON.stringify(buildContactNurtureTemplateConfig()),
      isSystem: 1,
    });
    vi.spyOn(workflowTemplates, "updateTemplate").mockImplementation(() => {
      throw new Error("bookkeeping exploded after dispatch");
    });

    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/health")) {
        return new Response(JSON.stringify({ app: "signals", status: "ok" }), { status: 200 });
      }
      if (url.endsWith("/cli/get-workspace/signals")) {
        return new Response(JSON.stringify({ workspace: { slug: "signals" } }), { status: 200 });
      }
      if (url.endsWith("/cli/create-thread/signals")) {
        return new Response(JSON.stringify({ thread: { slug: "nurture-thread" } }), { status: 200 });
      }
      if (url.endsWith("/cli/send-message/signals/nurture-thread")) {
        return new Response(
          JSON.stringify({
            success: true,
            terminalDispatchAccepted: true,
            descriptor: { id: "runtime-nurture" },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/sdk/desktop/runtime-sessions/open-launcher")) {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: `Unexpected request: ${url}` }), { status: 500 });
    }) as unknown as typeof fetch;

    const result = await runTemplateViaRtx(
      { templateId: template.id, signalsBaseUrl: "http://127.0.0.1:3099" },
      {
        ...process.env,
        RTX_APP_ID: "test-app-id",
        RTX_API_BASE_URL: "http://127.0.0.1:3001",
        STORAGE_DIR: storageDir,
      },
      fetchImpl,
    );
    expect(result.success).toBe(false);
    if (result.success || !result.workflowRunId) throw new Error("expected a bookkeeping failure");

    const brief = readFileSync(
      join(storageDir, "working-data/signals/workflow-runs", result.workflowRunId, "brief.md"),
      "utf8",
    );
    const token = /writingScopeToken: "([^"]+)"/.exec(brief)?.[1]!;
    expect(resolveComposedRunAuthorityByToken(db, token)).toMatchObject({
      workflowRunId: result.workflowRunId,
    });
  });

  function createResearchTemplateAndContact() {
    const contact = createContact({ name: "Sparse Contact", company: "Acme" });
    const template = createTemplate({
      name: "Contact Web Research",
      templateType: "enrichment",
      status: "active",
      config: JSON.stringify(buildContactWebResearchTemplateConfig()),
      isSystem: 1,
    });
    return { contact, template };
  }

  function researchFetch(options: { dispatchAccepted?: boolean } = {}) {
    return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/health")) {
        return new Response(JSON.stringify({ app: "signals", status: "ok" }), { status: 200 });
      }
      if (url.endsWith("/cli/get-workspace/signals")) {
        return new Response(JSON.stringify({ workspace: { slug: "signals" } }), { status: 200 });
      }
      if (url.endsWith("/cli/create-thread/signals")) {
        expect(JSON.parse(String(init?.body ?? "{}"))).toMatchObject({
          name: "Contact Enrich Profile",
        });
        return new Response(JSON.stringify({ thread: { slug: "contact-enrich-profile" } }), {
          status: 200,
        });
      }
      if (url.endsWith("/cli/send-message/signals/contact-enrich-profile")) {
        if (options.dispatchAccepted === false) {
          return new Response(
            JSON.stringify({
              success: false,
              terminalDispatchAccepted: false,
              code: "TERMINAL_DISPATCH_REQUIRED",
              error: "dispatch rejected",
            }),
            { status: 409 },
          );
        }
        return new Response(
          JSON.stringify({
            success: true,
            terminalDispatchAccepted: true,
            descriptor: { id: "runtime-research" },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/sdk/desktop/runtime-sessions/open-launcher")) {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: `Unexpected request: ${url}` }), {
        status: 500,
      });
    }) as unknown as typeof fetch;
  }

  it("persists the prepared target before dispatch and freezes it into the brief", async () => {
    const { contact, template } = createResearchTemplateAndContact();
    researchTargetMocks.prepareContactWebResearchTarget.mockResolvedValue({
      ok: true,
      target: preparedResearchTarget,
    });

    const result = await runTemplateViaRtx(
      {
        templateId: template.id,
        config: { contactId: contact.id },
        signalsBaseUrl: "http://127.0.0.1:3099",
      },
      {
        ...process.env,
        RTX_APP_ID: "test-app-id",
        RTX_API_BASE_URL: "http://127.0.0.1:3001",
        STORAGE_DIR: storageDir,
      },
      researchFetch(),
    );
    expect(result.success).toBe(true);
    if (!result.success) throw new Error(result.error);

    expect(JSON.parse(getWorkflowRun(result.workflowRunId)?.config ?? "{}")).toMatchObject({
      researchTarget: preparedResearchTarget,
      rtxRuntimeSessionId: "runtime-research",
      rtxThreadSlug: "contact-enrich-profile",
    });
    const briefPath = join(
      storageDir,
      "working-data/signals/workflow-runs",
      result.workflowRunId,
      "brief.md",
    );
    const brief = readFileSync(briefPath, "utf8");
    expect(brief).toContain("Session name: signals-publish");
    expect(brief).toContain("Start URL: https://www.linkedin.com/in/current");
    expect(brief).toContain("Lease ID: lease-research");
    expect(brief).toContain("Target ID: target-linkedin");
    expect(researchTargetMocks.releaseContactWebResearchTarget).not.toHaveBeenCalled();
  });

  it("names only shared details of the contact in the brief (#385)", async () => {
    researchTargetMocks.prepareContactWebResearchTarget.mockResolvedValue({ ok: true, target: preparedResearchTarget });
    const env = {
      ...process.env,
      RTX_APP_ID: "test-app-id",
      RTX_API_BASE_URL: "http://127.0.0.1:3001",
      STORAGE_DIR: storageDir,
    };
    const briefOf = async (scope: "shared" | "local_only") => {
      resetCoreTables();
      const { template } = createResearchTemplateAndContact();
      const person = createContact({ name: "Jordan Lee" });
      const job = createOrg({ name: `Hidden Job ${scope}` });
      createContactEmployment({ contactId: person.id, orgId: job.id, title: "Secret Cook", scope, source: "test" });
      createContactChannel({
        contactId: person.id, channelType: "email", value: "jordan@hidden-mail.example", isPrimary: true, scope, source: "test",
      });
      const result = await runTemplateViaRtx(
        { templateId: template.id, config: { contactId: person.id }, signalsBaseUrl: "http://127.0.0.1:3099" },
        env,
        researchFetch(),
      );
      if (!result.success) throw new Error(result.error);
      return readFileSync(join(storageDir, "working-data/signals/workflow-runs", result.workflowRunId, "brief.md"), "utf8");
    };

    const shared = await briefOf("shared");
    for (const text of ["hidden-mail.example", "Hidden Job", "Secret Cook"]) expect(shared).toContain(text);
    const hidden = await briefOf("local_only");
    expect(hidden).toContain("Jordan Lee");
    for (const text of ["hidden-mail.example", "Hidden", "Secret"]) expect(hidden).not.toContain(text);
    // The list of gaps is built from shared entries, too.
    expect(shared).not.toMatch(/ARPP gaps to prioritize: .*experience/);
    expect(hidden).toMatch(/ARPP gaps to prioritize: .*experience/);
  });

  it("tells the agent the employer, and allows the mailbox check only when it is switched on (#385)", async () => {
    researchTargetMocks.prepareContactWebResearchTarget.mockResolvedValue({ ok: true, target: preparedResearchTarget });
    const briefWith = async (smtpProbe: string) => {
      resetCoreTables();
      const { template } = createResearchTemplateAndContact();
      const person = createContact({ name: "Jordan Lee" });
      const job = createOrg({ name: "Acme", domain: "acme.example" });
      createContactEmployment({ contactId: person.id, orgId: job.id, source: "test" });
      vi.stubEnv("SIGNALS_EMAIL_SMTP_PROBE_ENABLED", smtpProbe);
      const result = await runTemplateViaRtx(
        { templateId: template.id, config: { contactId: person.id }, signalsBaseUrl: "http://127.0.0.1:3099" },
        { ...process.env, RTX_APP_ID: "test-app-id", RTX_API_BASE_URL: "http://127.0.0.1:3001", STORAGE_DIR: storageDir },
        researchFetch(),
      );
      vi.unstubAllEnvs();
      if (!result.success) throw new Error(result.error);
      const brief = readFileSync(join(storageDir, "working-data/signals/workflow-runs", result.workflowRunId, "brief.md"), "utf8");
      expect(brief).toContain(`Employer on record: "Acme" (organization ID ${job.id}, domain acme.example)`);
      return brief;
    };
    expect(await briefWith("true")).toContain("action probe once in this run");
    expect(await briefWith("false")).toContain("Don't call update_email_candidate with action probe");
  });

  it("fails preflight without writing a brief or dispatching", async () => {
    const { contact, template } = createResearchTemplateAndContact();
    researchTargetMocks.prepareContactWebResearchTarget.mockResolvedValue({
      ok: false,
      error: {
        code: "LOGIN_REQUIRED",
        message: "Open Settings → Platform connections and sign in.",
        details: { targetId: "target-linkedin", platform: "linkedin" },
      },
    });
    const fetchImpl = researchFetch();

    const result = await runTemplateViaRtx(
      {
        templateId: template.id,
        config: { contactId: contact.id },
        signalsBaseUrl: "http://127.0.0.1:3099",
      },
      {
        ...process.env,
        RTX_APP_ID: "test-app-id",
        RTX_API_BASE_URL: "http://127.0.0.1:3001",
        STORAGE_DIR: storageDir,
      },
      fetchImpl,
    );

    expect(result).toMatchObject({
      success: false,
      errorCode: "research_target_unavailable",
      httpStatus: 409,
      details: { reason: "LOGIN_REQUIRED" },
    });
    if (result.success || !result.workflowRunId) throw new Error("expected failed run");
    expect(getWorkflowRun(result.workflowRunId)).toMatchObject({ status: "failed", errorItems: 1 });
    expect(listWorkflowSteps(result.workflowRunId)).toEqual([
      expect.objectContaining({ tool: "platform_target_preflight", status: "failed" }),
    ]);
    expect(
      existsSync(
        join(
          storageDir,
          "working-data/signals/workflow-runs",
          result.workflowRunId,
          "brief.md",
        ),
      ),
    ).toBe(false);
    expect(
      vi.mocked(fetchImpl).mock.calls.some(([request]) => String(request).includes("/cli/send-message/")),
    ).toBe(false);
  });

  it("doesn't name the tab again when the agent reported before RealTimeX answered", async () => {
    const { contact, template } = createResearchTemplateAndContact();
    researchTargetMocks.prepareContactWebResearchTarget.mockResolvedValue({
      ok: true,
      target: { ...preparedResearchTarget, tabId: "TAB-1" },
    });
    const answer = researchFetch();
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/cli/send-message/")) {
        const run = listActiveContactWebResearchRuns()[0]!;
        expect(JSON.parse(run.config!).researchTarget.tabId).toBe("TAB-1");
        await researchTab.giveBackResearchTab(run.id, {}, fetchImpl);
      }
      return answer(input, init);
    }) as unknown as typeof fetch;
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const result = await runTemplateViaRtx(
      { templateId: template.id, config: { contactId: contact.id }, signalsBaseUrl: "http://127.0.0.1:3099" },
      { ...process.env, RTX_APP_ID: "test-app-id", RTX_API_BASE_URL: "http://127.0.0.1:3001", STORAGE_DIR: storageDir },
      fetchImpl,
    );
    if (!result.success) throw new Error(result.error);
    expect(JSON.parse(getWorkflowRun(result.workflowRunId!)!.config!).researchTarget).toEqual(preparedResearchTarget);
  });

  it("blanks the run's tab and releases the exact lease when dispatch is rejected", async () => {
    const giveBackTab = vi.spyOn(researchTab, "giveBackResearchTab").mockImplementation(async () => {
      expect(researchTargetMocks.releaseContactWebResearchTarget).not.toHaveBeenCalled();
    });
    const { contact, template } = createResearchTemplateAndContact();
    researchTargetMocks.prepareContactWebResearchTarget.mockResolvedValue({
      ok: true,
      target: preparedResearchTarget,
    });

    const result = await runTemplateViaRtx(
      {
        templateId: template.id,
        config: { contactId: contact.id },
        signalsBaseUrl: "http://127.0.0.1:3099",
      },
      {
        ...process.env,
        RTX_APP_ID: "test-app-id",
        RTX_API_BASE_URL: "http://127.0.0.1:3001",
        STORAGE_DIR: storageDir,
      },
      researchFetch({ dispatchAccepted: false }),
    );

    if (result.success) throw new Error("expected a rejected dispatch");
    expect(giveBackTab.mock.calls.map(([id]) => id)).toEqual([result.workflowRunId]);
    expect(researchTargetMocks.releaseContactWebResearchTarget).toHaveBeenCalledOnce();
    expect(researchTargetMocks.releaseContactWebResearchTarget).toHaveBeenCalledWith(
      "lease-research",
    );
  });

  it("transfers lease ownership after accepted dispatch even if later bookkeeping throws", async () => {
    const { contact, template } = createResearchTemplateAndContact();
    researchTargetMocks.prepareContactWebResearchTarget.mockResolvedValue({
      ok: true,
      target: preparedResearchTarget,
    });
    vi.spyOn(workflowTemplates, "updateTemplate").mockImplementation(() => {
      throw new Error("post-dispatch bookkeeping failed");
    });

    const result = await runTemplateViaRtx(
      {
        templateId: template.id,
        config: { contactId: contact.id },
        signalsBaseUrl: "http://127.0.0.1:3099",
      },
      {
        ...process.env,
        RTX_APP_ID: "test-app-id",
        RTX_API_BASE_URL: "http://127.0.0.1:3001",
        STORAGE_DIR: storageDir,
      },
      researchFetch(),
    );

    expect(result).toMatchObject({ success: false, error: "post-dispatch bookkeeping failed" });
    expect(researchTargetMocks.releaseContactWebResearchTarget).not.toHaveBeenCalled();
  });
});
