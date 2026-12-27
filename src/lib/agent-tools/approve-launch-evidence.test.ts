// #562: a person's approval of hidden sources and claims is recorded by ID, without their text.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { browserConnections, contentItems, launches, platformTargets, variants } from "@/lib/db/schema";
import { createContentItem, getContentItem } from "@/lib/db/queries/content";
import { getLaunchById, upsertLaunch } from "@/lib/db/queries/launches";
import { createPublishJob } from "@/lib/db/queries/publish-jobs";
import { getVariantById } from "@/lib/db/queries/variants";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { serializeLaunch } from "@/lib/serializers/gtm";
import { buildWritingUnits, readContentWriting } from "@/lib/writing/content-writing";
import { canonicalJson, computeSpineHash, sha256 } from "@/lib/writing/hash";
import { evaluateWritingPublishGate } from "@/lib/writing/publish-gate";
import { resetCoreTables } from "@/test/db";

type Entry = Record<string, unknown>;
type Id = string;

const SECRET = { mail: "Hidden mail body 11", url: "Hidden excerpt 22", note: "Hidden note 33", claim: "Hidden claim 44" };
const NOTE = "Yes, you may use these";
const approval = (note = NOTE) => ({ by: "user", at: 100, evidence: { kind: "thread_message", workspaceSlug: "w", threadSlug: "t", note } });
const PRIVATE = { level: "private", reason: "user_marked" };
const SOURCES = ["src_mail0001", "src_url00001", "src_note0001"];

function writingDoc(contentItemId: string): Entry {
  const sources = () => [
    { id: "src_mail0001", kind: "content_item", contentItemId, sensitivity: PRIVATE },
    { id: "src_url00001", kind: "url", url: "https://example.test/a", title: "T", retrievedAt: 5, excerpt: SECRET.url, sensitivity: PRIVATE },
    { id: "src_note0001", kind: "note", text: SECRET.note, enteredAt: 5, sensitivity: PRIVATE },
    { id: "src_open0001", kind: "note", text: "Public note", enteredAt: 5, sensitivity: { level: "public", reason: "public_default" } },
  ];
  const claim = { kind: "fact", verbatimRequired: false };
  return {
    schemaVersion: 1, goal: "likes", surfaces: [{ platform: "x", surface: "x/post", targetId: "target-1" }],
    sources: sources(),
    spine: {
      schemaVersion: 1, id: "spn_spine01", launchId: "placeholder", goal: "likes", audience: { nicheIds: [] },
      sources: sources(),
      claims: [
        { ...claim, id: "clm_private1", text: SECRET.claim, sourceId: "src_note0001", locator: "line 1", sensitivity: "private", includeInOutput: false },
        { ...claim, id: "clm_public01", text: "Public claim", sourceId: "src_open0001", sensitivity: "public", includeInOutput: true },
      ],
      message: { core: "Core", supporting: [], proofClaimIds: ["clm_public01"] }, extractedBy: { at: 10 }, hash: "replaced",
    },
    voiceProfile: null, voicePrecedence: "voice_first", approvalPolicy: "explicit",
    runs: [{ workflowRunId: "run-1", mode: "draft", startedAt: 10 }],
  };
}

function mail() {
  return createContentItem({ body: SECRET.mail, title: "Mail title", contentType: "email", status: "imported", origin: "imported", direction: "inbound" } as Parameters<typeof createContentItem>[0]);
}

let mailId: string;
async function launch(scope: "shared" | "local_only" = "shared", change: (doc: Entry) => void = () => {}): Promise<Id> {
  const writing = writingDoc(mailId);
  change(writing);
  return (await invokeAgentTool("upsert_launch", { name: "L", scope, metadata: { writing } }) as { id: string }).id;
}

const call = (input: Entry) => invokeAgentTool("approve_launch_evidence", input) as Promise<{
  changed: boolean; context?: Entry; output?: Entry; message: string;
  writing: { spineHash: string; spineChanged: boolean; revokedVariantIds: string[]; postsNotStopped: Entry[] };
}>;
const row = (id: Id) => getLaunchById(id)!;
const stored = (id: Id) => JSON.parse(row(id).metadata ?? "{}").writing;
type View = { sources: Entry[]; launch: { writing: { evidenceRevision: string; spine: { claims: Entry[]; hash: string } } } };
const read = (id: Id) => invokeAgentTool("get_writing_context", { launchId: id }) as Promise<View>;
const revision = async (id: Id) => (await read(id)).launch.writing.evidenceRevision;

async function approveContext(id: Id, sourceIds = SOURCES, note = NOTE) {
  return call({ launchId: id, evidenceRevision: await revision(id), context: { sourceIds, approval: approval(note) } });
}
async function approveOutput(id: Id, claimIds = ["clm_private1"]) {
  return call({ launchId: id, evidenceRevision: await revision(id), output: { claimIds, approval: approval() } });
}
const withdraw = (id: Id, part: Entry) => call({ launchId: id, action: "withdraw", ...part });

const send = (id: Id, writing: Entry, over: Entry = {}) => invokeAgentTool("upsert_launch", { id, name: "L", metadata: { writing }, ...over });

/** Sources as get_writing_context shows them, without the `true` that the tool refuses in `sources`. */
function asRead(sources: Entry[]): Entry[] {
  return sources.map((source) => {
    const { contextApproval: _shown, ...sensitivity } = source.sensitivity as Entry;
    return { ...source, sensitivity };
  });
}

/** The document without the fields that an approval may change. */
function withoutApprovals(value: unknown): string {
  return JSON.stringify(value, (key, entry) => (["contextApproval", "outputApproval", "includeInOutput", "hash", "evidenceKey"].includes(key) ? undefined : entry));
}

async function refusedUnchanged(id: Id, input: Entry, expected: Entry) {
  const before = row(id);
  await expect(call({ launchId: id, ...input })).rejects.toMatchObject(expected);
  expect(row(id)).toEqual(before);
}

function audit(body: string, privateIncluded: string[], verdict: string) {
  return {
    schemaVersion: 1, auditedAt: 20, auditor: { kind: "agent", skillVersion: "1" }, overlay: { id: "overlay:x", version: 1 }, core: { version: 1 },
    verdict, findings: [],
    claims: { total: 2, preserved: 1, altered: [], missing: [], invented: [], privateIncluded },
    hard: { units: 1, chars: [body.length], limit: 280, hashtags: 0, links: 0, mediaCount: 0 },
    voice: { status: "none", skipped: [] }, heuristics: { applied: [], conflicts: [], skippedForVoice: [] },
  };
}

