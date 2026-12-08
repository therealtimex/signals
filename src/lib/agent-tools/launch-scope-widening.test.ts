// Characterising tests for #554: what happens today when a `local_only` writing launch is sent a
// content write that also carries `scope: "shared"`. These pin current (base) behaviour so the
// design note's claims are executable; they are not the fix.
import { beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { PUT as updateLaunchRoute } from "@/app/api/launches/[id]/route";
import { db } from "@/lib/db/client";
import { browserConnections, graphEdges, launches, platformTargets, variants } from "@/lib/db/schema";
import { getLaunchById } from "@/lib/db/queries/launches";
import { createContentItem } from "@/lib/db/queries/content";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { buildWritingUnits } from "@/lib/writing/content-writing";
import { resetCoreTables } from "@/test/db";

const BRIEF = "Private nurture brief for a single contact.";

function target() {
  db.insert(browserConnections).values({ id: "connection-1", sessionName: "scope-test", kind: "dedicated", status: "active" }).run();
  db.insert(platformTargets).values({ id: "target-1", connectionId: "connection-1", platform: "x", kind: "profile", name: "Writer", capabilities: "[]", status: "active" }).run();
}

function sourceItem() {
  return createContentItem({ body: "Synthetic source evidence", contentType: "post", status: "draft", origin: "authored", direction: "outbound" });
}

function contentSource(contentItemId: string, level: "public" | "private" = "public") {
  return {
    id: "src_source1",
    kind: "content_item",
    contentItemId,
    sensitivity: { level, reason: level === "public" ? "public_default" : "user_marked" },
  };
}

function writingDoc(contentItemId: string) {
  return {
    schemaVersion: 1,
    goal: "likes",
    surfaces: [{ platform: "x", surface: "x/post", targetId: "target-1" }],
    sources: [contentSource(contentItemId)],
    spine: {
      schemaVersion: 1, id: "spn_spine01", launchId: "placeholder", goal: "likes",
      audience: { nicheIds: [] },
      sources: [contentSource(contentItemId)],
      claims: [{ id: "clm_claim01", kind: "fact", text: "Signals keeps claims grounded.", sourceId: "src_source1", verbatimRequired: false, sensitivity: "public", includeInOutput: true }],
      message: { core: "Signals keeps claims grounded.", supporting: [], proofClaimIds: ["clm_claim01"] },
      extractedBy: { at: 10 }, hash: "incoming-is-replaced",
    },
    voiceProfile: null,
    voicePrecedence: "voice_first",
    approvalPolicy: "auto_low_risk",
    runs: [{ workflowRunId: "run-1", mode: "draft", startedAt: 10 }],
  };
}

async function localOnlyLaunch(contentItemId: string) {
  const result = await invokeAgentTool("upsert_launch", {
    name: "Nurture launch",
    brief: BRIEF,
    scope: "local_only",
    metadata: { writing: writingDoc(contentItemId) },
  }) as { id: string; scope: string };
  return result;
}

function audit(body: string) {
  return {
    schemaVersion: 1,
    auditedAt: 20,
    auditor: { kind: "agent", skillVersion: "1" },
    overlay: { id: "overlay:x", version: 1 },
    core: { version: 1 },
    verdict: "pass",
    findings: [],
    claims: { total: 1, preserved: 1, altered: [], missing: [], invented: [], privateIncluded: [] },
    hard: { units: 1, chars: [body.length], limit: 280, hashtags: 0, links: 0, mediaCount: 0 },
    voice: { status: "none", skipped: [] },
    heuristics: { applied: [], conflicts: [], skippedForVoice: [] },
  };
}

function variantPayload(launchId: string, body: string, id?: string) {
  const spine = JSON.parse(getLaunchById(launchId)!.metadata ?? "{}").writing.spine;
  return {
    ...(id ? { id } : {}),
    launchId,
    generationMetadata: { schemaVersion: 1, kind: "signals-writing", mode: "draft", model: "test-model", skill: { name: "signals-writing", version: "1" }, agent: { workflowRunId: "run-1" }, requestHash: `request-${body}`, generatedAt: 20 },
    metadata: { writing: {
      schemaVersion: 1, platform: "x", surface: "x/post", targetId: "target-1", goal: "likes",
      formulaId: "x/post/test@1", overlay: { id: "overlay:x", version: 1 }, core: { version: 1 },
      voiceProfile: null, voicePrecedence: "voice_first", spine: { id: spine.id, hash: spine.hash },
      units: buildWritingUnits([body]), claimMap: [{ claimId: "clm_claim01", present: true, unit: 0 }],
      audit: audit(body), lineage: { sourceIds: ["src_source1"] },
    } },
  };
}

function storedSensitivities(launchId: string) {
  const writing = JSON.parse(getLaunchById(launchId)!.metadata ?? "{}").writing;
  return {
    sources: writing.sources.map((s: { sensitivity: unknown }) => s.sensitivity),
    spineSources: writing.spine.sources.map((s: { sensitivity: unknown }) => s.sensitivity),
  };
}

function variantEdges(variantId: string) {
  return db.select({ edgeType: graphEdges.edgeType, scope: graphEdges.scope })
    .from(graphEdges)
    .where(and(eq(graphEdges.srcType, "variant"), eq(graphEdges.srcId, variantId)))
    .all()
    .sort((a, b) => a.edgeType.localeCompare(b.edgeType));
}

describe("#554 characterisation: launch scope on content writes (base behaviour)", () => {
  beforeEach(() => { resetCoreTables(); target(); });

  it("a spine update carrying scope: shared widens a local_only launch, and later projections follow it", async () => {
    const item = sourceItem();
    const created = await localOnlyLaunch(item.id);
    expect(created.scope).toBe("local_only");
    expect(storedSensitivities(created.id)).toEqual({
      sources: [{ level: "private", reason: "launch_local_only" }],
      spineSources: [{ level: "private", reason: "launch_local_only" }],
    });
    const before = await invokeAgentTool("get_writing_context", { launchId: created.id }) as { launch: Record<string, unknown> };
    expect(before.launch).toMatchObject({ scope: "local_only", brief: null, briefRedacted: true });
    expect((await invokeAgentTool("query_launches", {}) as { launches: unknown[] }).launches).toHaveLength(0);

    // A variant written while private gets local_only lineage.
    const early = await invokeAgentTool("upsert_variant", variantPayload(created.id, "Early private draft.")) as { id: string };
    expect(variantEdges(early.id)).toEqual([{ edgeType: "sourced_from", scope: "local_only" }]);

    // The #548 shape: a spine-only content write that also names scope "shared". Accepted.
    const widened = await invokeAgentTool("upsert_launch", {
      id: created.id,
      name: "Nurture launch",
      scope: "shared",
      metadata: { writing: { spine: { message: { core: "A changed supported message." } } } },
    }) as { scope: string; writing?: { revokedVariantIds: string[] } };
    expect(widened.scope).toBe("shared");
    expect(getLaunchById(created.id)!.scope).toBe("shared");
    // The spine change in the same call revokes the variant written while private.
    expect(widened.writing?.revokedVariantIds).toEqual([early.id]);

    // Stored sources keep level private but lose the launch_local_only reason.
    expect(storedSensitivities(created.id)).toEqual({
      sources: [{ level: "private", reason: "user_marked" }],
      spineSources: [{ level: "private", reason: "user_marked" }],
    });
    // The writing context now reports shared and returns the brief in clear.
    const after = await invokeAgentTool("get_writing_context", { launchId: created.id }) as { launch: Record<string, unknown> };
    expect(after.launch).toMatchObject({ scope: "shared", brief: BRIEF });
    expect(after.launch).not.toHaveProperty("briefRedacted");
    // Default (shared-only) readers now list it.
    expect((await invokeAgentTool("query_launches", {}) as { launches: Array<{ id: string }> }).launches.map((l) => l.id)).toEqual([created.id]);

    // Edges written before the widening stay local_only.
    expect(variantEdges(early.id)).toEqual([{ edgeType: "sourced_from", scope: "local_only" }]);

    // New variant, revision and materialisation all take the widened scope.
    const fresh = await invokeAgentTool("upsert_variant", variantPayload(created.id, "Fresh shared draft.")) as { id: string };
    expect(variantEdges(fresh.id)).toEqual([{ edgeType: "sourced_from", scope: "shared" }]);
    await invokeAgentTool("upsert_variant", variantPayload(created.id, "Early draft, revised.", early.id));
    expect(variantEdges(early.id)).toEqual([{ edgeType: "sourced_from", scope: "shared" }]);
    await invokeAgentTool("materialize_variant", { variantId: fresh.id });
    expect(variantEdges(fresh.id)).toEqual([
      { edgeType: "materialized_as", scope: "shared" },
      { edgeType: "sourced_from", scope: "shared" },
    ]);
  });

  it("a complete writing document re-sent after widening can make the sources public", async () => {
    const item = sourceItem();
    const created = await localOnlyLaunch(item.id);
    await invokeAgentTool("upsert_launch", {
      id: created.id,
      name: "Nurture launch",
      scope: "shared",
      metadata: { writing: writingDoc(item.id) },
    });
    expect(storedSensitivities(created.id)).toEqual({
      sources: [{ level: "public", reason: "public_default" }],
      spineSources: [{ level: "public", reason: "public_default" }],
    });
  });

  it("omitting scope on a content write keeps local_only", async () => {
    const item = sourceItem();
    const created = await localOnlyLaunch(item.id);
    const updated = await invokeAgentTool("upsert_launch", {
      id: created.id,
      name: "Nurture launch",
      metadata: { writing: writingDoc(item.id) },
    }) as { scope: string };
    expect(updated.scope).toBe("local_only");
    expect(storedSensitivities(created.id).sources).toEqual([{ level: "private", reason: "launch_local_only" }]);
  });

  it("the dashboard REST update (PUT /api/launches/:id) widens a local_only launch the same way", async () => {
    const item = sourceItem();
    const created = await localOnlyLaunch(item.id);
    const response = await updateLaunchRoute(
      new NextRequest("http://localhost", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Nurture launch", scope: "shared" }),
      }),
      { params: Promise.resolve({ id: created.id }) },
    );
    expect(response.status).toBe(200);
    expect(getLaunchById(created.id)!.scope).toBe("shared");
    // No metadata in the request: stored writing (and its source labels) is left as it was.
    expect(storedSensitivities(created.id).sources).toEqual([{ level: "private", reason: "launch_local_only" }]);
  });

  it("narrowing shared -> local_only forces every source private", async () => {
    const item = sourceItem();
    const result = await invokeAgentTool("upsert_launch", { name: "Shared launch", metadata: { writing: writingDoc(item.id) } }) as { id: string; scope: string };
    expect(result.scope).toBe("shared");
    expect(storedSensitivities(result.id).sources).toEqual([{ level: "public", reason: "public_default" }]);
    await invokeAgentTool("upsert_launch", { id: result.id, name: "Shared launch", scope: "local_only", metadata: { writing: { spine: { message: { core: "Narrowed." } } } } });
    expect(getLaunchById(result.id)!.scope).toBe("local_only");
    expect(storedSensitivities(result.id)).toEqual({
      sources: [{ level: "private", reason: "launch_local_only" }],
      spineSources: [{ level: "private", reason: "launch_local_only" }],
    });
  });

  it("remediation query (read-only): finds shared launches that still carry local_only writing lineage", async () => {
    const item = sourceItem();
    const created = await localOnlyLaunch(item.id);
    await invokeAgentTool("upsert_variant", variantPayload(created.id, "Early private draft."));
    await invokeAgentTool("upsert_launch", { id: created.id, name: "Nurture launch", scope: "shared", metadata: { writing: { spine: { message: { core: "Changed." } } } } });
    // A control launch that was always shared.
    const control = await invokeAgentTool("upsert_launch", { name: "Always shared", metadata: { writing: writingDoc(item.id) } }) as { id: string };
    await invokeAgentTool("upsert_variant", variantPayload(control.id, "Shared draft."));

    const rows = db.all<{ launch_id: string; local_only_edges: number }>(`
      SELECT l.id AS launch_id, COUNT(e.id) AS local_only_edges
      FROM launches l
      JOIN variants v ON v.launch_id = l.id
      JOIN graph_edges e ON e.src_type = 'variant' AND e.src_id = v.id
        AND e.source = 'signals-writing' AND e.scope = 'local_only'
      WHERE l.scope = 'shared'
      GROUP BY l.id
    `);
    expect(rows).toEqual([{ launch_id: created.id, local_only_edges: 1 }]);
    // Read-only: nothing changed.
    expect(getLaunchById(created.id)!.scope).toBe("shared");
    expect(db.select().from(variants).where(eq(variants.launchId, created.id)).all()).toHaveLength(1);
    expect(db.select().from(launches).all()).toHaveLength(2);
  });
});
