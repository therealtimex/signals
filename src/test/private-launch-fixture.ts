import { eq } from "drizzle-orm";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { db } from "@/lib/db/client";
import { getLaunchById } from "@/lib/db/queries/launches";
import { browserConnections, contentItems, launches, platformTargets, variants } from "@/lib/db/schema";
import { normalizeAccountObjective } from "@/lib/writing/account-objective";
import { buildWritingUnits } from "@/lib/writing/content-writing";

const TARGET = "private-launch-target";

/**
 * A private launch as a workflow leaves it: a stamped objective, and variants with an intent and a
 * revision request, each made into a content item by `materialize_variant`. `text(field)` gives the
 * word of each private field.
 */
export async function createPrivateWritingLaunch(text: (field: string) => string) {
  db.insert(browserConnections).values({ id: TARGET, sessionName: TARGET, kind: "dedicated", status: "active" }).run();
  db.insert(platformTargets).values({
    id: TARGET, connectionId: TARGET, platform: "x", kind: "profile", name: "Writer", capabilities: "[]", status: "active",
  }).run();
  const source = {
    id: "src_private1", kind: "note", text: text("launch-source"), enteredAt: 10, sensitivity: { level: "public", reason: "public_default" },
  };
  const { id: launchId } = await invokeAgentTool("upsert_launch", {
    name: text("launch-name"), brief: text("launch-brief"), audienceSpec: { text: text("launch-audience") }, scope: "local_only",
    metadata: { writing: {
      schemaVersion: 1, goal: "likes", surfaces: [{ platform: "x", surface: "x/post", targetId: TARGET }], sources: [source],
      spine: {
        schemaVersion: 1, id: "spn_private1", launchId: "placeholder", goal: "likes", audience: { nicheIds: [] }, sources: [source],
        claims: [{
          id: "clm_private1", kind: "fact", text: text("launch-claim"), sourceId: source.id, verbatimRequired: false,
          sensitivity: "public", includeInOutput: false,
        }],
        message: { core: "Tea is good.", supporting: [], proofClaimIds: [] }, extractedBy: { at: 10 }, hash: "replaced",
      },
      voiceProfile: null, voicePrecedence: "voice_first", approvalPolicy: "explicit",
      runs: [{ workflowRunId: "run-1", mode: "draft", startedAt: 10 }],
    } },
  }) as { id: string };

  const spineHash = JSON.parse(getLaunchById(launchId)!.metadata ?? "{}").writing.spine.hash;
  const makeItem = async (isPublished: boolean) => {
    const body = text(isPublished ? "published-text" : "unpublished-text");
    const { id: variantId } = await invokeAgentTool("upsert_variant", {
      launchId,
      label: text("variant-label"),
      generationMetadata: {
        schemaVersion: 1, kind: "signals-writing", mode: "draft", model: "test", skill: { name: "signals-writing", version: "1" },
        agent: { workflowRunId: "run-1" }, requestHash: body, generatedAt: 20,
      },
      metadata: { writing: {
        schemaVersion: 1, platform: "x", surface: "x/post", targetId: TARGET, goal: "likes", formulaId: "x/post/test@1",
        overlay: { id: "overlay:x", version: 1 }, core: { version: 1 }, voiceProfile: null, voicePrecedence: "voice_first",
        spine: { id: "spn_private1", hash: spineHash }, units: buildWritingUnits([body]),
        claimMap: [{ claimId: "clm_private1", present: false }],
        audit: {
          schemaVersion: 1, auditedAt: 20, auditor: { kind: "agent", skillVersion: "1" }, overlay: { id: "overlay:x", version: 1 },
          core: { version: 1 }, verdict: "pass", findings: [],
          claims: { total: 0, preserved: 0, altered: [], missing: [], invented: [], privateIncluded: [] },
          hard: { units: 1, chars: [body.length], limit: 280, hashtags: 0, links: 0, mediaCount: 0 },
          voice: { status: "none", skipped: [] }, heuristics: { applied: [], conflicts: [], skippedForVoice: [] },
        },
        lineage: { sourceIds: [source.id] },
      } },
    }) as { id: string };

    const { contentItemId } = await invokeAgentTool("materialize_variant", {
      variantId,
      approval: { by: "user", evidence: { kind: "thread_message", workspaceSlug: "w", threadSlug: "t", note: "approve" } },
    }) as { contentItemId: string };

    const row = db.select().from(variants).where(eq(variants.id, variantId)).get()!;
    const stored = JSON.parse(row.metadata ?? "{}");
    stored.writing.intent = {
      schemaVersion: 1, intentId: "wint_private1", mandate: "assist_only", actions: ["draft"], consumer: "contact_relationship_nurture",
      lineage: { workflowRunId: "run-1", templateId: "template" }, recipient: null,
      goal: { kind: "relationship_goal", id: "connect", writingGoal: "replies" }, target: { platform: "x", targetId: TARGET },
      surface: "x/reply", replyContext: null, sourceRefs: [], approvalPolicy: "explicit",
      ask: { statement: text("variant-intent"), relation: "advances", customerPain: { status: "none_assumed" } },
    };
    stored.writing.revisionRequest = {
      schemaVersion: 1, requestedAt: 30, note: text("variant-revision"), evidence: { kind: "ui", route: "/dashboard" },
    };
    db.update(variants).set({ metadata: JSON.stringify(stored) }).where(eq(variants.id, variantId)).run();
    if (isPublished) db.update(contentItems).set({ status: "published" }).where(eq(contentItems.id, contentItemId)).run();
    return { variantId, contentItemId };
  };
  const items = { unpublished: await makeItem(false), published: await makeItem(true) };

  const objective = await normalizeAccountObjective({
    raw: { kind: "commercial", brief: { kind: "inline", text: `## Outcome\n${text("launch-objective")}` } },
    source: "run_config",
    resolveWorkspace: async () => { throw new Error("an inline brief needs no workspace"); },
  });
  if (!objective.ok) throw new Error("the objective was refused");
  const metadata = JSON.parse(getLaunchById(launchId)!.metadata ?? "{}");
  metadata.writing.composition = {
    schemaVersion: 1, workflowRunId: "run-1", templateId: null, consumer: "contact_relationship_nurture",
    mandate: "assist_only", surfaces: ["x/reply"], stampedAt: 10, objective: objective.objective,
  };
  db.update(launches).set({ metadata: JSON.stringify(metadata) }).where(eq(launches.id, launchId)).run();
  return { launchId, ...items };
}
