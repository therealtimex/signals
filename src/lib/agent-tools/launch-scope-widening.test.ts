// #554: a content write must not widen a local_only launch to shared as a side effect, and a
// source that was private because its launch was local_only keeps that label after a widening.
import { beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { PUT as updateLaunchRoute } from "@/app/api/launches/[id]/route";
import { db } from "@/lib/db/client";
import { browserConnections, embeddings, graphEdges, launches, platformTargets, variants } from "@/lib/db/schema";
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
    sensitivity: { level, reason: (level === "public" ? "public_default" : "user_marked") as string },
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

function putLaunch(id: string, body: Record<string, unknown>) {
  return updateLaunchRoute(
    new NextRequest("http://localhost", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    { params: Promise.resolve({ id }) },
  );
}

/** The body the dashboard's launch Edit dialog sends (launch-dialog.tsx handleSubmit): no metadata. */
function dialogBody(scope: "shared" | "local_only") {
  return { name: "Nurture launch", brief: BRIEF, status: "draft", primaryPlatform: null, scope };
}

function snapshot(launchId: string) {
  const variantRows = db.select().from(variants).where(eq(variants.launchId, launchId)).all();
  return {
    launch: getLaunchById(launchId),
    variants: variantRows,
    edges: db.select().from(graphEdges).all(),
    embeddings: db.select().from(embeddings).all(),
  };
}

function seedLaunchEmbedding(launchId: string) {
  db.insert(embeddings).values({ id: `emb-${launchId}`, nodeType: "launch", nodeId: launchId, kind: "description", model: "test-model", dims: 2, vector: Buffer.from(new Float32Array([0.1, 0.2]).buffer), contentHash: "h", scope: "local_only" }).run();
}

async function writingContextSources(launchId: string) {
  return (await invokeAgentTool("get_writing_context", { launchId, includeSources: true }) as { sources: Array<{ sensitivity: unknown }> }).sources.map((s) => s.sensitivity);
}

const PRIVATE_FROM_LAUNCH = { level: "private", reason: "launch_local_only" };

describe("#554 launch scope on content writes", () => {
  beforeEach(() => { resetCoreTables(); db.delete(embeddings).run(); target(); });

  it("refuses an upsert_launch that carries metadata.writing and widens a local_only launch, writing nothing", async () => {
    const item = sourceItem();
    const created = await localOnlyLaunch(item.id);
    await invokeAgentTool("upsert_variant", variantPayload(created.id, "Early private draft."));
    seedLaunchEmbedding(created.id);
    const before = snapshot(created.id);

    const refusal = invokeAgentTool("upsert_launch", {
      id: created.id,
      name: "Nurture launch",
      scope: "shared",
      metadata: { writing: { spine: { message: { core: "A changed supported message." } } } },
    });
    await expect(refusal).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      details: { reason: "launch_scope_widening", launchId: created.id },
    });
    await expect(refusal).rejects.toThrow(/scope-only update/);
    expect(snapshot(created.id)).toEqual(before);
    expect(getLaunchById(created.id)!.scope).toBe("local_only");
  });

  it("refuses the same widening through PUT /api/launches/:id with metadata.writing, writing nothing", async () => {
    const item = sourceItem();
    const created = await localOnlyLaunch(item.id);
    await invokeAgentTool("upsert_variant", variantPayload(created.id, "Early private draft."));
    seedLaunchEmbedding(created.id);
    const before = snapshot(created.id);

    const response = await putLaunch(created.id, { name: "Nurture launch", scope: "shared", metadata: { writing: writingDoc(item.id) } });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "VALIDATION_ERROR", details: { reason: "launch_scope_widening" } });
    expect(snapshot(created.id)).toEqual(before);
  });

  it("a scope-only upsert_launch still widens, and the launch's private sources keep their label through later writes", async () => {
    const item = sourceItem();
    const created = await localOnlyLaunch(item.id);
    const early = await invokeAgentTool("upsert_variant", variantPayload(created.id, "Early private draft.")) as { id: string };

    const widened = await invokeAgentTool("upsert_launch", { id: created.id, name: "Nurture launch", scope: "shared" }) as { scope: string };
    expect(widened.scope).toBe("shared");
    expect(storedSensitivities(created.id)).toEqual({ sources: [PRIVATE_FROM_LAUNCH], spineSources: [PRIVATE_FROM_LAUNCH] });
    expect(await writingContextSources(created.id)).toEqual([PRIVATE_FROM_LAUNCH]);
    // The brief keeps following the live scope (lead decision, no change).
    expect((await invokeAgentTool("get_writing_context", { launchId: created.id }) as { launch: Record<string, unknown> }).launch).toMatchObject({ scope: "shared", brief: BRIEF });

    // A content write echoing the stored label, and a spine-only write, keep it private.
    const echoed = structuredClone(writingDoc(item.id));
    echoed.sources = [{ ...contentSource(item.id), sensitivity: { level: "private", reason: "launch_local_only" } }];
    echoed.spine.sources = echoed.sources;
    await invokeAgentTool("upsert_launch", { id: created.id, name: "Nurture launch", metadata: { writing: echoed } });
    expect(storedSensitivities(created.id)).toEqual({ sources: [PRIVATE_FROM_LAUNCH], spineSources: [PRIVATE_FROM_LAUNCH] });
    await invokeAgentTool("upsert_launch", { id: created.id, name: "Nurture launch", metadata: { writing: { spine: { message: { core: "A changed supported message." } } } } });
    expect(storedSensitivities(created.id)).toEqual({ sources: [PRIVATE_FROM_LAUNCH], spineSources: [PRIVATE_FROM_LAUNCH] });

    // A spine source written without a sensitivity keeps it too (top-level sources must name a level).
    await invokeAgentTool("upsert_launch", {
      id: created.id,
      name: "Nurture launch",
      metadata: { writing: { spine: { sources: [{ id: "src_source1", kind: "content_item", contentItemId: item.id }] } } },
    });
    expect(storedSensitivities(created.id)).toEqual({ sources: [PRIVATE_FROM_LAUNCH], spineSources: [PRIVATE_FROM_LAUNCH] });

    // Variant writes after the widening take the shared scope; the launch sources stay private.
    const fresh = await invokeAgentTool("upsert_variant", variantPayload(created.id, "Fresh shared draft.")) as { id: string };
    expect(variantEdges(fresh.id)).toEqual([{ edgeType: "sourced_from", scope: "shared" }]);
    await invokeAgentTool("upsert_variant", variantPayload(created.id, "Early draft, revised.", early.id));
    expect(variantEdges(early.id)).toEqual([{ edgeType: "sourced_from", scope: "shared" }]);
    expect(storedSensitivities(created.id)).toEqual({ sources: [PRIVATE_FROM_LAUNCH], spineSources: [PRIVATE_FROM_LAUNCH] });
    expect(await writingContextSources(created.id)).toEqual([PRIVATE_FROM_LAUNCH]);

    // Only an explicit level "public" makes it public.
    await invokeAgentTool("upsert_launch", { id: created.id, name: "Nurture launch", metadata: { writing: writingDoc(item.id) } });
    expect(storedSensitivities(created.id)).toEqual({
      sources: [{ level: "public", reason: "public_default" }],
      spineSources: [{ level: "public", reason: "public_default" }],
    });
  });

  it.each([
    { label: "an email source", item: { contentType: "email", direction: "outbound" }, reason: "private_content_type" },
    { label: "a DM source", item: { contentType: "dm", direction: "outbound" }, reason: "private_content_type" },
    { label: "an inbound source", item: { contentType: "post", direction: "inbound" }, reason: "inbound" },
  ] as const)("after a widening, $label stays private with its own reason even when a write sends level public", async ({ item: kind, reason }) => {
    const item = createContentItem({ body: "Synthetic private evidence", contentType: kind.contentType, status: "draft", origin: "authored", direction: kind.direction });
    const created = await localOnlyLaunch(item.id);
    expect(storedSensitivities(created.id).sources).toEqual([PRIVATE_FROM_LAUNCH]);
    await invokeAgentTool("upsert_launch", { id: created.id, name: "Nurture launch", scope: "shared" });
    await invokeAgentTool("upsert_launch", { id: created.id, name: "Nurture launch", metadata: { writing: writingDoc(item.id) } });
    const expected = { level: "private", reason };
    expect(storedSensitivities(created.id)).toEqual({ sources: [expected], spineSources: [expected] });
    expect(await writingContextSources(created.id)).toEqual([expected]);
  });

  it("the dashboard Edit dialog's request (PUT, no metadata) still widens and narrows", async () => {
    const item = sourceItem();
    const created = await localOnlyLaunch(item.id);
    const widen = await putLaunch(created.id, dialogBody("shared"));
    expect(widen.status).toBe(200);
    expect(getLaunchById(created.id)!.scope).toBe("shared");
    expect(storedSensitivities(created.id).sources).toEqual([PRIVATE_FROM_LAUNCH]);
    const narrow = await putLaunch(created.id, dialogBody("local_only"));
    expect(narrow.status).toBe(200);
    expect(getLaunchById(created.id)!.scope).toBe("local_only");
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
    expect(storedSensitivities(created.id).sources).toEqual([PRIVATE_FROM_LAUNCH]);
  });

  it("an explicit scope: shared on an already-shared launch with metadata.writing is accepted", async () => {
    const item = sourceItem();
    const result = await invokeAgentTool("upsert_launch", { name: "Shared launch", metadata: { writing: writingDoc(item.id) } }) as { id: string };
    const updated = await invokeAgentTool("upsert_launch", { id: result.id, name: "Shared launch", scope: "shared", metadata: { writing: { spine: { message: { core: "Still shared." } } } } }) as { scope: string };
    expect(updated.scope).toBe("shared");
    expect(storedSensitivities(result.id).sources).toEqual([{ level: "public", reason: "public_default" }]);
  });

  it("narrowing shared -> local_only is accepted with content and forces every source private", async () => {
    const item = sourceItem();
    const result = await invokeAgentTool("upsert_launch", { name: "Shared launch", metadata: { writing: writingDoc(item.id) } }) as { id: string; scope: string };
    expect(result.scope).toBe("shared");
    expect(storedSensitivities(result.id).sources).toEqual([{ level: "public", reason: "public_default" }]);
    await invokeAgentTool("upsert_launch", { id: result.id, name: "Shared launch", scope: "local_only", metadata: { writing: { spine: { message: { core: "Narrowed." } } } } });
    expect(getLaunchById(result.id)!.scope).toBe("local_only");
    expect(storedSensitivities(result.id)).toEqual({ sources: [PRIVATE_FROM_LAUNCH], spineSources: [PRIVATE_FROM_LAUNCH] });
  });

  it("a source the user marked private stays user_marked through a widening; a new private source is user_marked", async () => {
    const item = sourceItem();
    const marked = structuredClone(writingDoc(item.id));
    marked.sources = [contentSource(item.id, "private")];
    marked.spine.sources = marked.sources;
    const result = await invokeAgentTool("upsert_launch", { name: "Shared launch", metadata: { writing: marked } }) as { id: string };
    expect(storedSensitivities(result.id).sources).toEqual([{ level: "private", reason: "user_marked" }]);
    await invokeAgentTool("upsert_launch", { id: result.id, name: "Shared launch", scope: "shared", metadata: { writing: marked } });
    expect(storedSensitivities(result.id)).toEqual({
      sources: [{ level: "private", reason: "user_marked" }],
      spineSources: [{ level: "private", reason: "user_marked" }],
    });
  });

  it("remediation query (read-only): finds shared launches that still carry local_only writing lineage", async () => {
    const item = sourceItem();
    const created = await localOnlyLaunch(item.id);
    await invokeAgentTool("upsert_variant", variantPayload(created.id, "Early private draft."));
    await invokeAgentTool("upsert_launch", { id: created.id, name: "Nurture launch", scope: "shared" });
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
    expect(db.select().from(launches).all()).toHaveLength(2);
  });
});
