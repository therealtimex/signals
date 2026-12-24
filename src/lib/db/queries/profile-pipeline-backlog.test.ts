import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { createContact, updateContact } from "@/lib/db/queries/contacts";
import { upsertPersona } from "@/lib/db/queries/personas";
import {
  AVATAR_ENRICH_RETRY_SECONDS,
  AVATAR_THROTTLE_COOLDOWN_SECONDS,
  countProfilePipelineBacklog,
  PIPELINE_PLANNERS,
  planProfilePipelineRun,
  ProfilePipelineValidationError,
  PROFILE_PIPELINE_MAX_BATCH,
} from "@/lib/db/queries/profile-pipeline-backlog";
import { db } from "@/lib/db/client";
import { contactIdentities } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";
import {
  type FixtureContact,
  seedActiveIdentity,
  seedEvidence,
  seedCachedAvatar,
  seedSharedPersona,
  setContactOrdering,
  useSharedProfilePipelineFixture,
} from "@/test/profile-pipeline-fixture";

function expectedBacklogOrder(backlog: FixtureContact[]): string[] {
  return [...backlog]
    .sort((left, right) => {
      if (left.enrichmentScore !== right.enrichmentScore) {
        return left.enrichmentScore - right.enrichmentScore;
      }
      if (left.updatedAt !== right.updatedAt) {
        return left.updatedAt - right.updatedAt;
      }
      return left.id.localeCompare(right.id);
    })
    .map((row) => row.id);
}

