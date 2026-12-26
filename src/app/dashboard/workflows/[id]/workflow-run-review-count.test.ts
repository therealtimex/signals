// @vitest-environment happy-dom

/** The number "awaiting review" is the number of proposals that offer a decision (#816). */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db/client";
import { ensureBrowserConnection, registerPlatformTarget } from "@/lib/db/queries/platform-targets";
import { createTemplate } from "@/lib/db/queries/workflow-templates";
import { getWorkflowRun } from "@/lib/db/queries/workflows";
import { variants } from "@/lib/db/schema";
import { seedNurtureProposalFixture } from "@/lib/db/seed-fixtures/nurture-proposals";
import { resetPersonalityStore } from "@/lib/personality/store-paths";
import { setTargetRepresentation } from "@/lib/personality/use-cases";
import { buildContactNurtureTemplateConfig } from "@/lib/workflows/contact-relationship-nurture";
import { materializeVariantWithRunner } from "@/lib/writing/materialize";
import { withPersonalityWritingGuard } from "@/lib/writing/personality-guard";
import { rejectWritingProposal, requestWritingProposalRevision, revokeVariantApproval } from "@/lib/writing/variant-writing";
import { listWorkflowRunProposals } from "@/lib/writing/workflow-run-proposals";
import { resetCoreTables } from "@/test/db";
import { installPersonalityBinding, personalityWorkspace } from "@/test/personality-writing-fixture";
import { WorkflowRunLive } from "./workflow-run-live";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));

describe("the number of proposals awaiting review", () => {
  let container: HTMLDivElement;
  let storageDir: string;
  let root: Root | undefined;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    resetCoreTables();
    resetPersonalityStore();
    storageDir = mkdtempSync(join(tmpdir(), "signals-review-count-"));
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    act(() => root?.unmount());
    container.remove();
    vi.unstubAllGlobals();
    rmSync(storageDir, { recursive: true, force: true });
  });

  async function seed() {
    const authority = await installPersonalityBinding(personalityWorkspace(storageDir));
    const target = registerPlatformTarget({
      connectionId: ensureBrowserConnection({ sessionName: "review-count" }).id,
      platform: "x", kind: "account", name: "Probe target", handle: "@probe", capabilities: ["publish"], source: "test",
    });
    await setTargetRepresentation({
      targetId: target.id, bindingId: authority.binding.id,
      represents: { kind: "self", contactId: authority.self.id },
      evidence: { kind: "ui", route: "/settings/personality" },
    }, authority.dependencies);
    createTemplate({
      name: "Contact Relationship Nurture", templateType: "nurture", status: "active",
      config: JSON.stringify(buildContactNurtureTemplateConfig()), isSystem: 1,
    });
    const { workflowRunId, variantIds } = await seedNurtureProposalFixture({
      label: "test-issue-816",
      dependencies: {
        ...authority.dependencies,
        probeCapability: async () => ({
          state: "available", version: 1,
          ref: { key: "workspace.personality.transactions", version: 1, schemaVersion: 1, fileHash: "sha256-hex" },
          maxFiles: 16, maxFileBytes: 1024 * 1024, maxTotalBytes: 4 * 1024 * 1024,
        }),
      },
    });
    const evidence = { kind: "ui" as const, route: `/dashboard/workflows/${workflowRunId}` };
    const approve = async (variantId: string) => {
      const result = await withPersonalityWritingGuard(
        (guard, tx) => materializeVariantWithRunner({ variantId, approval: { by: "user", evidence } }, guard, tx),
        authority.dependencies,
      );
      expect("gateError" in result).toBe(false);
    };
    return { runId: workflowRunId, variantIds, evidence, approve };
  }

  /** The number in the heading, above the proposals, and of the cards with a button to approve. */
  async function shown(runId: string) {
    const answer = listWorkflowRunProposals(runId);
    vi.stubGlobal("fetch", vi.fn(async (url: string) => String(url).includes("/proposals")
      ? new Response(JSON.stringify(answer), { status: 200, headers: { "Content-Type": "application/json" } })
      : new Response("{}", { status: 404 })));
    act(() => root?.unmount());
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(WorkflowRunLive, {
        initialRun: { ...getWorkflowRun(runId)!, status: "completed" },
        initialAgentThread: { state: "none", threadPath: null },
        initialProposalSummary: answer.summary,
      }));
    });
    await vi.waitFor(() => expect(container.textContent).toMatch(/3 total · /));
    const heading = container.querySelector('[data-testid="workflow-run-status"]')!;
    const decisions = [...container.querySelectorAll('[data-testid="workflow-proposal-card"] button')]
      .filter((button) => button.textContent?.startsWith("Approve"));
    return {
      heading: Number(/(\d+) awaiting review/.exec(heading.textContent ?? "")?.[1] ?? 0),
      line: Number(/3 total · (\d+) awaiting review/.exec(container.textContent ?? "")?.[1]),
      decisions: decisions.length,
    };
  }
  const all = (count: number) => ({ heading: count, line: count, decisions: count });

  it("doesn't go up when the approval of a draft is withdrawn", async () => {
    const { runId, variantIds: [first, second], approve } = await seed();
    expect(await shown(runId)).toEqual(all(3));
    await approve(first!);
    expect(await shown(runId)).toEqual(all(2));
    revokeVariantApproval(first!, "user");
    expect(await shown(runId)).toEqual(all(2));
    expect(listWorkflowRunProposals(runId).summary).toMatchObject({ materialized: 1, revoked: 1 });

    // Without a draft, a withdrawn approval still leaves something to decide.
    revokeVariantApproval(second!, "user");
    expect(await shown(runId)).toEqual(all(2));
  });

  it("leaves out rejected and blocked proposals, and keeps one with a requested revision", async () => {
    const { runId, variantIds: [first, second, third], evidence } = await seed();
    requestWritingProposalRevision(first!, { evidence, note: "Name the project." });
    expect(await shown(runId)).toEqual(all(3));
    rejectWritingProposal(second!, { evidence, note: "Not now." });
    expect(await shown(runId)).toEqual(all(2));
    const stored = db.select().from(variants).where(eq(variants.id, third!)).get()!;
    const metadata = JSON.parse(stored.metadata!) as { writing: { audit: { verdict: string } } };
    metadata.writing.audit.verdict = "block";
    db.update(variants).set({ metadata: JSON.stringify(metadata) }).where(eq(variants.id, third!)).run();
    expect(await shown(runId)).toEqual(all(1));
  });
});
