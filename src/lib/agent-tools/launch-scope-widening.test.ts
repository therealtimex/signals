// #554: a content write must not widen a local_only launch to shared as a side effect, and a
// source that was private because its launch was local_only keeps that label after a widening.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { PUT as updateLaunchRoute } from "@/app/api/launches/[id]/route";
import Database from "better-sqlite3";
import { db, dbPath } from "@/lib/db/client";
import { browserConnections, contentItems, embeddings, graphEdges, launches, platformTargets, variants } from "@/lib/db/schema";
import { getLaunchById } from "@/lib/db/queries/launches";
import { createContentItem } from "@/lib/db/queries/content";
import { createTemplate } from "@/lib/db/queries/workflow-templates";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { runTemplateViaRtx } from "@/lib/agents/run-template-via-rtx";
import { buildWritingUnits } from "@/lib/writing/content-writing";
import { buildWritingTemplateConfig } from "@/lib/workflows/signals-writing";
import { resetCoreTables } from "@/test/db";

const BRIEF = "Private nurture brief for a single contact.";

const launchRead = vi.hoisted(() => ({ after: null as null | (() => void) }));
vi.mock("@/lib/db/queries/launches", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/db/queries/launches")>();
  return { ...original, getLaunchById: (id: string) => { const launch = original.getLaunchById(id); launchRead.after?.(); return launch; } };
});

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

// #554 acceptance bullet 6, the parts #670 left uncovered: callback/retry, concurrent updates, and
// revision and materialization visibility. Test-only: these pin the behaviour shipped in 0.2.36.

/** RealTimeX answers for one accepted writing dispatch (the shape run-template-via-rtx.test.ts uses). */
function acceptingRtxFetch(threadSlug: string) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/api/health")) return new Response(JSON.stringify({ app: "signals", status: "ok" }), { status: 200 });
    if (url.endsWith("/cli/get-workspace/signals")) return new Response(JSON.stringify({ workspace: { slug: "signals" } }), { status: 200 });
    if (url.endsWith("/cli/create-thread/signals")) return new Response(JSON.stringify({ thread: { slug: threadSlug } }), { status: 200 });
    if (url.endsWith(`/cli/send-message/signals/${threadSlug}`)) {
      return new Response(JSON.stringify({ success: true, terminalDispatchAccepted: true, descriptor: { id: `runtime-${threadSlug}` } }), { status: 200 });
    }
    if (url.endsWith("/sdk/desktop/runtime-sessions/open-launcher")) return new Response(JSON.stringify({ success: true }), { status: 200 });
    return new Response(JSON.stringify({ error: `Unexpected request: ${url}` }), { status: 500 });
  }) as unknown as typeof fetch;
}

/**
 * Runs the writing template for a launch through the real runTemplateViaRtx. On an accepted dispatch
 * it calls recordWritingLaunchRun, which adds the run to the launch through upsertLaunch with no scope
 * (run-template-via-rtx.ts).
 */
async function runWritingTemplate(launchId: string, threadSlug: string) {
  const template = createTemplate({
    name: `Platform-native writing ${threadSlug}`,
    templateType: "content",
    status: "active",
    config: JSON.stringify(buildWritingTemplateConfig({ launchId })),
    isSystem: 1,
  });
  const storageDir = mkdtempSync(join(tmpdir(), "signals-554t-writing-run-"));
  try {
    const result = await runTemplateViaRtx(
      { templateId: template.id, signalsBaseUrl: "http://127.0.0.1:3099" },
      { ...process.env, RTX_APP_ID: "test-app-id", RTX_API_BASE_URL: "http://127.0.0.1:3001", STORAGE_DIR: storageDir },
      acceptingRtxFetch(threadSlug),
    );
    if (!result.success) throw new Error(`writing run failed: ${result.error}`);
    return result.workflowRunId;
  } finally {
    rmSync(storageDir, { recursive: true, force: true });
  }
}

function storedRuns(launchId: string) {
  return (JSON.parse(getLaunchById(launchId)!.metadata ?? "{}").writing.runs as Array<{ workflowRunId: string }>).map((run) => run.workflowRunId);
}

const WIDENING_WITH_CONTENT = (id: string) => ({
  id,
  name: "Nurture launch",
  scope: "shared",
  metadata: { writing: { spine: { message: { core: "A changed supported message." } } } },
});

