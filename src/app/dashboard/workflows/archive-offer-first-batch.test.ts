// @vitest-environment happy-dom

/**
 * "Only the first N" takes N contacts, also when the template has another batch size by the time of
 * the press (#183). The page is rendered and talks to the real routes on a scratch database; only
 * the writing of a persona is simulated.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET as getBacklog } from "@/app/api/workflows/templates/[id]/backlog/route";
import { PATCH as patchTemplate } from "@/app/api/workflows/templates/[id]/route";
import { POST as runTemplate } from "@/app/api/workflows/templates/[id]/run/route";
import { ArchivePipelineFollowUp } from "@/app/dashboard/workflows/archive-pipeline-follow-up";
import { db } from "@/lib/db/client";
import { createContact } from "@/lib/db/queries/contacts";
import { createTemplate } from "@/lib/db/queries/workflow-templates";
import { scheduledJobs, workflowRuns } from "@/lib/db/schema";
import { PIPELINE_STEP_HANDLERS } from "@/lib/workflows/pipeline/handlers";
import { resetCoreTables } from "@/test/db";
import {
  seedActiveIdentity,
  seedCachedAvatar,
  seedSharedPersona,
  setContactOrdering,
} from "@/test/profile-pipeline-fixture";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

let container: HTMLDivElement;
let root: Root;
let templateId = "";

const config = (batchSize: number) => JSON.stringify({ pipeline: {
  version: 2, planner: "contact_profile", batchSize, scheduleDrain: true,
  steps: [{ id: "persona", executor: "llm", handler: "generate_persona" }],
} });
const request = (url: string, init?: RequestInit) => new Request(`http://localhost${url}`, init) as NextRequest;
const context = () => ({ params: Promise.resolve({ id: templateId }) });
const button = (name: string) =>
  [...container.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === name);

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  resetCoreTables();
  db.delete(scheduledJobs).run();
  // Where a scheduler runs, the template's own setting would queue the rest.
  vi.stubEnv("SIGNALS_SCHEDULER_ENABLED", "1");
  vi.spyOn(PIPELINE_STEP_HANDLERS, "generate_persona").mockImplementation(async (ids, ctx) => {
    for (const contactId of ids) seedSharedPersona(contactId);
    return {
      stepId: ctx.stepId, aborted: false,
      outcomes: ids.map((contactId) => ({ contactId, status: "generated" as const })),
    };
  });
  templateId = createTemplate({
    name: "Contact profile pipeline", description: "", templateType: "enrichment", status: "active",
    systemPrompt: "", config: config(20),
  }).id;
  for (let index = 0; index < 60; index++) {
    const contact = createContact({ name: `Contact ${index}` });
    seedActiveIdentity(contact.id, { platform: "x" });
    seedCachedAvatar(contact.id);
    setContactOrdering(contact.id, 10, 1000 + index);
  }
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url.startsWith("/api/workflows/templates?")) {
      return Response.json({ data: [{ id: templateId, name: "Contact profile pipeline" }] });
    }
    if (url.startsWith(`/api/workflows/templates/${templateId}/backlog?`)) return getBacklog(request(url), context());
    if (url === `/api/workflows/templates/${templateId}/run`) return runTemplate(request(url, init), context());
    throw new Error(`unexpected request: ${url}`);
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
});

it("takes the 20 contacts on the button when the template says 50 by then, and queues no job", async () => {
  const onError = vi.fn();
  await act(async () => root.render(createElement(ArchivePipelineFollowUp, { importCount: 1, onError })));
  await vi.waitFor(() => expect(button("Only the first 20")).toBeDefined());

  const patched = await patchTemplate(
    request(`/api/workflows/templates/${templateId}`, { method: "PATCH", body: JSON.stringify({ config: config(50) }) }),
    context(),
  );
  expect(patched.status).toBe(200);
  await act(async () => button("Only the first 20")!.click());

  const runs = () => db.select().from(workflowRuns).where(eq(workflowRuns.templateId, templateId)).all();
  await vi.waitFor(() => expect(runs().map((run) => run.status)).toEqual(["completed"]));
  expect(runs()[0]).toMatchObject({ totalItems: 20, processedItems: 20 });
  expect(db.select().from(scheduledJobs).all()).toEqual([]);
  expect(onError).not.toHaveBeenCalled();
});
