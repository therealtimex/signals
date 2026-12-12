import { beforeEach, describe, expect, it, vi } from "vitest";

const platformTargetMocks = vi.hoisted(() => ({
  preparePlatformTarget: vi.fn(),
  prepareCurrentPlatformTarget: vi.fn(),
  releasePreparedPlatformTarget: vi.fn(),
}));
vi.mock("@/lib/platforms/platform-target-service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platforms/platform-target-service")>();
  return { ...actual, ...platformTargetMocks };
});

import { PlatformTargetError } from "@/lib/platforms/target-errors";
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

const env = { RTX_APP_ID: "preflight-app" };
const fetchImpl = vi.fn() as unknown as typeof fetch;

describe("verifyContactNurtureBrowserTarget (#645)", () => {
  beforeEach(() => {
    platformTargetMocks.preparePlatformTarget.mockReset();
    platformTargetMocks.prepareCurrentPlatformTarget.mockReset();
    platformTargetMocks.releasePreparedPlatformTarget.mockReset().mockReturnValue({ released: true });
  });

  it("with no platform named, tries LinkedIn then X and releases the lease it took", async () => {
    platformTargetMocks.prepareCurrentPlatformTarget
      .mockRejectedValueOnce(new PlatformTargetError("LOGIN_REQUIRED", "signed out"))
      .mockResolvedValueOnce(prepared("x", "lease-x"));

    const result = await verifyContactNurtureBrowserTarget({ config: {}, workflowRunId: "run-1" }, env, fetchImpl);

    expect(result).toMatchObject({
      ok: true,
      target: { sessionName: "signals-publish", platform: "x", targetId: "target-x", verifiedHandle: "@x-owner" },
    });
    expect(platformTargetMocks.prepareCurrentPlatformTarget.mock.calls.map(([input]) => input)).toEqual([
      { platform: "linkedin", intent: "browse", holder: "contact-nurture:run-1" },
      { platform: "x", intent: "browse", holder: "contact-nurture:run-1" },
    ]);
    expect(platformTargetMocks.releasePreparedPlatformTarget).toHaveBeenCalledExactlyOnceWith("lease-x");
  });

  it("with neither platform signed in, fails as no_signed_in_session", async () => {
    platformTargetMocks.prepareCurrentPlatformTarget.mockRejectedValue(
      new PlatformTargetError("LOGIN_REQUIRED", "signed out"),
    );

    const result = await verifyContactNurtureBrowserTarget({ config: {}, workflowRunId: "run-2" }, env, fetchImpl);

    expect(result).toMatchObject({
      ok: false,
      error: { code: "no_signed_in_session", reason: "NO_PLATFORM_SIGNED_IN", sessionName: "signals-publish" },
    });
    expect(result.ok ? "" : result.error.message).toMatch(/No signed-in LinkedIn or X session/);
    expect(platformTargetMocks.releasePreparedPlatformTarget).not.toHaveBeenCalled();
  });

  it("checks a configured acting profile through its own target and releases the lease", async () => {
    platformTargetMocks.preparePlatformTarget.mockResolvedValue(prepared("linkedin", "lease-profile"));

    const result = await verifyContactNurtureBrowserTarget(
      { config: { targetId: "target-linkedin", targetPlatform: "x" }, workflowRunId: "run-3" },
      env,
      fetchImpl,
    );

    expect(result).toMatchObject({ ok: true, target: { platform: "linkedin", targetId: "target-linkedin" } });
    expect(platformTargetMocks.preparePlatformTarget).toHaveBeenCalledExactlyOnceWith(
      { targetId: "target-linkedin", intent: "browse", holder: "contact-nurture:run-3" },
      env,
      fetchImpl,
    );
    expect(platformTargetMocks.prepareCurrentPlatformTarget).not.toHaveBeenCalled();
    expect(platformTargetMocks.releasePreparedPlatformTarget).toHaveBeenCalledExactlyOnceWith("lease-profile");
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
    expect(result.ok ? "" : result.error.message).toMatch(/in use by another workflow/);
    // A named platform is not swapped for another one.
    expect(platformTargetMocks.prepareCurrentPlatformTarget).toHaveBeenCalledOnce();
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
