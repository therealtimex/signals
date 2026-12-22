import { beforeEach, describe, expect, it, vi } from "vitest";

const platformTargetMocks = vi.hoisted(() => ({
  prepareCurrentPlatformTarget: vi.fn(),
  releasePreparedPlatformTarget: vi.fn(),
}));
vi.mock("@/lib/platforms/platform-target-service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platforms/platform-target-service")>();
  return { ...actual, ...platformTargetMocks };
});

import { ensureBrowserConnection, registerPlatformTarget } from "@/lib/db/queries/platform-targets";
import { PlatformTargetError } from "@/lib/platforms/target-errors";
import { resetCoreTables } from "@/test/db";
import { verifyContactNurtureBrowserTarget } from "@/lib/workflows/contact-nurture-browser-preflight";
import {
  CONTACT_NURTURE_BROWSER_TARGET_CONFIG_KEY,
  readContactNurtureBrowserTarget,
} from "@/lib/workflows/contact-nurture-browser-target";

function prepared(platform: string, leaseId: string, sessionName = "signals-publish") {
  return {
    targetId: `target-${platform}`,
    platform,
    kind: "profile",
    sessionName,
    startUrl: "https://example.invalid/",
    expectedHandle: `@${platform}-owner`,
    verified: true,
    verifiedHandle: `@${platform}-owner`,
    activation: { switched: false },
    lease: { leaseId, expiresAt: 1_800_000_000 },
  };
}

const env = { RTX_APP_ID: "preflight-app", SERVER_URL: "http://127.0.0.1:3001" };
const fetchImpl = vi.fn() as unknown as typeof fetch;

