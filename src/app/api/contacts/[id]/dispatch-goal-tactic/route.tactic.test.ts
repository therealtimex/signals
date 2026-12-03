import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/contacts/[id]/dispatch-goal-tactic/route";
import { upsertPersona } from "@/lib/db/queries/personas";
import { listTasks } from "@/lib/db/queries/tasks";
import type { PersonalityStatusDependencies } from "@/lib/personality/status";
import { resetPersonalityStore } from "@/lib/personality/store-paths";
import { resetWritingStore } from "@/lib/writing/voice-profile-store";
import { resetCoreTables } from "@/test/db";
import { createDispatchContact, seedDispatchFixture } from "@/test/dispatch-goal-fixture";

const state = vi.hoisted(() => ({
  rtxCalls: [] as Array<{ systemPrompt?: string; config?: Record<string, unknown> }>,
  personality: {} as Record<string, unknown>,
}));

vi.mock("@/lib/agents/run-template-via-rtx", () => ({
  runTemplateViaRtx: vi.fn(async (input: { systemPrompt?: string; config?: Record<string, unknown> }) => {
    state.rtxCalls.push(input);
    return { success: true, workflowRunId: "run-tactic", threadPath: "Signals/Contact Relationship Nurture" };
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

describe("dispatch-goal-tactic tactic text for a LinkedIn contact (#593)", () => {
  let storageDir = "";

  beforeEach(async () => {
    resetCoreTables();
    resetPersonalityStore();
    resetWritingStore();
    state.rtxCalls.length = 0;
    storageDir = mkdtempSync(join(tmpdir(), "signals-dispatch-tactic-"));
    const fixture = await seedDispatchFixture(storageDir, { voice: "approved", defaultTarget: "verified" });
    state.personality = fixture.personality;
  });

  afterEach(() => {
    rmSync(storageDir, { recursive: true, force: true });
  });

  it("writes the LinkedIn tactic the run is for, with no placeholder and no unsupported trigger", async () => {
    const contact = createDispatchContact("Yuri Probe");
    upsertPersona({
      contactId: contact.id,
      archetype: "Unknown from available evidence",
      tone: "Unknown from available evidence",
      summary: "Imported founder",
      interests: [],
      conversionTriggers: [],
      engagementFormats: [],
      confidence: 0.35,
    });

    const response = await POST(
      new NextRequest(`http://127.0.0.1:3000/api/contacts/${contact.id}/dispatch-goal-tactic`, {
        method: "POST",
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ id: contact.id }) },
    );
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(state.rtxCalls[0]!.config).toMatchObject({ targetPlatform: "linkedin" });
    const task = listTasks({ assignee: "agent" })[0]!;
    for (const text of [body.tactic.agentPrompt, state.rtxCalls[0]!.systemPrompt!, task.description!]) {
      expect(text).toContain("Send connection request to @yuri-probe");
      expect(text).not.toContain("high-signal technical observation");
      expect(text).not.toContain("Unknown from available evidence");
      expect(text).not.toContain("shared technical interests");
    }
  });
});