describe("profile pipeline backlog", () => {
  // Built once for the file; each test starts from it and is rolled back afterwards (#684).
  const shared = useSharedProfilePipelineFixture();

  it("exports constants and planner registry", () => {
    expect(AVATAR_ENRICH_RETRY_SECONDS).toBe(30 * 24 * 60 * 60);
    expect(PROFILE_PIPELINE_MAX_BATCH).toBe(50);
    expect(PIPELINE_PLANNERS.contact_profile.countBacklog).toBe(countProfilePipelineBacklog);
    expect(PIPELINE_PLANNERS.contact_profile.planRun).toBe(planProfilePipelineRun);
  });

  it("counts 300 backlog contacts and plans batch 20 in enrichment order", () => {
    const fixture = shared.fixture();
    expect(countProfilePipelineBacklog()).toBe(300);

    const plan = planProfilePipelineRun({ batchSize: 20 });
    expect(plan.backlogTotal).toBe(300);
    expect(plan.batchSize).toBe(20);
    expect(plan.explicit).toBe(false);
    expect(plan.selectedContactIds).toHaveLength(20);
    expect(plan.selectedContactIds).toEqual(expectedBacklogOrder(fixture.backlog).slice(0, 20));
    expect(plan.orderBy).toBe("enrichmentScore ASC, updatedAt ASC, id ASC");
    expect(plan.filters).toEqual({
      needsAvatar: true,
      needsPersona: true,
      personaStale: false,
    });
  });

  it("narrows backlog with platform, maxEnrichmentScore, and flag toggles", () => {
    const fixture = shared.fixture();

    const maxScore = fixture.backlog[fixture.backlog.length - 1]!.enrichmentScore;
    expect(countProfilePipelineBacklog({ maxEnrichmentScore: maxScore - 1 })).toBe(
      fixture.backlog.filter((row) => row.enrichmentScore <= maxScore - 1).length,
    );

    expect(countProfilePipelineBacklog({ needsAvatar: true, needsPersona: false })).toBe(200);
    expect(countProfilePipelineBacklog({ needsAvatar: false, needsPersona: true })).toBe(200);
    expect(
      countProfilePipelineBacklog({
        needsAvatar: false,
        needsPersona: false,
        personaStale: true,
      }),
    ).toBe(50);

    const linkedinOnly = createContact({
      name: "LinkedIn Backlog",
      platform: "linkedin",
      platformUserId: nanoid(),
    });
    seedActiveIdentity(linkedinOnly.id, { avatarUrl: null, platform: "linkedin" });
    seedEvidence(linkedinOnly.id);
    setContactOrdering(linkedinOnly.id, maxScore + 1, 1);

    expect(countProfilePipelineBacklog({ platform: "linkedin" })).toBe(1);
  });

  it("never selects archived, self, or platformActor contacts", () => {
    const fixture = shared.fixture();
    const plan = planProfilePipelineRun({ batchSize: PROFILE_PIPELINE_MAX_BATCH });
    const excluded = new Set([
      fixture.edges.archivedBacklogLike,
      fixture.edges.selfContact,
      fixture.edges.platformActor,
    ]);
    for (const contactId of plan.selectedContactIds) {
      expect(excluded.has(contactId)).toBe(false);
    }
    expect(countProfilePipelineBacklog()).toBe(300);
  });

  it("excludes cleared contacts on the second plan", () => {
    shared.fixture();
    const firstPlan = planProfilePipelineRun({ batchSize: 20 });
    const clearedCount = 5;

    for (const contactId of firstPlan.selectedContactIds.slice(0, clearedCount)) {
      // Clearing avatar work means the bytes are local, not that a remote URL was written (#431).
      seedCachedAvatar(contactId);
      seedSharedPersona(contactId);
    }

    expect(countProfilePipelineBacklog()).toBe(300 - clearedCount);
    const secondPlan = planProfilePipelineRun({ batchSize: 20 });
    for (const contactId of firstPlan.selectedContactIds.slice(0, clearedCount)) {
      expect(secondPlan.selectedContactIds).not.toContain(contactId);
    }
  });

  it("supports explicit mode and rejects unknown or archived ids", () => {
    const fixture = shared.fixture();
    const targetId = fixture.backlog[0]!.id;

    const plan = planProfilePipelineRun({ contactIds: [targetId] });
    expect(plan.explicit).toBe(true);
    expect(plan.backlogTotal).toBe(1);
    expect(plan.batchSize).toBe(1);
    expect(plan.selectedContactIds).toEqual([targetId]);

    expect(() =>
      planProfilePipelineRun({ contactIds: [fixture.edges.archivedBacklogLike] }),
    ).toThrow(ProfilePipelineValidationError);
    expect(() => planProfilePipelineRun({ contactIds: ["missing-id"] })).toThrow(
      ProfilePipelineValidationError,
    );
  });

  it("stands a throttled contact down so the queue advances past it", () => {
    resetCoreTables();
    // Selection order is deterministic: without a cooldown the same failing batch is re-picked
    // every run and every contact behind it starves.
    const now = Math.floor(Date.now() / 1000);
    const throttled = createContact({
      name: "Throttled",
      metadata: JSON.stringify({ avatarEnrich: { throttledAt: now - 60 } }),
    });
    db.insert(contactIdentities)
      .values({
        id: nanoid(),
        contactId: throttled.id,
        platform: "linkedin",
        platformUserId: "throttled-slug",
        isPrimary: 1,
        isActive: 1,
      })
      .run();

    expect(countProfilePipelineBacklog({ needsAvatar: true, needsPersona: false })).toBe(0);

    updateContact(throttled.id, {
      metadata: JSON.stringify({
        avatarEnrich: { throttledAt: now - AVATAR_THROTTLE_COOLDOWN_SECONDS - 60 },
      }),
    });

    expect(countProfilePipelineBacklog({ needsAvatar: true, needsPersona: false })).toBe(1);
  });

  const seedForX = (name: string, score: number, avatarEnrich: Record<string, number>) => {
    const contact = createContact({ name, metadata: JSON.stringify({ avatarEnrich }) });
    seedActiveIdentity(contact.id);
    setContactOrdering(contact.id, score, 1);
    return contact.id;
  };

  it("puts contacts that only wait for X behind the others of a batch, once their wait is over (#183)", () => {
    resetCoreTables();
    const now = Math.floor(Date.now() / 1000);
    const seed = seedForX;
    const refused = { exhaustedAt: now - 60, xProfileDueAt: now - 1 };
    const waiting = seed("Waiting", 1, refused);
    const withoutPersona = seed("Without persona", 2, refused);
    const ordinary = seed("Ordinary", 3, {});
    const notDue = seed("Not due", 1, { exhaustedAt: now - 60, xProfileDueAt: now + 60 });
    for (const id of [waiting, ordinary, notDue]) seedSharedPersona(id);

    expect(planProfilePipelineRun().selectedContactIds).toEqual([withoutPersona, ordinary, waiting]);
    expect(planProfilePipelineRun({ batchSize: 2 })).toMatchObject({
      backlogTotal: 3, selectedContactIds: [withoutPersona, waiting],
    });
    expect(countProfilePipelineBacklog({ needsAvatar: false })).toBe(1);
    expect(planProfilePipelineRun({ filters: { needsAvatar: false } }).selectedContactIds).toEqual([withoutPersona]);
  });

  it.each([
    // batch, others, waiting → others and waiting that are taken
    [20, 25, 25, 15, 5],
    [50, 60, 60, 38, 12],
    [3, 5, 5, 2, 1],
    [1, 5, 5, 1, 0],
    [1, 0, 5, 0, 1],
    [20, 25, 2, 18, 2],
    [20, 3, 25, 3, 17],
    [20, 25, 0, 20, 0],
  ])("a batch of %i with %i others and %i that only wait for X takes %i and %i (#183)", (
    batchSize, otherCount, waitingCount, takenOthers, takenWaiting,
  ) => {
    resetCoreTables();
    const now = Math.floor(Date.now() / 1000);
    const waiting = Array.from({ length: waitingCount }, (_, index) =>
      seedForX(`Waiting ${index}`, index, { exhaustedAt: now - 60, xProfileDueAt: now - 1 }));
    const others = Array.from({ length: otherCount }, (_, index) => seedForX(`Other ${index}`, 100 + index, {}));
    for (const id of [...waiting, ...others]) seedSharedPersona(id);

    expect(planProfilePipelineRun({ batchSize }).selectedContactIds)
      .toEqual([...others.slice(0, takenOthers), ...waiting.slice(0, takenWaiting)]);
  });

  it("keeps a contact with only a remote avatar in the backlog until it is cached", () => {
    resetCoreTables();
    // A URL on the identity is not completion — it breaks as soon as the host throttles (#431).
    const contact = createContact({ name: "Remote Only" });
    db.insert(contactIdentities)
      .values({
        id: nanoid(),
        contactId: contact.id,
        platform: "linkedin",
        platformUserId: "remote-only",
        avatarUrl: "https://unavatar.io/linkedin/user:remote-only",
        isPrimary: 1,
        isActive: 1,
      })
      .run();

    expect(countProfilePipelineBacklog({ needsAvatar: true, needsPersona: false })).toBe(1);

    seedCachedAvatar(contact.id);

    expect(countProfilePipelineBacklog({ needsAvatar: true, needsPersona: false })).toBe(0);
  });

  it("keeps loop-unsafe contacts out of the backlog predicates", () => {
    // The fixture's 50 stale personas and the exhausted avatar were built with this `now`.
    const now = shared.now();
    const fixture = shared.fixture();

    expect(countProfilePipelineBacklog()).toBe(300);
    expect(
      countProfilePipelineBacklog({
        needsAvatar: false,
        needsPersona: true,
      }),
    ).toBe(200);
    expect(
      countProfilePipelineBacklog({
        needsAvatar: true,
        needsPersona: false,
      }),
    ).toBe(200);

    expect(
      countProfilePipelineBacklog({
        needsAvatar: false,
        needsPersona: true,
      }),
    ).toBe(200);
    updateContact(fixture.edges.insufficientEvidence, {
      metadata: JSON.stringify({}),
    });
    expect(
      countProfilePipelineBacklog({
        needsAvatar: false,
        needsPersona: true,
      }),
    ).toBe(200);

    expect(
      countProfilePipelineBacklog({
        needsAvatar: true,
        needsPersona: false,
      }),
    ).toBe(200);
    const avatarOnlyPlan = planProfilePipelineRun({
      batchSize: 200,
      filters: { needsAvatar: true, needsPersona: false },
    });
    expect(avatarOnlyPlan.selectedContactIds).not.toContain(fixture.edges.exhaustedAvatar);

    const staleExhausted = createContact({
      name: "Stale Exhausted",
      platform: "x",
      platformUserId: nanoid(),
      metadata: JSON.stringify({
        avatarEnrich: { exhaustedAt: now - AVATAR_ENRICH_RETRY_SECONDS - 10 },
      }),
    });
    seedActiveIdentity(staleExhausted.id, { avatarUrl: null });
    seedSharedPersona(staleExhausted.id);
    expect(countProfilePipelineBacklog({ needsAvatar: true, needsPersona: false })).toBe(201);

    expect(
      countProfilePipelineBacklog({
        needsAvatar: false,
        needsPersona: true,
      }),
    ).toBe(200);
    upsertPersona({
      contactId: fixture.edges.localOnlyPersona,
      archetype: "Local",
      scope: "local_only",
    });
    expect(
      countProfilePipelineBacklog({
        needsAvatar: false,
        needsPersona: true,
      }),
    ).toBe(200);
  });

  it("clamps batch size to PROFILE_PIPELINE_MAX_BATCH", () => {
    shared.fixture();
    const plan = planProfilePipelineRun({ batchSize: 999 });
    expect(plan.batchSize).toBe(PROFILE_PIPELINE_MAX_BATCH);
    expect(plan.selectedContactIds).toHaveLength(PROFILE_PIPELINE_MAX_BATCH);
  });
});
