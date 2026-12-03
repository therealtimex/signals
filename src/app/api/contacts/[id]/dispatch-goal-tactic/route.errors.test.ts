import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/contacts/[id]/dispatch-goal-tactic/route";
import { AgentToolError, type AgentToolErrorCode } from "@/lib/agent-tools/types";
import { createContact } from "@/lib/db/queries/contacts";
import { resetCoreTables } from "@/test/db";

// The route answers a dispatch's AgentToolError with the status every agent-tools route uses
// (`agentToolErrorStatus`), so a busy or conflicted store is not an internal error (#609 review).

const state = vi.hoisted(() => ({ error: null as Error | null }));

vi.mock("@/lib/workflows/dispatch-goal-tactic", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/workflows/dispatch-goal-tactic")>();
  return {
    ...actual,
    dispatchGoalTactic: vi.fn(async () => {
      throw state.error;
    }),
  };
});

async function dispatch(contactId: string) {
  const response = await POST(
    new NextRequest(`http://127.0.0.1:3000/api/contacts/${contactId}/dispatch-goal-tactic`, {
      method: "POST",
      body: JSON.stringify({}),
    }),
    { params: Promise.resolve({ id: contactId }) },
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

describe("POST /api/contacts/[id]/dispatch-goal-tactic error statuses", () => {
  let contactId = "";

  beforeEach(() => {
    resetCoreTables();
    contactId = createContact({ name: "Status Probe" }).id;
  });

  it.each<[AgentToolErrorCode, number]>([
    ["STORE_BUSY", 503],
    ["WORKSPACE_UNAVAILABLE", 503],
    ["STORE_CONFLICT", 409],
    ["CONFLICT", 409],
    ["VALIDATION_ERROR", 400],
    ["EXECUTION_ERROR", 500],
  ])("answers %s with %i and its message", async (code, status) => {
    state.error = new AgentToolError(code, `${code} from the dispatch`);

    const result = await dispatch(contactId);

    expect(result.status).toBe(status);
    expect(result.body.error).toBe(`${code} from the dispatch`);
  });

  // #610 review: objectives gives every AgentToolError an errorCode; this route gave one only to
  // a refusal with a reason.
  it.each<AgentToolErrorCode>(["STORE_BUSY", "WORKSPACE_UNAVAILABLE", "STORE_CONFLICT", "CONFLICT", "VALIDATION_ERROR", "EXECUTION_ERROR"])(
    "answers %s without a reason with its lower-cased code as errorCode",
    async (code) => {
      state.error = new AgentToolError(code, `${code} from the dispatch`);

      const result = await dispatch(contactId);

      expect(result.body).toEqual({ error: `${code} from the dispatch`, errorCode: code.toLowerCase() });
    },
  );

  it("keeps the preflight 409 with its errorCode and reasons", async () => {
    const preflight = [{ code: "no_approved_voice_profile", draftVoiceProfiles: [], message: "No approved voice profile" }];
    state.error = new AgentToolError("CONFLICT", "No approved voice profile", {
      reason: "dispatch_preflight_failed",
      preflight,
    });

    const result = await dispatch(contactId);

    expect(result.status).toBe(409);
    expect(result.body).toEqual({
      error: "No approved voice profile",
      errorCode: "dispatch_preflight_failed",
      preflight,
    });
  });

  // #610 review: HTTP callers got goal_platform_unsupported only as message text.
  it("answers a refusal that has a reason with that reason as errorCode, and its details", async () => {
    const details = { reason: "goal_platform_unsupported", goal: "connect", platform: "x", use: "follow_back" };
    state.error = new AgentToolError("VALIDATION_ERROR", "connect is LinkedIn-only", details);

    const result = await dispatch(contactId);

    expect(result.status).toBe(400);
    expect(result.body).toEqual({ error: "connect is LinkedIn-only", errorCode: "goal_platform_unsupported", details });
  });

  it("keeps the not_found errorCode on a 404", async () => {
    state.error = new AgentToolError("NOT_FOUND", "Contact not found");

    const result = await dispatch(contactId);

    expect(result.status).toBe(404);
    expect(result.body).toEqual({ error: "Contact not found", errorCode: "not_found" });
  });

  it("answers an error that is not an AgentToolError with 500", async () => {
    state.error = new Error("boom");

    const result = await dispatch(contactId);

    expect(result.status).toBe(500);
    expect(result.body.error).toBe("boom");
  });
});