describe("verifyContactNurtureBrowserTarget (#645)", () => {
  beforeEach(() => {
    platformTargetMocks.prepareCurrentPlatformTarget.mockReset();
    platformTargetMocks.releasePreparedPlatformTarget.mockReset().mockReturnValue({ released: true });
  });

  it("with no platform named, checks LinkedIn only and releases the lease it took", async () => {
    platformTargetMocks.prepareCurrentPlatformTarget.mockResolvedValueOnce(prepared("linkedin", "lease-li"));

    const result = await verifyContactNurtureBrowserTarget({ config: {}, workflowRunId: "run-1" }, env, fetchImpl);

    expect(result).toMatchObject({
      ok: true,
      target: { sessionName: "signals-publish", platform: "linkedin", targetId: "target-linkedin" },
    });
    expect(platformTargetMocks.prepareCurrentPlatformTarget.mock.calls.map(([input]) => input)).toEqual([
      { platform: "linkedin", intent: "browse", holder: "contact-nurture:run-1" },
    ]);
    expect(platformTargetMocks.releasePreparedPlatformTarget).toHaveBeenCalledExactlyOnceWith("lease-li");
  });

  it("with LinkedIn signed out, fails as no_signed_in_session without trying X", async () => {
    platformTargetMocks.prepareCurrentPlatformTarget.mockRejectedValue(
      new PlatformTargetError("LOGIN_REQUIRED", "signed out"),
    );

    const result = await verifyContactNurtureBrowserTarget({ config: {}, workflowRunId: "run-2" }, env, fetchImpl);

    expect(result).toMatchObject({
      ok: false,
      error: { code: "no_signed_in_session", reason: "LOGIN_REQUIRED", platform: "linkedin", sessionName: "signals-publish" },
    });
    expect(result.ok ? "" : result.error.message).toMatch(/No signed-in LinkedIn session.*Settings → Platform connections/);
    expect(platformTargetMocks.prepareCurrentPlatformTarget).toHaveBeenCalledOnce();
    expect(platformTargetMocks.releasePreparedPlatformTarget).not.toHaveBeenCalled();
  });

  it("checks the platform the brief renders, whatever its case", async () => {
    platformTargetMocks.prepareCurrentPlatformTarget.mockResolvedValueOnce(prepared("x", "lease-x"));

    const result = await verifyContactNurtureBrowserTarget(
      { config: { targetPlatform: "X" }, workflowRunId: "run-upper" },
      env,
      fetchImpl,
    );

    expect(result).toMatchObject({ ok: true, target: { platform: "x" } });
    expect(platformTargetMocks.prepareCurrentPlatformTarget.mock.calls.map(([input]) => input.platform)).toEqual(["x"]);
  });

  it("checks LinkedIn, without refusing, when the run's platform is one the check cannot read", async () => {
    platformTargetMocks.prepareCurrentPlatformTarget.mockResolvedValueOnce(prepared("linkedin", "lease-li"));

    const result = await verifyContactNurtureBrowserTarget(
      { config: { targetPlatform: "github" }, workflowRunId: "run-github" },
      env,
      fetchImpl,
    );

    expect(result).toMatchObject({ ok: true, target: { platform: "linkedin" } });
  });

  it("fails closed with no_signed_in_session when the check throws something unexpected", async () => {
    platformTargetMocks.prepareCurrentPlatformTarget.mockRejectedValue(new Error("database is locked"));

    const result = await verifyContactNurtureBrowserTarget(
      { config: { targetPlatform: "x" }, workflowRunId: "run-3" },
      env,
      fetchImpl,
    );

    expect(result).toMatchObject({ ok: false, error: { code: "no_signed_in_session", reason: "CHECK_FAILED", platform: "x" } });
    expect(result.ok ? "" : result.error.message).toMatch(/Settings → Platform connections/);
  });

  it("says the session is busy, not signed out, when another workflow holds it", async () => {
    platformTargetMocks.prepareCurrentPlatformTarget.mockRejectedValue(
      new PlatformTargetError("SESSION_LEASE_HELD", "held"),
    );

    const result = await verifyContactNurtureBrowserTarget(
      { config: { targetPlatform: "linkedin" }, workflowRunId: "run-4" },
      env,
      fetchImpl,
    );

    expect(result).toMatchObject({ ok: false, error: { code: "no_signed_in_session", reason: "SESSION_LEASE_HELD" } });
    expect(result.ok ? "" : result.error.message).toMatch(/in use by another workflow\. Nothing needs changing in Settings/);
    // A named platform is not swapped for another one.
    expect(platformTargetMocks.prepareCurrentPlatformTarget).toHaveBeenCalledOnce();
  });

  it("refuses a configured profile that cannot browse, before any browser call", async () => {
    resetCoreTables();
    const connection = ensureBrowserConnection({ sessionName: "signals-publish", kind: "shared", source: "test" });
    const publishOnly = registerPlatformTarget({
      connectionId: connection.id,
      platform: "linkedin",
      kind: "page",
      name: "Company page",
      handle: "/company/example",
      capabilities: ["publish"],
      source: "test",
    });

    const result = await verifyContactNurtureBrowserTarget(
      { config: { targetId: publishOnly.id }, workflowRunId: "run-no-browse" },
      env,
      fetchImpl,
    );

    expect(result).toMatchObject({
      ok: false,
      error: { code: "no_signed_in_session", reason: "TARGET_CAPABILITY_UNSUPPORTED", platform: "linkedin" },
    });
    expect(platformTargetMocks.prepareCurrentPlatformTarget).not.toHaveBeenCalled();
  });

  it("names no platform when the configured profile is missing and the run names none", async () => {
    resetCoreTables();

    const result = await verifyContactNurtureBrowserTarget(
      { config: { targetId: "target-gone" }, workflowRunId: "run-missing-profile" },
      env,
      fetchImpl,
    );

    expect(result).toMatchObject({ ok: false, error: { code: "no_signed_in_session", reason: "TARGET_NOT_FOUND", platform: null } });
    const message = result.ok ? "" : result.error.message;
    expect(message).not.toMatch(/LinkedIn|X |Facebook/);
    expect(message).toMatch(/acting profile is unavailable/);
    expect(platformTargetMocks.prepareCurrentPlatformTarget).not.toHaveBeenCalled();
  });

  it("keeps a checked target only when it is well formed", () => {
    expect(readContactNurtureBrowserTarget({})).toBeNull();
    expect(
      readContactNurtureBrowserTarget({ [CONTACT_NURTURE_BROWSER_TARGET_CONFIG_KEY]: { sessionName: "x", platform: "myspace", targetId: "t" } }),
    ).toBeNull();
    expect(
      readContactNurtureBrowserTarget({
        [CONTACT_NURTURE_BROWSER_TARGET_CONFIG_KEY]: { sessionName: "signals-publish", platform: "linkedin", targetId: "t" },
      }),
    ).toEqual({ sessionName: "signals-publish", platform: "linkedin", targetId: "t", verifiedHandle: null, verifiedAt: 0 });
  });
});