describe("#554 callback/retry: a writing run's launch record and a retried refused widening", () => {
  beforeEach(() => { resetCoreTables(); db.delete(embeddings).run(); target(); });

  // #562: the record reads the launch's runs first, so nobody else may write until it is stored.
  it("a writing template run's launch record holds the write lock from its read on", async () => {
    const created = await localOnlyLaunch(sourceItem().id);
    const revision = async () => (await invokeAgentTool("get_writing_context", { launchId: created.id }) as { launch: { writing: { evidenceRevision: string } } }).launch.writing.evidenceRevision;
    const before = await revision();
    const outcomes: string[] = [];
    launchRead.after = () => {
      if (!/recordRunOnLaunch|recordWritingLaunchRun/.test(new Error().stack ?? "")) return;
      const other = new Database(dbPath, { timeout: 0 });
      try {
        other.prepare("UPDATE launches SET metadata = '{}' WHERE id = ?").run(created.id);
        outcomes.push("written");
      } catch (error) {
        outcomes.push((error as Error).message);
      } finally {
        other.close();
      }
    };
    try {
      const run = await runWritingTemplate(created.id, "writing-thread-lock");
      launchRead.after = null;
      expect(storedRuns(created.id)).toEqual(["run-1", run]);
    } finally {
      launchRead.after = null;
    }
    expect(outcomes).toEqual(["database is locked"]);
    // It sends no evidence, so what a person is being asked about right now can still be approved.
    expect(await revision()).toBe(before);
  });

  it("a writing template run's launch record keeps a local_only launch local_only with launch_local_only labels, run after run", async () => {
    const item = sourceItem();
    const created = await localOnlyLaunch(item.id);
    expect(storedSensitivities(created.id)).toEqual({ sources: [PRIVATE_FROM_LAUNCH], spineSources: [PRIVATE_FROM_LAUNCH] });

    const first = await runWritingTemplate(created.id, "writing-thread-1");
    const launch = getLaunchById(created.id)!;
    expect(launch.scope).toBe("local_only");
    expect(launch.status).toBe("generating");
    expect(storedRuns(created.id)).toEqual(["run-1", first]);
    expect(storedSensitivities(created.id)).toEqual({ sources: [PRIVATE_FROM_LAUNCH], spineSources: [PRIVATE_FROM_LAUNCH] });
    expect(await writingContextSources(created.id)).toEqual([PRIVATE_FROM_LAUNCH]);
    expect((await invokeAgentTool("get_writing_context", { launchId: created.id }) as { launch: Record<string, unknown> }).launch)
      .toMatchObject({ scope: "local_only", brief: null, briefRedacted: true });

    // A second run (the retry after a failed or uncertain one) re-sends the record again.
    const second = await runWritingTemplate(created.id, "writing-thread-2");
    expect(getLaunchById(created.id)!.scope).toBe("local_only");
    expect(storedRuns(created.id)).toEqual(["run-1", first, second]);
    expect(storedSensitivities(created.id)).toEqual({ sources: [PRIVATE_FROM_LAUNCH], spineSources: [PRIVATE_FROM_LAUNCH] });
    expect(await invokeAgentTool("query_launches", {})).toMatchObject({ launches: [] });
  });

  it("on a launch widened by a scope-only update, a writing run's launch record keeps the launch_local_only labels", async () => {
    const item = sourceItem();
    const created = await localOnlyLaunch(item.id);
    await invokeAgentTool("upsert_launch", { id: created.id, name: "Nurture launch", scope: "shared" });
    expect(storedSensitivities(created.id)).toEqual({ sources: [PRIVATE_FROM_LAUNCH], spineSources: [PRIVATE_FROM_LAUNCH] });

    const runId = await runWritingTemplate(created.id, "writing-thread-widened");
    expect(getLaunchById(created.id)!.scope).toBe("shared");
    expect(storedRuns(created.id)).toEqual(["run-1", runId]);
    expect(storedSensitivities(created.id)).toEqual({ sources: [PRIVATE_FROM_LAUNCH], spineSources: [PRIVATE_FROM_LAUNCH] });
    expect(await writingContextSources(created.id)).toEqual([PRIVATE_FROM_LAUNCH]);
  });

  it("a refused widening retried identically is refused again and writes nothing (agent tool and PUT)", async () => {
    const item = sourceItem();
    const created = await localOnlyLaunch(item.id);
    await invokeAgentTool("upsert_variant", variantPayload(created.id, "Early private draft."));
    seedLaunchEmbedding(created.id);
    const before = snapshot(created.id);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(invokeAgentTool("upsert_launch", WIDENING_WITH_CONTENT(created.id))).rejects.toMatchObject({
        code: "VALIDATION_ERROR",
        details: { reason: "launch_scope_widening", launchId: created.id },
      });
      expect(snapshot(created.id)).toEqual(before);
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await putLaunch(created.id, { name: "Nurture launch", scope: "shared", metadata: { writing: writingDoc(item.id) } });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ code: "VALIDATION_ERROR", details: { reason: "launch_scope_widening" } });
      expect(snapshot(created.id)).toEqual(before);
    }
  });
});

