import { describe, expect, it } from "vitest";
import autonomousContract from "../../../scripts/app-automation/scenarios/issue-413-autonomous-path.contract.mjs";
import {
  PUBLISH_CAPABLE_PLATFORMS,
  getSurfaceCapabilities,
} from "@/lib/writing/capabilities";
import { WRITING_INTENT_MANDATES } from "@/lib/writing/writing-intent";
import {
  NURTURE_APPROVAL_GATE_CONFIG_KEY,
  NURTURE_SURFACE_APPROVAL_FLOOR,
  readNurtureApprovalGate,
  resolveNurtureApprovalGate,
} from "@/lib/workflows/nurture-approval-gate";

describe("resolveNurtureApprovalGate", () => {
  it.each(["x", "linkedin", "facebook", null] as const)(
    "locks %s to explicit approval under the assist-only mandate",
    (platform) => {
      expect(resolveNurtureApprovalGate(platform)).toMatchObject({
        mode: "locked_explicit",
        reason: "assist_only_mandate",
        platform,
      });
    },
  );

  it("pins every direct-message floor to explicit regardless of registry capability", () => {
    for (const [surface, floor] of Object.entries(NURTURE_SURFACE_APPROVAL_FLOOR)) {
      if (!surface.endsWith("/direct_message")) continue;
      expect(floor).toBe("explicit");
      const platform = surface.split("/")[0] as "x" | "linkedin" | "facebook";
      const gate = resolveNurtureApprovalGate(platform, (candidate) => ({
        ...getSurfaceCapabilities(candidate),
        publish: "direct",
        mandate: null,
      }));
      expect(gate.surfaces.find((row) => row.surface === surface)).toMatchObject({
        approval: "explicit",
        reason: "explicit_floor",
      });
    }
  });

  it("unlocks only a capability-floor surface with a publish adapter and widened mandate", () => {
    const gate = resolveNurtureApprovalGate("x", (surface) =>
      surface === "x/reply"
        ? { ...getSurfaceCapabilities(surface), publish: "direct", mandate: null }
        : getSurfaceCapabilities(surface),
    );
    expect(gate).toMatchObject({ mode: "operator_choice", reason: "publish_capable" });
    expect(gate.surfaces).toEqual([
      expect.objectContaining({ surface: "x/reply", approval: "operator_choice" }),
      expect.objectContaining({ surface: "x/direct_message", approval: "explicit" }),
    ]);
  });

  it("names the missing publish adapter when no mandate locks the gate", () => {
    const gate = resolveNurtureApprovalGate("x", (surface) => ({
      ...getSurfaceCapabilities(surface),
      publish: "draft_only",
      mandate: null,
    }));
    expect(gate).toMatchObject({ mode: "locked_explicit", reason: "no_publish_adapter" });
  });

  it("reads a stored gate that leaves the choice to the operator", () => {
    const gate = resolveNurtureApprovalGate("x", (surface) => ({
      ...getSurfaceCapabilities(surface),
      publish: "direct",
      mandate: null,
    }));
    expect(gate.mode).toBe("operator_choice");
    expect(readNurtureApprovalGate({ [NURTURE_APPROVAL_GATE_CONFIG_KEY]: gate })).toEqual(gate);
  });

  it.each([
    ["null", null],
    ["a text", "x/reply"],
    ["without a name", { surface: undefined }],
    ["without a publish capability", { publish: undefined }],
    ["with an unknown mandate", { mandate: "autonomous" }],
    ["with an unknown floor", { floor: "none" }],
    ["with an unknown approval", { approval: "none" }],
    ["without a reason", { reason: undefined }],
  ])("reads no gate with a surface that is damaged: %s", (_name, damage) => {
    const gate = resolveNurtureApprovalGate("x");
    const [first, second] = gate.surfaces;
    const damaged = damage && typeof damage === "object" ? { ...second, ...damage } : damage;
    const read = () =>
      readNurtureApprovalGate({ [NURTURE_APPROVAL_GATE_CONFIG_KEY]: { ...gate, surfaces: [first, damaged] } });
    expect(read).not.toThrow();
    expect(read()).toBeNull();
  });

  it("round-trips only a server-stamped gate", () => {
    const gate = resolveNurtureApprovalGate("x");
    expect(readNurtureApprovalGate({ [NURTURE_APPROVAL_GATE_CONFIG_KEY]: gate })).toEqual(gate);
    expect(readNurtureApprovalGate({ [NURTURE_APPROVAL_GATE_CONFIG_KEY]: { mode: "locked_explicit" } })).toBeNull();
  });

  it("keeps the blocked contract tied to the live mandate and registry", () => {
    expect(autonomousContract.reachability.by).toBe(`${WRITING_INTENT_MANDATES[0]}_mandate`);
    for (const platform of PUBLISH_CAPABLE_PLATFORMS.filter((value) =>
      value === "x" || value === "linkedin" || value === "facebook",
    )) {
      expect(resolveNurtureApprovalGate(platform).mode).toBe("locked_explicit");
    }
  });
});