async function draft(id: Id, body: string, claimId: string, verdict = "pass") {
  const { spine } = stored(id);
  const isPrivate = claimId === "clm_private1";
  return await invokeAgentTool("upsert_variant", {
    launchId: id,
    generationMetadata: { schemaVersion: 1, kind: "signals-writing", mode: "draft", model: "m", skill: { name: "signals-writing", version: "1" }, agent: { workflowRunId: "run-1" }, requestHash: `r-${body}`, generatedAt: 20 },
    metadata: { writing: {
      schemaVersion: 1, platform: "x", surface: "x/post", targetId: "target-1", goal: "likes", formulaId: "x/post/test@1",
      overlay: { id: "overlay:x", version: 1 }, core: { version: 1 }, voiceProfile: null, voicePrecedence: "voice_first",
      spine: { id: spine.id, hash: spine.hash }, units: buildWritingUnits([body]),
      claimMap: ["clm_private1", "clm_public01"].map((claim) => ({ claimId: claim, present: claim === claimId, ...(claim === claimId ? { unit: 0 } : {}) })),
      audit: audit(body, isPrivate ? [claimId] : [], verdict), lineage: { sourceIds: ["src_note0001"] },
    } },
  }) as { id: string };
}

const materialize = (variantId: string) => invokeAgentTool("materialize_variant", { variantId, approval: approval("approve it") }) as Promise<{ contentItemId: string }>;
const variantState = (variantId: string) => JSON.parse(db.select().from(variants).where(eq(variants.id, variantId)).get()!.metadata ?? "{}").writing.approval.state;
const itemStatus = (itemId: string) => db.select().from(contentItems).where(eq(contentItems.id, itemId)).get()!.status;

function queue(contentItemId: string) {
  const job = createPublishJob({
    contentItemId, payload: { text: "x", mediaAssetIds: [], platforms: ["x"], composedAt: 30 }, platforms: ["x"],
    targets: [{ platform: "x", targetId: "target-1", expectedHandle: "@writer", status: "pending" }],
  });
  db.update(contentItems).set({ status: "queued" }).where(eq(contentItems.id, contentItemId)).run();
  return job.id;
}