describe("#554 concurrent launch writes", () => {
  beforeEach(() => { resetCoreTables(); db.delete(embeddings).run(); target(); });

  // How these are concurrent: each case starts both writes before awaiting either and settles them
  // with Promise.allSettled. invokeAgentTool and the PUT route are async entry points; upsertLaunch
  // itself is synchronous on one better-sqlite3 connection (read, merge, then the update in
  // db.transaction), so no other write can run inside it. What interleaves is the PUT route's awaits
  // (params, request body) before its upsertLaunch call: the other write lands in between.

  it.each([
    { label: "widen first", widenFirst: true },
    { label: "content write first", widenFirst: false },
  ])("a scope-only widen and a content write without scope ($label): only the scope-only call widens, labels hold", async ({ widenFirst }) => {
    const item = sourceItem();
    const created = await localOnlyLaunch(item.id);
    const widen = () => invokeAgentTool("upsert_launch", { id: created.id, name: "Nurture launch", scope: "shared" });
    const content = () => invokeAgentTool("upsert_launch", { id: created.id, name: "Nurture launch", metadata: { writing: { spine: { message: { core: "A changed supported message." } } } } }) as Promise<{ scope: string }>;
    const results = widenFirst ? await Promise.allSettled([widen(), content()]) : await Promise.allSettled([content(), widen()]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    const contentResult = (results[widenFirst ? 1 : 0] as PromiseFulfilledResult<{ scope: string }>).value;
    // The content write never sets a scope: it returns whatever the launch was when it ran.
    expect(contentResult.scope).toBe(widenFirst ? "shared" : "local_only");
    expect(getLaunchById(created.id)!.scope).toBe("shared");
    expect(storedSensitivities(created.id)).toEqual({ sources: [PRIVATE_FROM_LAUNCH], spineSources: [PRIVATE_FROM_LAUNCH] });
    expect(JSON.parse(getLaunchById(created.id)!.metadata ?? "{}").writing.spine.message.core).toBe("A changed supported message.");
  });

  it.each([
    { label: "widen first", widenFirst: true },
    { label: "content write first", widenFirst: false },
  ])("a content write carrying scope: shared racing a scope-only widen ($label) is refused unless the launch is already shared", async ({ widenFirst }) => {
    const item = sourceItem();
    const created = await localOnlyLaunch(item.id);
    const widen = () => invokeAgentTool("upsert_launch", { id: created.id, name: "Nurture launch", scope: "shared" });
    const content = () => invokeAgentTool("upsert_launch", WIDENING_WITH_CONTENT(created.id));
    const results = widenFirst ? await Promise.allSettled([widen(), content()]) : await Promise.allSettled([content(), widen()]);
    const contentResult = results[widenFirst ? 1 : 0];
    if (widenFirst) {
      // The launch was already shared when the content write ran, so it widened nothing.
      expect(contentResult.status).toBe("fulfilled");
    } else {
      expect(contentResult).toMatchObject({ status: "rejected", reason: { code: "VALIDATION_ERROR", details: { reason: "launch_scope_widening" } } });
    }
    expect(results[widenFirst ? 0 : 1].status).toBe("fulfilled");
    expect(getLaunchById(created.id)!.scope).toBe("shared");
    expect(storedSensitivities(created.id)).toEqual({ sources: [PRIVATE_FROM_LAUNCH], spineSources: [PRIVATE_FROM_LAUNCH] });
  });

  it("a dashboard PUT widen interleaved with an agent-tool content write: the content write lands inside the PUT's await, labels hold", async () => {
    const item = sourceItem();
    const created = await localOnlyLaunch(item.id);
    // The PUT starts first but awaits its params and body; the agent-tool write runs meanwhile.
    const put = putLaunch(created.id, dialogBody("shared"));
    const content = invokeAgentTool("upsert_launch", { id: created.id, name: "Nurture launch", metadata: { writing: { spine: { message: { core: "Written during the PUT." } } } } }) as Promise<{ scope: string }>;
    const [putResult, contentResult] = await Promise.allSettled([put, content]);
    expect(putResult).toMatchObject({ status: "fulfilled" });
    expect((putResult as PromiseFulfilledResult<Response>).value.status).toBe(200);
    // The content write ran before the PUT's update, on the still-local_only launch.
    expect(contentResult).toMatchObject({ status: "fulfilled", value: { scope: "local_only" } });
    expect(getLaunchById(created.id)!.scope).toBe("shared");
    expect(storedSensitivities(created.id)).toEqual({ sources: [PRIVATE_FROM_LAUNCH], spineSources: [PRIVATE_FROM_LAUNCH] });
    expect(JSON.parse(getLaunchById(created.id)!.metadata ?? "{}").writing.spine.message.core).toBe("Written during the PUT.");
  });

  it("two content writes interleaved (PUT and agent tool, no scope) leave the launch local_only and private", async () => {
    const item = sourceItem();
    const created = await localOnlyLaunch(item.id);
    const put = putLaunch(created.id, { name: "Nurture launch", metadata: { writing: writingDoc(item.id) } });
    const content = invokeAgentTool("upsert_launch", { id: created.id, name: "Nurture launch", metadata: { writing: { spine: { message: { core: "Second writer." } } } } });
    const results = await Promise.allSettled([put, content]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    expect((results[0] as PromiseFulfilledResult<Response>).value.status).toBe(200);
    expect(getLaunchById(created.id)!.scope).toBe("local_only");
    // writingDoc sends level public; on a local_only launch every source is forced private.
    expect(storedSensitivities(created.id)).toEqual({ sources: [PRIVATE_FROM_LAUNCH], spineSources: [PRIVATE_FROM_LAUNCH] });
    expect(await invokeAgentTool("query_launches", {})).toMatchObject({ launches: [] });
  });

  it("two interleaved content writes that both carry scope: shared are both refused and write nothing", async () => {
    const item = sourceItem();
    const created = await localOnlyLaunch(item.id);
    const before = snapshot(created.id);
    const put = putLaunch(created.id, { name: "Nurture launch", scope: "shared", metadata: { writing: writingDoc(item.id) } });
    const content = invokeAgentTool("upsert_launch", WIDENING_WITH_CONTENT(created.id));
    const [putResult, contentResult] = await Promise.allSettled([put, content]);
    expect((putResult as PromiseFulfilledResult<Response>).value.status).toBe(400);
    expect(contentResult).toMatchObject({ status: "rejected", reason: { code: "VALIDATION_ERROR", details: { reason: "launch_scope_widening" } } });
    expect(snapshot(created.id)).toEqual(before);
  });
});

function reviseVariantPayload(launchId: string, body: string, derivedFromVariantId: string) {
  const payload = structuredClone(variantPayload(launchId, body)) as ReturnType<typeof variantPayload> & {
    generationMetadata: { mode: string };
    metadata: { writing: { lineage: Record<string, unknown> } };
  };
  payload.generationMetadata.mode = "revise";
  payload.metadata.writing.lineage = { ...payload.metadata.writing.lineage, derivedFromVariantId };
  return payload;
}

function materializedEdge(variantId: string) {
  return db.select({ dstId: graphEdges.dstId, scope: graphEdges.scope })
    .from(graphEdges)
    .where(and(eq(graphEdges.srcType, "variant"), eq(graphEdges.srcId, variantId), eq(graphEdges.edgeType, "materialized_as")))
    .all();
}

describe("#554 revision and materialization visibility across a widening", () => {
  beforeEach(() => { resetCoreTables(); db.delete(embeddings).run(); target(); });

  it("create -> spine update -> variant -> revision -> materialization stays local_only; after a scope-only widen, later writes copy shared", async () => {
    const item = sourceItem();
    const created = await localOnlyLaunch(item.id);

    // Spine update with no scope (design note section 3: a content write keeps the stored scope).
    const spineUpdate = await invokeAgentTool("upsert_launch", { id: created.id, name: "Nurture launch", metadata: { writing: { spine: { message: { core: "Spine updated while private." } } } } }) as { scope: string };
    expect(spineUpdate.scope).toBe("local_only");

    const draft = await invokeAgentTool("upsert_variant", variantPayload(created.id, "Private draft.")) as { id: string };
    expect(variantEdges(draft.id)).toEqual([{ edgeType: "sourced_from", scope: "local_only" }]);
    // Revision as a derived variant (mode revise) and as an in-place rewrite of the same variant.
    const revised = await invokeAgentTool("upsert_variant", reviseVariantPayload(created.id, "Private draft, revised.", draft.id)) as { id: string };
    expect(variantEdges(revised.id)).toEqual([
      { edgeType: "derived_from", scope: "local_only" },
      { edgeType: "sourced_from", scope: "local_only" },
    ]);
    await invokeAgentTool("upsert_variant", variantPayload(created.id, "Private draft, rewritten.", draft.id));
    expect(variantEdges(draft.id)).toEqual([{ edgeType: "sourced_from", scope: "local_only" }]);

    const privateItem = await invokeAgentTool("materialize_variant", { variantId: revised.id }) as { contentItemId: string; created: boolean };
    expect(privateItem.created).toBe(true);
    expect(materializedEdge(revised.id)).toEqual([{ dstId: privateItem.contentItemId, scope: "local_only" }]);
    // The materialized content item has no scope column; only its edge carries the launch's scope.
    expect(db.select().from(contentItems).where(eq(contentItems.id, privateItem.contentItemId)).get()).not.toHaveProperty("scope");
    expect(getLaunchById(created.id)!.scope).toBe("local_only");
    expect(storedSensitivities(created.id)).toEqual({ sources: [PRIVATE_FROM_LAUNCH], spineSources: [PRIVATE_FROM_LAUNCH] });

    // Every lineage and materialization edge written so far is local_only.
    const edgesBefore = db.select({ id: graphEdges.id, edgeType: graphEdges.edgeType, scope: graphEdges.scope }).from(graphEdges).where(eq(graphEdges.source, "signals-writing")).all();
    expect(edgesBefore.length).toBe(4);
    expect(new Set(edgesBefore.map((e) => e.scope))).toEqual(new Set(["local_only"]));

    // Explicit scope-only widen.
    await invokeAgentTool("upsert_launch", { id: created.id, name: "Nurture launch", scope: "shared" });
    expect(getLaunchById(created.id)!.scope).toBe("shared");
    // The widen itself rewrites no edge: copied projections keep the scope they were written with.
    expect(db.select({ id: graphEdges.id, edgeType: graphEdges.edgeType, scope: graphEdges.scope }).from(graphEdges).where(eq(graphEdges.source, "signals-writing")).all()).toEqual(edgesBefore);

    // Records written afterwards copy the launch's scope at write time (design note section 2).
    const fresh = await invokeAgentTool("upsert_variant", variantPayload(created.id, "Shared draft.")) as { id: string };
    expect(variantEdges(fresh.id)).toEqual([{ edgeType: "sourced_from", scope: "shared" }]);
    const freshRevision = await invokeAgentTool("upsert_variant", reviseVariantPayload(created.id, "Shared draft, revised.", fresh.id)) as { id: string };
    expect(variantEdges(freshRevision.id)).toEqual([
      { edgeType: "derived_from", scope: "shared" },
      { edgeType: "sourced_from", scope: "shared" },
    ]);
    const sharedItem = await invokeAgentTool("materialize_variant", { variantId: freshRevision.id }) as { contentItemId: string };
    expect(materializedEdge(freshRevision.id)).toEqual([{ dstId: sharedItem.contentItemId, scope: "shared" }]);

    // The variant materialized while private keeps its local_only edges until it is written again.
    expect(variantEdges(revised.id)).toEqual([
      { edgeType: "derived_from", scope: "local_only" },
      { edgeType: "materialized_as", scope: "local_only" },
      { edgeType: "sourced_from", scope: "local_only" },
    ]);
    // A rewrite of the private draft rewrites its lineage edges as shared.
    await invokeAgentTool("upsert_variant", variantPayload(created.id, "Private draft, rewritten after widening.", draft.id));
    expect(variantEdges(draft.id)).toEqual([{ edgeType: "sourced_from", scope: "shared" }]);

    // Through all of it the launch's own private sources keep their label.
    expect(storedSensitivities(created.id)).toEqual({ sources: [PRIVATE_FROM_LAUNCH], spineSources: [PRIVATE_FROM_LAUNCH] });
    expect(await writingContextSources(created.id)).toEqual([PRIVATE_FROM_LAUNCH]);
  });
});
