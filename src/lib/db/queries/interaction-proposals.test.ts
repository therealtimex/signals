/** Every place that counts contact with a person leaves out what was only proposed (#553). */
import { nanoid } from "nanoid";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/lib/db/client";
import { backfillEngagedWithEdges, backfillEngagedWithEdgesAtBoot } from "@/lib/db/backfills/engaged-with";
import {
  getEngagementDirectionSummary,
  getEngagementTypeBreakdown,
  getEngagementVolume,
  getTopEngagedContacts,
} from "@/lib/db/queries/analytics";
import { createContactEmployment } from "@/lib/db/queries/contact-employments";
import { recomputeContactLastInteraction } from "@/lib/db/queries/contact-interaction-projection";
import { getContactRunbookState } from "@/lib/db/queries/contact-runbooks";
import { createContact, getContactById } from "@/lib/db/queries/contacts";
import { getGoalTacticEvidence } from "@/lib/db/queries/goal-tactic-evidence";
import { createIdentity } from "@/lib/db/queries/identities";
import { logInteraction } from "@/lib/db/queries/interactions";
import { listOrgTimeline } from "@/lib/db/queries/org-activities";
import { listOrgPeople } from "@/lib/db/queries/org-people";
import { getContactRelationshipStrength, getOrgRelationshipSummary } from "@/lib/db/queries/org-relationships";
import { createOrg } from "@/lib/db/queries/orgs";
import { assemblePersonaEvidence } from "@/lib/db/queries/persona-evidence";
import { countProfilePipelineBacklog } from "@/lib/db/queries/profile-pipeline-backlog";
import { completeRunbookJob, startRunbookJob } from "@/lib/db/queries/runbook-jobs";
import { assembleAgentGrounding } from "@/lib/db/queries/simulations";
import { contentItems } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";
import { runbookSynthesis } from "@/test/runbook-fixture";

const now = () => Math.floor(Date.now() / 1000);

function person() {
  resetCoreTables();
  const orgId = createOrg({ name: "Globex", source: "test" }).id;
  const contactId = createContact({ name: "Lee Probe", relationshipGoal: "connect", relationshipGoalStatus: "in_progress" }).id;
  createIdentity({ contactId, platform: "x", platformUserId: nanoid(), platformHandle: "lee", isActive: 1 });
  createContactEmployment({ contactId, orgId, title: "Engineer", isCurrent: true, scope: "shared", source: "test" });
  const contentItemId = nanoid();
  db.insert(contentItems).values({ id: contentItemId, contentType: "post", status: "published" }).run();
  const job = startRunbookJob({ contactId, goal: "connect", trigger: "user", promptVersion: 1, now: now() - 60 });
  if (job.outcome !== "started") throw new Error(job.outcome);
  const done = completeRunbookJob({ jobId: job.job.id, synthesis: runbookSynthesis(), now: now() - 30 });
  if (done.outcome !== "completed") throw new Error(done.outcome);
  return { orgId, contactId, contentItemId };
}
type Person = ReturnType<typeof person>;

const readers: Record<string, (ids: Person) => unknown> = {
  "the contact's last interaction": ({ contactId }) => getContactById(contactId)!.lastInteractionAt,
  "the same, counted again": ({ contactId }) => recomputeContactLastInteraction(contactId),
  "the relationship strength": ({ contactId }) => getContactRelationshipStrength(contactId).score,
  "the last activity of a person in an organization": ({ orgId }) => listOrgPeople(orgId).data[0]!.lastInteractionAt,
  "the timeline of an organization": ({ orgId }) =>
    listOrgTimeline(orgId, { pageSize: 50 }).data.filter(({ kind }) => kind === "interaction").length,
  "the last interaction with an organization": ({ orgId }) => getOrgRelationshipSummary(orgId).lastInteractionAt,
  "whether a runbook is out of date": ({ contactId }) => getContactRunbookState(contactId, "connect").reasons.includes("new_interaction"),
  "the evidence of a goal": ({ contactId }) => getGoalTacticEvidence(contactId).interactions.length,
  "the evidence of a persona": ({ contactId }) => JSON.stringify(assemblePersonaEvidence(contactId).evidence).includes("Kickoff"),
  "the grounding of a simulation": ({ contactId }) => JSON.stringify(assembleAgentGrounding(contactId)),
  "activity by day": () => getEngagementVolume(0).length,
  "activity by direction": () => getEngagementDirectionSummary(0).length,
  "activity by type": () => getEngagementTypeBreakdown(0).length,
  "the most active contacts": () => getTopEngagedContacts(0).length,
  "the content that a contact engaged with": () => backfillEngagedWithEdges().upserted,
};
const log = ({ contactId, contentItemId }: Person, proposal: boolean) => logInteraction({
  contactId, contentItemId, interactionType: "meeting", direction: "inbound", scope: "shared", summary: "Kickoff", proposal,
});

describe("a logged proposal", () => {
  beforeEach(() => resetCoreTables());

  it.each(Object.entries(readers))("changes nothing in %s, and a real entry does", (_name, read) => {
    const ids = person();
    const before = read(ids);
    log(ids, true);
    expect(read(ids)).toEqual(before);
    log(ids, false);
    expect(read(ids)).not.toEqual(before);
  });

  it("puts nobody on the list of contacts with enough evidence for a persona", () => {
    resetCoreTables();
    const contactId = createContact({ name: "Lee Probe" }).id;
    const logThree = (proposal: boolean) => {
      for (let count = 0; count < 3; count += 1) {
        logInteraction({ contactId, interactionType: "dm", direction: "outbound", scope: "shared", proposal });
      }
      return countProfilePipelineBacklog({ needsAvatar: false, needsPersona: true, personaStale: false });
    };
    expect(logThree(true)).toBe(0);
    expect(logThree(false)).toBe(1);
  });

  it("adds no engagement at startup", async () => {
    const ids = person();
    log(ids, true);
    expect(await backfillEngagedWithEdgesAtBoot()).toEqual({ upserted: 0 });
    log(ids, false);
    expect(await backfillEngagedWithEdgesAtBoot()).toEqual({ upserted: 1 });
  });

  it("achieves no connect goal", () => {
    const { contactId } = person();
    const accepted = (proposal: boolean) => {
      logInteraction({ contactId, interactionType: "connection_accepted", scope: "shared", proposal });
      return getContactById(contactId)!.relationshipGoalStatus;
    };
    expect(accepted(true)).toBe("in_progress");
    expect(accepted(false)).toBe("achieved");
  });
});