describe("approve_launch_evidence (#562)", () => {
  beforeEach(() => {
    resetCoreTables();
    db.insert(browserConnections).values({ id: "connection-1", sessionName: "approve-test", kind: "dedicated", status: "active" }).run();
    db.insert(platformTargets).values({ id: "target-1", connectionId: "connection-1", platform: "x", kind: "profile", name: "Writer", handle: "@writer", capabilities: "[]", status: "active" }).run();
    mailId = mail().id;
  });

  it("goes the whole way: approve, read fresh, audit, draft, with one approval of each text", async () => {
    const id = await launch();
    const hidden = JSON.stringify(await read(id));
    for (const text of Object.values(SECRET)) expect(hidden).not.toContain(text);

    const context = await approveContext(id);
    expect(context).toMatchObject({ changed: true, context: { approved: SOURCES } });
    const shown = await read(id);
    expect(shown.sources.map((source) => source.redacted)).not.toContain(true);
    for (const text of Object.values(SECRET)) expect(JSON.stringify(shown)).toContain(text);

    const output = await approveOutput(id);
    expect(output).toMatchObject({ changed: true, output: { approved: ["clm_private1"] }, writing: { spineChanged: true } });
    const saved = await draft(id, SECRET.claim, "clm_private1");
    const item = await materialize(saved.id);
    expect(itemStatus(item.contentItemId)).toBe("approved");
    expect(variantState(saved.id)).toBe("approved");

    // A later write of something else asks for no second approval.
    await invokeAgentTool("upsert_launch", { id, name: "Renamed", metadata: { writing: { goal: "awareness" } } });
    expect((await read(id)).sources.map((source) => source.redacted)).not.toContain(true);
    expect(variantState(saved.id)).toBe("approved");
  });

  it("changes nothing but the approvals, and answers without any text", async () => {
    const id = await launch();
    const evidenceRevision = await revision(id);
    const before = stored(id);
    const context = await call({ launchId: id, evidenceRevision, context: { sourceIds: ["src_note0001"], approval: approval() } });
    const afterContext = stored(id);
    expect(withoutApprovals(afterContext)).toBe(withoutApprovals(before));
    for (const list of [afterContext.sources, afterContext.spine.sources]) {
      expect(list.map((source: Entry) => "contextApproval" in (source.sensitivity as Entry))).toEqual([false, false, true, false]);
    }
    expect(afterContext.spine.claims).toEqual(before.spine.claims);
    const output = await approveOutput(id);
    const after = stored(id);
    expect(withoutApprovals(after)).toBe(withoutApprovals(before));
    expect(after.spine.claims[1]).toEqual(before.spine.claims[1]);
    expect(after.spine.claims[0]).toMatchObject({ includeInOutput: true, outputApproval: approval() });
    for (const text of [...Object.values(SECRET), NOTE]) expect(JSON.stringify([context, output])).not.toContain(text);
  });

  it("gives and withdraws a context approval without touching audits, approved variants or queued posts", async () => {
    const id = await launch();
    const saved = await draft(id, "Public claim", "clm_public01");
    const item = await materialize(saved.id);
    const queuedVariant = await draft(id, "Public claim two", "clm_public01");
    const queuedItem = await materialize(queuedVariant.id);
    queue(queuedItem.contentItemId);
    const hash = stored(id).spine.hash;
    const rows = () => [db.select().from(variants).all(), db.select().from(contentItems).all()];
    const before = rows();

    const given = await approveContext(id);
    const withdrawn = await withdraw(id, { context: { sourceIds: SOURCES } });
    for (const answer of [given, withdrawn]) {
      expect(answer).toMatchObject({ changed: true, writing: { spineHash: hash, spineChanged: false, revokedVariantIds: [], postsNotStopped: [] } });
    }
    expect(rows()).toEqual(before);
    expect(stored(id).spine.hash).toBe(hash);
    expect(computeSpineHash(stored(id).spine)).toBe(hash);
    expect(await materialize(saved.id)).toMatchObject({ contentItemId: item.contentItemId });
    // A write that normalizes the spine again keeps the hash too.
    await approveContext(id);
    await invokeAgentTool("upsert_launch", { id, name: "L", metadata: { writing: { goal: "awareness" } } });
    expect(stored(id).spine.hash).toBe(hash);
    expect(variantState(saved.id)).toBe("approved");
  });

  it("never lets a context approval stand for an output approval", async () => {
    const id = await launch();
    await approveContext(id);
    expect(stored(id).spine.claims[0]).toMatchObject({ includeInOutput: false });
    expect(stored(id).spine.claims[0]).not.toHaveProperty("outputApproval");
    await expect(draft(id, SECRET.claim, "clm_private1")).rejects.toMatchObject({ details: { reason: "audit_verdict_mismatch" } });
    const saved = await draft(id, SECRET.claim, "clm_private1", "block");
    await expect(materialize(saved.id)).rejects.toMatchObject({ code: "AUDIT_BLOCKED" });
  });

  it("refuses to approve the output of a claim whose text is hidden, also together with its source", async () => {
    const id = await launch();
    const evidenceRevision = await revision(id);
    const output = { claimIds: ["clm_private1"], approval: approval() };
    const expected = { code: "VALIDATION_ERROR", details: { reason: "claim_text_hidden", claimIds: ["clm_private1"], sourceIds: ["src_note0001"] } };
    await refusedUnchanged(id, { evidenceRevision, output }, expected);
    await refusedUnchanged(id, { evidenceRevision, output, context: { sourceIds: SOURCES, approval: approval() } }, expected);
    await approveContext(id, ["src_mail0001"]);
    await refusedUnchanged(id, { evidenceRevision, output }, expected);
    // The same message can be the evidence once the claim was readable.
    await approveContext(id, ["src_note0001"]);
    expect(await approveOutput(id)).toMatchObject({ output: { approved: ["clm_private1"] } });
  });

  it("refuses it too when the claim's source stands only in the launch's own list", async () => {
    const claim = { id: "clm_private1", kind: "fact", text: SECRET.claim, sourceId: "src_note0001", verbatimRequired: false, sensitivity: "private", includeInOutput: false };
    const { id } = await invokeAgentTool("upsert_launch", { name: "Old", metadata: { writing: {
      sources: [{ id: "src_note0001", kind: "note", text: SECRET.note, enteredAt: 1, sensitivity: PRIVATE }], spine: { sources: [], claims: [claim] },
    } } }) as { id: Id };
    const evidenceRevision = await revision(id);
    const output = { claimIds: [claim.id], approval: approval() };
    const expected = { code: "VALIDATION_ERROR", details: { reason: "claim_text_hidden", claimIds: [claim.id], sourceIds: ["src_note0001"] } };
    await refusedUnchanged(id, { evidenceRevision, output }, expected);
    await refusedUnchanged(id, { evidenceRevision, output, context: { sourceIds: ["src_note0001"], approval: approval() } }, expected);
    await approveContext(id, ["src_note0001"]);
    expect(await call({ launchId: id, evidenceRevision: await revision(id), output })).toMatchObject({ output: { approved: [claim.id] } });
  });

  it("takes only a thread message with the person's words as evidence", async () => {
    const id = await launch();
    const evidenceRevision = await revision(id);
    const evidence = approval().evidence;
    for (const bad of [
      { kind: "api", caller: "x" },
      { kind: "ui", page: "x" },
      { ...evidence, note: "  " },
      { ...evidence, note: undefined },
      { ...evidence, threadSlug: "" },
      { ...evidence, extra: 1 },
    ]) {
      await refusedUnchanged(id, { evidenceRevision, context: { sourceIds: SOURCES, approval: { ...approval(), evidence: bad } } }, {});
    }
    for (const bad of [undefined, { ...approval(), by: "policy" }, { ...approval(), boundTo: { sha256: "x", recordedAt: 1 } }]) {
      await refusedUnchanged(id, { evidenceRevision, context: { sourceIds: SOURCES, approval: bad } }, {});
    }
    await refusedUnchanged(id, { evidenceRevision }, { details: { reason: "evidence_required" } });
    await refusedUnchanged(id, { context: { sourceIds: SOURCES, approval: approval() } }, { details: { reason: "evidence_revision_required" } });
    await refusedUnchanged(id, { evidenceRevision, context: { sourceIds: SOURCES, approval: approval(), text: "x" } }, {});
  });

  it("is all or nothing with unknown, foreign and mixed-up IDs", async () => {
    const id = await launch();
    const foreign = await launch("shared", (doc) => { (doc.sources as Entry[]).push({ id: "src_foreign1", kind: "note", text: "f", enteredAt: 1, sensitivity: PRIVATE }); });
    const evidenceRevision = await revision(id);
    await read(foreign);
    const foreignBefore = row(foreign);
    for (const bad of ["src_missing1", "src_foreign1", "clm_public01"]) {
      const expected = { code: "VALIDATION_ERROR", details: { reason: "evidence_id_unknown", unknownSourceIds: [bad] } };
      await refusedUnchanged(id, { evidenceRevision, context: { sourceIds: ["src_note0001", bad], approval: approval() } }, expected);
      await refusedUnchanged(id, { action: "withdraw", context: { sourceIds: ["src_note0001", bad] } }, expected);
    }
    await approveContext(id);
    await refusedUnchanged(id, { evidenceRevision, output: { claimIds: ["clm_private1", "clm_missing1"], approval: approval() } }, { details: { unknownClaimIds: ["clm_missing1"] } });
    expect(row(foreign)).toEqual(foreignBefore);
    await expect(call({ launchId: "missing", evidenceRevision, context: { sourceIds: SOURCES, approval: approval() } })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("counts a repeated ID once, says what needed no approval, and changes nothing the second time", async () => {
    const id = await launch();
    const evidenceRevision = await revision(id);
    const context = { sourceIds: ["src_note0001", "src_note0001", "src_open0001"], approval: approval() };
    expect(await call({ launchId: id, evidenceRevision, context })).toMatchObject({ context: { approved: ["src_note0001"], notNeeded: ["src_open0001"] } });
    await approveOutput(id, ["clm_private1", "clm_public01"]);
    const before = row(id);
    expect(before.metadata).not.toMatch(/src_open0001[^}]*contextApproval/);
    // The same call again, and one with other words: the first evidence stays.
    for (const note of [NOTE, "Other words"]) {
      expect(await call({ launchId: id, evidenceRevision, context: { ...context, approval: approval(note) }, output: { claimIds: ["clm_private1", "clm_public01"], approval: approval(note) } }))
        .toMatchObject({ changed: false, context: { alreadyApproved: ["src_note0001"], notNeeded: ["src_open0001"] }, output: { alreadyApproved: ["clm_private1"], notNeeded: ["clm_public01"] } });
    }
    expect(row(id)).toEqual(before);
  });

  it("keeps both results of two calls at once", async () => {
    const id = await launch();
    const evidenceRevision = await revision(id);
    await Promise.all(["src_mail0001", "src_note0001"].map((sourceId) =>
      call({ launchId: id, evidenceRevision, context: { sourceIds: [sourceId], approval: approval() } })));
    expect(stored(id).sources.filter((source: Entry) => "contextApproval" in (source.sensitivity as Entry)).map((source: Entry) => source.id)).toEqual(["src_mail0001", "src_note0001"]);
  });

  it("refuses when the evidence changed after it was read", async () => {
    const id = await launch();
    const conflict = { code: "CONFLICT", details: { reason: "evidence_changed" } };
    const context = { sourceIds: ["src_note0001"], approval: approval() };
    const first = await revision(id);
    db.update(contentItems).set({ body: "Other mail" }).where(eq(contentItems.id, mailId)).run();
    await refusedUnchanged(id, { evidenceRevision: first, context }, conflict);
    const second = await revision(id);
    expect(second).not.toBe(first);
    const writing = stored(id);
    writing.sources[2].text = "Other note";
    await invokeAgentTool("upsert_launch", { id, name: "L", metadata: { writing: { sources: writing.sources } } });
    await refusedUnchanged(id, { evidenceRevision: second, context }, conflict);
    await refusedUnchanged(id, { evidenceRevision: "guess", context }, conflict);
  });

  it("refuses a source whose content is gone, changed since it was stored, or stored in two versions", async () => {
    const id = await launch();
    db.update(contentItems).set({ body: "Other mail" }).where(eq(contentItems.id, mailId)).run();
    const context = { sourceIds: ["src_note0001", "src_mail0001"], approval: approval() };
    await refusedUnchanged(id, { evidenceRevision: await revision(id), context }, { details: { reason: "source_changed", sourceIds: ["src_mail0001"] } });

    const twice = await launch("shared", (doc) => { (doc.sources as Entry[])[2].text = "Another version"; });
    await refusedUnchanged(twice, { evidenceRevision: await revision(twice), context: { sourceIds: ["src_note0001"], approval: approval() } }, { details: { reason: "source_copies_differ" } });
  });

  it("closes again when an approved text changes, whoever changes it", async () => {
    const id = await launch();
    await approveContext(id);
    await approveOutput(id);
    const getMail = () => invokeAgentTool("get_content", { contentItemId: mailId, writingSource: { launchId: id, sourceId: "src_mail0001" } });
    expect(JSON.stringify(await getMail())).toContain(SECRET.mail);

    for (const change of [{ body: "Newer mail 55" }, { body: SECRET.mail, title: "Newer title 66" }]) {
      db.update(contentItems).set(change).where(eq(contentItems.id, mailId)).run();
      expect(JSON.stringify([await read(id), await getMail()])).not.toMatch(/Newer (mail|title)/);
    }

    const { sources, spine } = stored(id);
    sources[1].excerpt = "Newer excerpt 77";
    await invokeAgentTool("upsert_launch", { id, name: "L", metadata: { writing: { sources } } });
    expect(JSON.stringify((await read(id)).sources)).not.toContain("Newer excerpt");

    spine.claims[0].text = "Newer claim 88";
    await expect(invokeAgentTool("upsert_launch", { id, name: "L", metadata: { writing: { spine } } })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(stored(id).spine.claims[0].text).toBe(SECRET.claim);
  });

  it("binds a brief to its text", async () => {
    const id = await launch("local_only", (doc) => { (doc.sources as Entry[]).push({ id: "src_brief001", kind: "brief", launchId: "self", sensitivity: PRIVATE }); });
    const writing = stored(id);
    writing.sources[4].launchId = id;
    await invokeAgentTool("upsert_launch", { id, name: "L", brief: "Brief one", metadata: { writing: { sources: writing.sources } } });
    await approveContext(id, ["src_brief001"]);
    expect(JSON.stringify(await read(id))).toContain("Brief one");
    await invokeAgentTool("upsert_launch", { id, name: "L", brief: "Brief two" });
    expect(JSON.stringify(await read(id))).not.toContain("Brief two");
  });

  it("does not take a binding from outside, and keeps its own when the stored document is sent back", async () => {
    const id = await launch();
    const { sources } = stored(id);
    const forged = { ...approval(), boundTo: { sha256: "forged", recordedAt: 1 } };
    sources[2].sensitivity = { ...PRIVATE, contextApproval: forged };
    await send(id, { sources });
    expect(stored(id).sources[2].sensitivity).toEqual(PRIVATE);

    await approveContext(id);
    await approveOutput(id);
    const before = stored(id);
    upsertLaunch({ id, name: "L", metadata: { writing: before } });
    const { evidenceKey: _key, ...rest } = before;
    expect(stored(id)).toEqual(rest);
  });

  it("keeps an approval that came through upsert_launch as it was, until this tool approves", async () => {
    const id = await launch();
    const { sources } = stored(id);
    sources[2].sensitivity = { ...PRIVATE, contextApproval: approval("old") };
    await invokeAgentTool("upsert_launch", { id, name: "L", metadata: { writing: { sources } } });
    sources[2] = { ...sources[2], text: "Changed note 99", sensitivity: PRIVATE };
    await invokeAgentTool("upsert_launch", { id, name: "L", metadata: { writing: { sources } } });
    expect(JSON.stringify((await read(id)).sources)).toContain("Changed note 99");
    const { spine } = stored(id);
    spine.sources[2].text = "Changed note 99";
    await invokeAgentTool("upsert_launch", { id, name: "L", metadata: { writing: { spine } } });
    expect(await approveContext(id, ["src_note0001"], "new")).toMatchObject({ context: { approved: ["src_note0001"] } });
    expect(stored(id).sources[2].sensitivity.contextApproval).toMatchObject({ evidence: { note: "new" }, boundTo: { sha256: expect.any(String) } });
  });

  it("can always withdraw: after a change, without a revision, and twice", async () => {
    const id = await launch();
    await approveContext(id);
    await approveOutput(id);
    db.delete(contentItems).where(eq(contentItems.id, mailId)).run();
    const before = withoutApprovals(stored(id));
    const parts = { context: { sourceIds: [...SOURCES, "src_open0001"] }, output: { claimIds: ["clm_private1", "clm_public01"] } };
    expect(await withdraw(id, { ...parts, evidenceRevision: "old" })).toMatchObject({
      changed: true,
      context: { withdrawn: SOURCES, notApproved: ["src_open0001"] },
      output: { withdrawn: ["clm_private1"], notApproved: ["clm_public01"] },
    });
    expect(withoutApprovals(stored(id))).toBe(before);
    expect(JSON.stringify(stored(id))).not.toContain("Approval");
    expect(stored(id).spine.claims.map((claim: Entry) => claim.includeInOutput)).toEqual([false, true]);
    const after = row(id);
    expect(await withdraw(id, parts)).toMatchObject({ changed: false, output: { notApproved: ["clm_private1", "clm_public01"] } });
    expect(row(id)).toEqual(after);
    for (const text of Object.values(SECRET)) expect(JSON.stringify(await read(id))).not.toContain(text);
  });

  it("withdraws in a document that no longer fits the schema", async () => {
    const id = await launch();
    await approveContext(id);
    const metadata = JSON.parse(row(id).metadata!);
    metadata.writing.goal = 7;
    metadata.writing.spine.claims[0].kind = "nonsense";
    db.update(launches).set({ metadata: JSON.stringify(metadata) }).where(eq(launches.id, id)).run();
    expect(await withdraw(id, { context: { sourceIds: SOURCES } })).toMatchObject({ context: { withdrawn: SOURCES } });
    expect(row(id).metadata).not.toContain("contextApproval");
  });

  it("puts approved variants back to draft when an output approval is given or withdrawn, and names posts it can't stop", async () => {
    const id = await launch();
    const early = await draft(id, "Public claim", "clm_public01");
    const earlyItem = await materialize(early.id);
    await approveContext(id);
    expect(await approveOutput(id)).toMatchObject({ writing: { revokedVariantIds: [early.id], postsNotStopped: [] } });
    expect([itemStatus(earlyItem.contentItemId), variantState(early.id)]).toEqual(["draft", "revoked"]);

    const saved = await draft(id, SECRET.claim, "clm_private1");
    const waiting = await materialize(saved.id);
    const queued = await draft(id, `${SECRET.claim}!`, "clm_private1");
    const { contentItemId } = await materialize(queued.id);
    const publishJobId = queue(contentItemId);
    const post = { variantId: queued.id, contentItemId, publishJobId, status: "queued" };
    const answer = await withdraw(id, { output: { claimIds: ["clm_private1"] } });
    expect(answer).toMatchObject({ writing: { revokedVariantIds: [saved.id], postsNotStopped: [post] } });
    expect(answer.message).toContain("not stopped");
    expect([itemStatus(waiting.contentItemId), itemStatus(contentItemId)]).toEqual(["draft", "queued"]);
    // Named again on a repeated call, until it is stopped the way the answer says.
    expect(await withdraw(id, { output: { claimIds: ["clm_private1"] } })).toMatchObject({ changed: false, writing: { postsNotStopped: [post] } });
    await invokeAgentTool("update_publish_job", { jobId: publishJobId, status: "failed" });
    expect(itemStatus(contentItemId)).toBe("failed");
    expect((await withdraw(id, { output: { claimIds: ["clm_private1"] } })).writing.postsNotStopped).toEqual([]);
    const item = getContentItem(contentItemId)!;
    const gate = (status: typeof item.status) => evaluateWritingPublishGate({
      item: { ...item, status }, writing: readContentWriting(item)!, variant: getVariantById(queued.id)!,
    });
    expect(gate(item.status)).toMatchObject({ ok: false, code: "WRITING_APPROVAL_REQUIRED" });
    expect(gate("approved")).toMatchObject({ ok: false, code: "WRITING_ARTIFACT_STALE" });
  });

  it("works on sources of a launch without a schema version", async () => {
    const created = await invokeAgentTool("upsert_launch", { name: "Old", metadata: { writing: { sources: [{ id: "src_note0001", kind: "note", text: SECRET.note, enteredAt: 1, sensitivity: PRIVATE }] } } }) as { id: string };
    expect(await approveContext(created.id, ["src_note0001"])).toMatchObject({ changed: true, writing: { spineHash: null, spineChanged: false } });
    expect(JSON.stringify(await read(created.id))).toContain(SECRET.note);
    const { sources } = stored(created.id);
    await invokeAgentTool("upsert_launch", { id: created.id, name: "Old", metadata: { writing: { sources: [{ ...sources[0], text: "Changed 12" }] } } });
    expect(JSON.stringify(await read(created.id))).not.toContain("Changed 12");
    await withdraw(created.id, { context: { sourceIds: ["src_note0001"] } });
  });

  it("gives a revision that a new process repeats and nobody else can compute", async () => {
    const id = await launch();
    const shown = await read(id);
    const { evidenceRevision } = shown.launch.writing;
    expect(await revision(id)).toBe(evidenceRevision);
    vi.resetModules();
    const fresh = await import("@/lib/writing/evidence-approval");
    expect(fresh.currentEvidenceRevision(id, stored(id))).toBe(evidenceRevision);

    const { evidenceKey, ...known } = stored(id);
    expect(evidenceRevision).not.toBe(fresh.evidenceRevision(id, known, ""));
    expect([sha256(canonicalJson(known)), sha256(JSON.stringify(known))]).not.toContain(evidenceRevision);
    // The same evidence in another launch has another revision, so equal texts can't be recognized.
    const twin = await launch();
    const twinWriting = { ...stored(twin), evidenceKey: undefined };
    expect(fresh.evidenceRevision(twin, twinWriting, evidenceKey)).toBe(evidenceRevision);
    expect(await revision(twin)).not.toBe(evidenceRevision);
    // Sending the right text ends the revision like a wrong one does, so it confirms no guess.
    await invokeAgentTool("upsert_launch", { id, name: "L", metadata: { writing: { sources: known.sources } } });
    expect(await revision(id)).not.toBe(evidenceRevision);
  });

  it("never shows or takes the key behind the revision", async () => {
    const id = await launch("shared", (doc) => { doc.evidenceKey = "a".repeat(64); doc.evidenceRevision = "x"; });
    expect(stored(id)).not.toHaveProperty("evidenceKey");
    expect(stored(id)).not.toHaveProperty("evidenceRevision");
    const shown = await read(id);
    const { evidenceKey } = stored(id);
    expect(evidenceKey).toHaveLength(43);
    await invokeAgentTool("upsert_launch", { id, name: "L", metadata: { writing: { goal: "awareness", evidenceKey: "b".repeat(64) } } });
    expect(stored(id).evidenceKey).toBe(evidenceKey);
    const views = [shown, await approveContext(id), serializeLaunch({ ...row(id), variants: [], goalIds: [] }), await invokeAgentTool("query_launches", {})];
    expect(JSON.stringify(views)).not.toContain(evidenceKey);
  });

  it("shows neither the binding nor the person's words on a claim that is hidden", async () => {
    const id = await launch();
    await approveContext(id);
    const quoting = { ...approval(`Publish "${SECRET.claim}"`) };
    await call({ launchId: id, evidenceRevision: await revision(id), output: { claimIds: ["clm_private1"], approval: quoting } });
    expect((await read(id)).launch.writing.spine.claims[0].outputApproval).toEqual({ ...quoting, givenById: true });
    await withdraw(id, { context: { sourceIds: ["src_note0001"] } });
    const [claim] = (await read(id)).launch.writing.spine.claims;
    expect(claim).toMatchObject({ text: null, redacted: true, outputApproval: { by: "user" } });
    expect(JSON.stringify(await read(id))).not.toContain(SECRET.claim);
    expect(JSON.stringify(await read(id))).not.toContain("boundTo");
  });

  it("opens nothing in another launch, and nothing by a change of scope", async () => {
    const id = await launch("local_only");
    const other = await launch("local_only");
    await approveContext(id, ["src_note0001"]);
    expect(JSON.stringify(await read(other))).not.toContain(SECRET.note);
    await invokeAgentTool("upsert_launch", { id, name: "L", scope: "shared" });
    const shown = JSON.stringify(await read(id));
    expect(shown).toContain(SECRET.note);
    expect(shown).not.toContain(SECRET.url);
    expect(shown).not.toContain(SECRET.mail);
  });

  describe("after an approval by ID was withdrawn or shown", () => {
    const refused = { code: "VALIDATION_ERROR" };

    it("doesn't bring a withdrawn approval back when the claims read before are sent", async () => {
      const id = await launch();
      await approveContext(id);
      await approveOutput(id);
      const { spine } = (await read(id)).launch.writing;
      expect(spine.claims[0].outputApproval).toEqual({ ...approval(), givenById: true });
      await withdraw(id, { output: { claimIds: ["clm_private1"] } });
      const before = row(id);
      const message = { core: "Another core", supporting: [], proofClaimIds: ["clm_public01"] };
      await expect(send(id, { spine: { claims: spine.claims, message } })).rejects.toMatchObject(refused);
      expect(row(id)).toEqual(before);
      await send(id, { spine: { claims: spine.claims.map((claim) => ({ ...claim, includeInOutput: claim.id === "clm_public01" })), message } });
      expect(stored(id).spine.claims[0]).not.toHaveProperty("outputApproval");
      expect(row(id).metadata).not.toContain("givenById");
    });

    it("doesn't take a shown approval for a claim with a new ID", async () => {
      const id = await launch();
      await approveContext(id);
      await approveOutput(id);
      const { claims } = (await read(id)).launch.writing.spine;
      await expect(send(id, { spine: { claims: [...claims, { ...claims[0], id: "clm_another1", text: "Totally other" }] } })).rejects.toMatchObject(refused);
    });

    it("doesn't open anything with the document of the launch route after a withdrawal, or in a copy", async () => {
      const id = await launch();
      await approveContext(id);
      await approveOutput(id);
      const { writing } = serializeLaunch({ ...row(id), variants: [], goalIds: [] }).metadata as { writing: Entry };
      // Sent back unchanged it changes nothing.
      const before = stored(id);
      await send(id, writing);
      expect(stored(id)).toEqual({ ...before, evidenceKey: undefined });

      await withdraw(id, { context: { sourceIds: SOURCES }, output: { claimIds: ["clm_private1"] } });
      await expect(send(id, writing)).rejects.toMatchObject(refused);
      await send(id, { sources: writing.sources });
      await expect(invokeAgentTool("upsert_launch", { name: "Copy", metadata: { writing } })).rejects.toMatchObject(refused);
      const copy = await invokeAgentTool("upsert_launch", { name: "Copy", metadata: { writing: { schemaVersion: 1, sources: writing.sources } } }) as { id: Id };
      for (const launchId of [id, copy.id]) {
        expect(row(launchId).metadata).not.toContain("contextApproval");
        for (const text of Object.values(SECRET)) expect(JSON.stringify(await read(launchId))).not.toContain(text);
      }
    });

    it("holds in a launch without a schema version too", async () => {
      const { spine, sources } = writingDoc(mailId);
      const { id } = await invokeAgentTool("upsert_launch", { name: "Old", metadata: { writing: { sources, spine } } }) as { id: Id };
      await approveContext(id);
      await approveOutput(id);
      const given = stored(id);
      const shown = (await read(id)).launch.writing.spine as unknown as Entry;
      await send(id, { spine: shown });
      expect(stored(id).spine.claims).toEqual(given.spine.claims);
      const approvals = (spineSources: Entry[]) => spineSources.map((source) => (source.sensitivity as Entry).contextApproval);
      expect(approvals(stored(id).spine.sources)).toEqual(approvals(given.spine.sources));
      expect(approvals(given.spine.sources).slice(0, 3)).toMatchObject([{ boundTo: {} }, { boundTo: {} }, { boundTo: {} }]);
      await withdraw(id, { context: { sourceIds: SOURCES }, output: { claimIds: ["clm_private1"] } });
      for (const sent of [shown, given.spine]) {
        await send(id, { spine: sent });
        expect(JSON.stringify(stored(id).spine)).not.toContain("outputApproval");
        for (const text of [SECRET.url, SECRET.note, SECRET.claim]) expect(JSON.stringify((await read(id)).launch.writing.spine)).not.toContain(text);
      }
      // Here too, a text for a hidden claim ends its approval, right or wrong.
      for (const text of [SECRET.claim, "A wrong guess"]) {
        const old = await invokeAgentTool("upsert_launch", { name: "Old", metadata: { writing: { sources, spine } } }) as { id: Id };
        await approveContext(old.id);
        await approveOutput(old.id);
        await withdraw(old.id, { context: { sourceIds: ["src_note0001"] } });
        const hidden = (await read(old.id)).launch.writing.spine;
        expect(hidden.claims[0]).toMatchObject({ text: null });
        const { redacted: _redacted, ...claim } = hidden.claims[0];
        await send(old.id, { spine: { ...hidden, claims: [{ ...claim, text }, hidden.claims[1]] } });
        expect(stored(old.id).spine.claims[0]).not.toHaveProperty("outputApproval");
      }
    });

    it("keeps the stored approval of a hidden claim that is sent back as shown, and ends it with any text", async () => {
      const id = await launch();
      await approveContext(id);
      await approveOutput(id);
      await withdraw(id, { context: { sourceIds: ["src_note0001"] } });
      const { claims } = (await read(id)).launch.writing.spine;
      expect(claims[0]).toMatchObject({ text: null, outputApproval: { givenById: true } });
      expect(JSON.stringify(claims[0])).not.toContain(NOTE);
      const before = stored(id).spine;
      await send(id, { spine: { claims } });
      expect(stored(id).spine).toEqual(before);

      // The right text and a wrong one get the same answer.
      const answers = [];
      for (const text of [SECRET.claim, "A wrong guess"]) {
        const [hidden, open] = claims;
        const { outputApproval: _shown, ...unsaid } = hidden;
        for (const claim of [{ ...hidden, text }, { ...unsaid, text }]) {
          answers.push(await send(id, { spine: { claims: [claim, open] } }).catch((error) => [error.code, error.message, error.details]));
        }
      }
      expect((answers[0] as unknown[])[0]).toBe("VALIDATION_ERROR");
      for (const answer of answers) expect(answer).toEqual(answers[0]);
      expect(stored(id).spine).toEqual(before);
      for (const text of [SECRET.claim, "A wrong guess"]) {
        const ended = await launch();
        await approveContext(ended);
        await approveOutput(ended);
        await withdraw(ended, { context: { sourceIds: ["src_note0001"] } });
        const shown = (await read(ended)).launch.writing.spine.claims;
        await send(ended, { spine: { claims: [{ ...shown[0], text, includeInOutput: false }, shown[1]] } });
        expect(stored(ended).spine.claims[0]).not.toHaveProperty("outputApproval");
      }
    });

    describe.each([["never approved", false], ["after a withdrawal", true]])("a hidden claim without its text, %s", (_name, withdrawn) => {
      async function hiddenClaim() {
        const id = await launch();
        if (withdrawn) {
          await approveContext(id);
          await approveOutput(id);
          await withdraw(id, { context: { sourceIds: SOURCES }, output: { claimIds: ["clm_private1"] } });
        }
        const [hidden, open] = (await read(id)).launch.writing.spine.claims;
        expect(hidden).toMatchObject({ text: null, includeInOutput: false });
        const { text: _null, ...noText } = hidden;
        return { id, open, forms: { "text null": hidden, "no text": noText } as Record<string, Entry> };
      }

      describe.each(["text null", "no text"])("%s", (form) => {
        it.each<[string, Entry]>([
          ["public and in the output", { sensitivity: "public", includeInOutput: true }],
          ["public", { sensitivity: "public" }],
          ["in the output with an approval", { includeInOutput: true, outputApproval: approval() }],
          ["an approval", { outputApproval: approval() }],
          ["in the output", { includeInOutput: true }],
          ["another kind", { kind: "quote" }],
          ["another field", { verbatimRequired: true }],
          ["a visible source", { sourceId: "src_open0001" }],
        ])("is refused with a change: %s", async (_change, change) => {
          const { id, open, forms } = await hiddenClaim();
          const before = row(id);
          await expect(send(id, { spine: { claims: [{ ...forms[form], ...change }, open] } })).rejects.toMatchObject({
            ...refused, details: { reason: "claim_text_hidden", details: { claimId: "clm_private1" } },
          });
          expect(row(id)).toEqual(before);
        });

        it("is the stored claim without a change", async () => {
          const { id, open, forms } = await hiddenClaim();
          const kept = stored(id).spine;
          await send(id, { spine: { claims: [forms[form], open] } });
          expect(stored(id).spine).toEqual(kept);
        });
      });
    });

    it("can take a hidden claim out of the output without its text", async () => {
      const id = await launch();
      await approveContext(id);
      await approveOutput(id);
      await withdraw(id, { context: { sourceIds: ["src_note0001"] } });
      const [hidden, open] = (await read(id)).launch.writing.spine.claims;
      expect(hidden).toMatchObject({ text: null, includeInOutput: true });
      await send(id, { spine: { claims: [{ ...hidden, includeInOutput: false }, open] } });
      expect(stored(id).spine.claims[0]).toMatchObject({ text: SECRET.claim, includeInOutput: false });
    });

    it("keeps the source private when a hidden claim comes without its text in the call that names it public", async () => {
      const id = await launch("shared", (doc) => {
        (doc.spine as { claims: Entry[] }).claims[0].sourceId = "src_url00001";
      });
      const { spine } = (await read(id)).launch.writing as unknown as { spine: { sources: Entry[]; claims: Entry[] } };
      const sources = spine.sources.map((source) => (source.id === "src_url00001" ? { ...source, sensitivity: { level: "public", reason: "public_default" } } : source));
      const answer = await send(id, { spine: { sources: sources.filter((source) => source.id !== "src_note0001"), claims: spine.claims } }) as { message: string };
      expect(answer.message).toContain("These sources stay private: src_url00001.");
      expect(JSON.stringify(await read(id))).not.toContain(SECRET.claim);
    });
  });

  describe("sources sent back as they were read", () => {
    it("keeps the approval of an email, and doesn't store its body", async () => {
      const id = await launch();
      await approveContext(id);
      const shown = await read(id);
      expect(shown.sources[0].body).toBe(SECRET.mail);
      const before = stored(id);
      await send(id, { spine: { sources: (shown.launch.writing.spine as unknown as { sources: Entry[] }).sources } });
      await send(id, { sources: asRead(shown.sources) });
      expect(stored(id)).toEqual({ ...before, evidenceKey: undefined });
      expect((await read(id)).sources.map((source) => source.redacted)).not.toContain(true);
    });

    it("leaves an entry that already holds a body as it is, and can approve it", async () => {
      const id = await launch();
      const metadata = JSON.parse(row(id).metadata!);
      // Only one of the two copies was sent back with it. They still count as the same source.
      metadata.writing.spine.sources[0].body = SECRET.mail;
      metadata.writing.spine.hash = computeSpineHash(metadata.writing.spine);
      db.update(launches).set({ metadata: JSON.stringify(metadata) }).where(eq(launches.id, id)).run();
      const { hash } = stored(id).spine;
      expect(await approveContext(id)).toMatchObject({ context: { approved: SOURCES } });
      await send(id, { spine: { sources: ((await read(id)).launch.writing.spine as unknown as { sources: Entry[] }).sources } });
      expect(stored(id).spine.hash).toBe(hash);
      expect(stored(id).spine.sources[0]).toMatchObject({ body: SECRET.mail, sensitivity: { contextApproval: { boundTo: {} } } });
    });

    it("can approve a hidden email with a title, and a spine that was made from the hidden view", async () => {
      const titled = (doc: Entry) => { for (const list of [doc.sources, (doc.spine as Entry).sources] as Entry[][]) list[0].title = "Entry title 9"; };
      const id = await launch("shared", titled);
      const before = stored(id);
      const hidden = asRead((await read(id)).sources);
      await send(id, { sources: hidden });
      expect(stored(id).sources).toEqual(before.sources);
      expect(await approveContext(id)).toMatchObject({ context: { approved: SOURCES } });

      const late = await launch("shared", (doc) => { titled(doc); delete doc.spine; });
      const shown = await read(late);
      expect(JSON.stringify(shown)).not.toContain("Entry title 9");
      const { spine } = writingDoc(mailId) as { spine: Entry };
      await send(late, { spine: { ...spine, sources: shown.sources.filter((source) => source.id !== "src_note0001"), claims: (spine.claims as Entry[]).slice(1) } });
      expect(stored(late).spine.sources[0].title).toBe("Entry title 9");
      expect(stored(late).spine.sources[1].excerpt).toBe(SECRET.url);
      expect(JSON.stringify(await read(late))).not.toMatch(/Entry title 9|Hidden excerpt/);
      expect(await approveContext(late, ["src_mail0001", "src_url00001"])).toMatchObject({ context: { approved: ["src_mail0001", "src_url00001"] } });
    });

    it.each(["sources", "spine"])("refuses a source whose copy in %s lacks its text until the complete entry is sent again", async (list) => {
      const id = await launch();
      const metadata = JSON.parse(row(id).metadata!);
      const complete = { ...metadata.writing.sources[1] };
      // Versions up to 0.2.45 lost the text of the copy that was sent back.
      delete (list === "sources" ? metadata.writing.sources : metadata.writing.spine.sources)[1].excerpt;
      db.update(launches).set({ metadata: JSON.stringify(metadata) }).where(eq(launches.id, id)).run();
      await expect(approveContext(id, ["src_url00001"])).rejects.toMatchObject({
        message: expect.stringContaining("only after its complete entry"), details: { reason: "source_copies_differ" },
      });
      const { sources, spine } = stored(id);
      const repaired = (entries: Entry[]) => entries.map((source) => (source.id === "src_url00001" ? complete : source));
      await send(id, { sources: repaired(sources), spine: { sources: repaired(spine.sources) } });
      expect(await approveContext(id, ["src_url00001"])).toMatchObject({ context: { approved: ["src_url00001"] } });
    });

    it("carries an approval by ID to a spine that is stored later, only while the text is the same", async () => {
      const noSpine = (doc: Entry) => { delete doc.spine; };
      const { spine } = writingDoc(mailId) as { spine: Entry };

      const id = await launch("shared", noSpine);
      await approveContext(id);
      await send(id, { spine: { ...spine, sources: (await read(id)).sources } });
      expect(stored(id).spine.sources.map((source: Entry) => source.sensitivity)).toEqual(stored(id).sources.map((source: Entry) => source.sensitivity));
      expect(await approveOutput(id)).toMatchObject({ output: { approved: ["clm_private1"] } });

      const other = await launch("shared", noSpine);
      await approveContext(other);
      const changed = (await read(other)).sources.map((source) => (source.id === "src_note0001" ? { ...source, text: "Other note" } : source));
      await send(other, { spine: { ...spine, sources: changed } });
      expect(stored(other).spine.sources.map((source: Entry) => "contextApproval" in (source.sensitivity as Entry))).toEqual([true, true, false, false]);

      const withdrawn = await launch("shared", noSpine);
      await approveContext(withdrawn);
      const shown = (await read(withdrawn)).sources;
      await withdraw(withdrawn, { context: { sourceIds: SOURCES } });
      await send(withdrawn, { spine: { ...spine, sources: shown } });
      expect(row(withdrawn).metadata).not.toContain("contextApproval");

      // An approval that came through upsert_launch isn't carried, as before.
      const older = await launch("shared", (doc) => { noSpine(doc); (doc.sources as Entry[])[2].sensitivity = { ...PRIVATE, contextApproval: approval() }; });
      await send(older, { spine: { ...spine, sources: (await read(older)).sources.filter((source) => !source.redacted), claims: [] , message: { core: "Core", supporting: [], proofClaimIds: [] } } });
      expect(JSON.stringify(stored(older).spine)).not.toContain("contextApproval");
    });
  });

  it("ends the revision when a brief is sent, right or wrong", async () => {
    const withBrief = async () => {
      const id = await launch("local_only", (doc) => { (doc.sources as Entry[]).push({ id: "src_brief001", kind: "brief", launchId: "self", sensitivity: PRIVATE }); });
      const { sources } = stored(id);
      sources[4].launchId = id;
      await send(id, { sources }, { brief: "Brief one" });
      return id;
    };
    for (const brief of ["Brief one", "Brief two"]) {
      const id = await withBrief();
      const before = await revision(id);
      await invokeAgentTool("upsert_launch", { id, name: "L", brief });
      expect(await revision(id)).not.toBe(before);
    }
    // Another launch's brief: a new text and a write that changes nothing both give a new revision.
    const [id, other] = [await withBrief(), await withBrief()];
    const { sources } = stored(id);
    sources[4].launchId = other;
    await send(id, { sources });
    const now = row(other).updatedAt;
    const before = await revision(id);
    expect(await revision(id)).toBe(before);
    db.update(launches).set({ brief: "Brief two", updatedAt: now }).where(eq(launches.id, other)).run();
    const changed = await revision(id);
    expect(changed).not.toBe(before);
    db.update(launches).set({ brief: "Brief two", updatedAt: now + 1 }).where(eq(launches.id, other)).run();
    expect(await revision(id)).not.toBe(changed);
  });

  it.each(["publishing", "scheduled", "queued"] as const)("names a post that is %s without a publish job, and says that it can't be stopped here", async (status) => {
    const id = await launch();
    await approveContext(id);
    await approveOutput(id);
    const saved = await draft(id, SECRET.claim, "clm_private1");
    const { contentItemId } = await materialize(saved.id);
    db.update(contentItems).set({ status }).where(eq(contentItems.id, contentItemId)).run();
    const answer = await withdraw(id, { output: { claimIds: ["clm_private1"] } });
    expect(answer.writing.postsNotStopped).toEqual([{ variantId: saved.id, contentItemId, publishJobId: null, status }]);
    expect(answer.message).toContain("can't be stopped here");
    expect(answer.message).not.toContain("update_publish_job");
  });

  it("says that replacing an older approval changes the spine hash once", async () => {
    const id = await launch("shared", (doc) => { ((doc.spine as Entry).sources as Entry[])[2].sensitivity = { ...PRIVATE, contextApproval: approval("old") }; });
    const saved = await draft(id, "Public claim", "clm_public01");
    await materialize(saved.id);
    const first = await approveContext(id);
    expect(first).toMatchObject({ writing: { spineChanged: true, revokedVariantIds: [saved.id] } });
    expect(first.message).toContain("The spine hash changed");
    const second = await withdraw(id, { context: { sourceIds: SOURCES } });
    expect(second).toMatchObject({ changed: true, writing: { spineChanged: false } });
    expect(second.message).toBe("Withdrew the approvals.");
  });

  it("keeps an approval to publish a claim when only its source changes", async () => {
    const id = await launch();
    await approveContext(id);
    await approveOutput(id);
    const { sources } = stored(id).spine;
    sources[2].text = "Another note";
    await send(id, { spine: { sources } });
    expect(stored(id).spine.sources[2].sensitivity).not.toHaveProperty("contextApproval");
    expect(stored(id).spine.claims[0]).toMatchObject({ includeInOutput: true, outputApproval: { boundTo: {} } });
  });
});
