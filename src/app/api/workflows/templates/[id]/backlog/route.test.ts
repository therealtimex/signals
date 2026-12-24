/** The number a person sees before the press is the number the run then takes (#183). */
import { beforeEach, describe, expect, it } from "vitest";
import { GET } from "@/app/api/workflows/templates/[id]/backlog/route";
import { db } from "@/lib/db/client";
import { createContact } from "@/lib/db/queries/contacts";
import { createPlatformAccount } from "@/lib/db/queries/platform-accounts";
import { planProfilePipelineRun } from "@/lib/db/queries/profile-pipeline-backlog";
import { createTemplate } from "@/lib/db/queries/workflow-templates";
import { platformAccounts } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";
import { seedActiveIdentity, setContactOrdering } from "@/test/profile-pipeline-fixture";

let templateId = "";

async function backlog(query = "") {
  const response = await GET(new Request(`http://localhost/backlog${query}`), {
    params: Promise.resolve({ id: templateId }),
  });
  expect(response.status).toBe(200);
  return response.json() as Promise<{ backlogTotal: number; batchSize: number; filters: object; hasXAccount: boolean }>;
}

beforeEach(() => {
  resetCoreTables();
  db.delete(platformAccounts).run();
  templateId = createTemplate({
    name: "Contact profile pipeline", description: "", templateType: "enrichment", status: "active", systemPrompt: "",
    config: JSON.stringify({ pipeline: {
      version: 2, planner: "contact_profile", batchSize: 20,
      steps: [{ id: "persona", executor: "llm", handler: "generate_persona" }],
    } }),
  }).id;
  for (const [platform, score] of [["x", 10], ["x", 40], ["x", 41], ["linkedin", 10]] as const) {
    const contact = createContact({ name: "Contact" });
    seedActiveIdentity(contact.id, { platform });
    setContactOrdering(contact.id, score, 1000);
  }
});

describe("backlog preview", () => {
  it("counts everything without a query, as before", async () => {
    expect(await backlog()).toMatchObject({ backlogTotal: 4, batchSize: 20 });
    expect((await backlog("?maxEnrichmentScore=&platform=")).backlogTotal).toBe(4);
    expect((await backlog("?maxEnrichmentScore=high")).backlogTotal).toBe(4);
  });

  it("counts what a run with the same filters takes", async () => {
    const answer = await backlog("?platform=x&maxEnrichmentScore=40");
    expect(answer.backlogTotal).toBe(2);
    expect(answer.backlogTotal).toBe(
      planProfilePipelineRun({ filters: { platform: "x", maxEnrichmentScore: 40 } }).backlogTotal,
    );
  });

  it("says whether an X account is connected", async () => {
    expect((await backlog()).hasXAccount).toBe(false);
    // An archive import makes a row without a login.
    createPlatformAccount({ platform: "x", displayName: "@owner", authType: "oauth", status: "active" });
    expect((await backlog()).hasXAccount).toBe(false);
    db.update(platformAccounts).set({ credentialsEncrypted: "secret" }).run();
    expect((await backlog()).hasXAccount).toBe(true);
  });
});
