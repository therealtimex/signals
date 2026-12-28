// #551: a message uses the few facts that matter, not everything that was found.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { browserConnections, contentItems, platformTargets } from "@/lib/db/schema";
import { createContentItem } from "@/lib/db/queries/content";
import { getLaunchById } from "@/lib/db/queries/launches";
import { getVariantById } from "@/lib/db/queries/variants";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { holdsText } from "@/lib/writing/fact-use";
import { WRITING_SURFACE_CAPABILITIES } from "@/lib/writing/capabilities";
import type { SurfaceId } from "@/lib/writing/surfaces";
import { resetCoreTables } from "@/test/db";

type Entry = Record<string, unknown>;
const SKILL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../.claude/skills/signals-writing");
const helper = createRequire(import.meta.url)(path.join(SKILL_DIR, "scripts/writing-cli.cjs")) as {
  measure(surface: string, input: { texts: string[] }): { units: Entry; hard: Entry };
  holdsText(within: string, text: string): boolean;
  deriveClaims(spine: Entry, claimMap: Entry[], judged?: Entry): Entry & { missing: string[] };
  deriveVerdict(audit: Entry, spine: Entry): string;
  precheck(variant: Entry, spine: Entry): { ok: boolean; problems: { reason: string }[] };
};

/** Later skill versions need a bound Personality, which these tests don't look at. */
const UNBOUND = "1.0.0";
const PUBLIC = { level: "public", reason: "public_default" };
const PRIVATE = { level: "private", reason: "user_marked" };
const NEWS = "Example Robotics raised $12 million led by Sample Ventures. It has 340 customers. It runs on Samplecloud. It is hiring its first ten engineers.";
const PROOF = "Runs on the developer's machine.";
const source = (id: string, text: string, sensitivity: Entry = PUBLIC) => ({ id, kind: "note", text, enteredAt: 10, sensitivity });
const HIDDEN = { id: "src_hidden1", kind: "url", url: "https://example.test/a", title: "T", retrievedAt: 5, excerpt: "Hidden excerpt", sensitivity: PRIVATE };
const claim = (id: string, text: string, sourceId = "src_news01", over: Entry = {}) =>
  ({ id, kind: "fact", text, sourceId, verbatimRequired: false, sensitivity: "public", includeInOutput: true, ...over });

/** Everything that was found: buyer news and one proven capability of the seller. */
const SOURCES = [source("src_news01", NEWS), source("src_proof01", PROOF)];
const CLAIMS = [
  claim("clm_funding1", "raised $12 million"),
  claim("clm_investor", "led by Sample Ventures"),
  claim("clm_customer", "340 customers"),
  claim("clm_platform", "runs on Samplecloud"),
  claim("clm_hiring01", "hiring its first ten engineers"),
  claim("clm_proof001", PROOF, "src_proof01", { locator: "offering:engineering-workflow#proof[0]" }),
];
const NEEDED = {
  core: "The hiring start is a good moment to ask how new engineers get set up.", supporting: [],
  proofClaimIds: ["clm_hiring01"],
  selection: [{ claimId: "clm_hiring01", reason: "The question is about their first engineers." }],
};
const SHORT = "You're hiring your first ten engineers. How will they get set up?";
const RECAP = "Congrats on raising $12 million, led by Sample Ventures! With 340 customers, running on Samplecloud and hiring your first ten engineers, you'll love that ours runs on the developer's machine.";

async function launch(message: Entry, sources: Entry[] = SOURCES, claims: Entry[] = CLAIMS): Promise<string> {
  return (await invokeAgentTool("upsert_launch", {
    name: "Example Robotics",
    metadata: { writing: {
      schemaVersion: 1, goal: "replies", surfaces: [{ platform: "x", surface: "x/post", targetId: "target-x" }], sources,
      spine: { schemaVersion: 1, id: "spn_facts001", launchId: "placeholder", goal: "replies", audience: { nicheIds: [] }, sources, claims, message, extractedBy: { at: 10 }, hash: "replaced" },
      voiceProfile: null, voicePrecedence: "voice_first", approvalPolicy: "explicit",
      runs: [{ workflowRunId: "run-1", mode: "draft", startedAt: 10 }],
    } },
  }) as { id: string }).id;
}

const storedSpine = (id: string) => JSON.parse(getLaunchById(id)!.metadata ?? "{}").writing.spine as Entry & { hash: string; message: Entry };
type Context = { launch: { writing: { spine: Entry & { hash: string; sources: Entry[]; claims: Entry[]; message: Entry & { selection: Entry[] } } } }; variants: Array<{ id: string; facts: Entry | null; approvalState?: string }> };
const read = (id: string) => invokeAgentTool("get_writing_context", { launchId: id }) as Promise<Context>;
const sendSpine = (id: string, spine: Entry) => invokeAgentTool("upsert_launch", { id, name: "Example Robotics", metadata: { writing: { spine } } });

function draft(launchId: string, texts: string[], claimIds: string[], surface = "x/post", formulaId = `${surface}/data-point@1`) {
  const spine = storedSpine(launchId);
  const platform = surface.split("/")[0];
  const claimMap = claimIds.map((claimId) => ({ claimId, present: true, unit: 0, verbatim: false }));
  const { units, hard } = helper.measure(surface, { texts });
  const audit: Entry = {
    schemaVersion: 1, auditedAt: 20, auditor: { kind: "agent", skillVersion: UNBOUND }, overlay: { id: `overlay:${platform}`, version: 1 }, core: { version: 1 },
    findings: [], claims: helper.deriveClaims(spine, claimMap), hard, voice: { status: "none", skipped: [] }, heuristics: { applied: [], conflicts: [], skippedForVoice: [] },
  };
  audit.verdict = helper.deriveVerdict(audit, spine);
  return {
    launchId, body: texts[0],
    generationMetadata: { schemaVersion: 1, kind: "signals-writing", mode: "draft", model: "m", skill: { name: "signals-writing", version: UNBOUND }, agent: { workflowRunId: "run-1" }, requestHash: `r-${surface}-${texts[0]}`, generatedAt: 20 },
    metadata: { writing: {
      schemaVersion: 1, platform, surface, targetId: `target-${platform}`, goal: "replies", formulaId, overlay: { id: `overlay:${platform}`, version: 1 }, core: { version: 1 },
      voiceProfile: null, voicePrecedence: "voice_first", spine: { id: spine.id, hash: spine.hash }, units, claimMap, audit, lineage: { sourceIds: ["src_news01"] },
    } },
  };
}
const save = async (input: ReturnType<typeof draft>) => (await invokeAgentTool("upsert_variant", input) as { id: string }).id;
const factsOf = async (launchId: string, variantId: string) => (await read(launchId)).variants.find((variant) => variant.id === variantId)!.facts;
const approve = (variantId: string) => invokeAgentTool("materialize_variant", {
  variantId, approval: { by: "user", at: 100, evidence: { kind: "thread_message", workspaceSlug: "w", threadSlug: "t", note: "yes" } },
});
const approvalOf = (variantId: string) => JSON.parse(getVariantById(variantId)!.metadata ?? "{}").writing.approval.state;

describe("needed facts and their reasons (#551)", () => {
  beforeEach(() => {
    resetCoreTables();
    db.insert(browserConnections).values({ id: "connection-1", sessionName: "facts-test", kind: "dedicated", status: "active" }).run();
    for (const platform of ["x", "linkedin", "facebook"] as const) {
      db.insert(platformTargets).values({ id: `target-${platform}`, connectionId: "connection-1", platform, kind: "profile", name: platform, capabilities: "[]", status: "active" }).run();
    }
  });

  it("gives a short message a clean audit without the funding, investors, customers, platform or product", async () => {
    const id = await launch(NEEDED);
    const short = draft(id, [SHORT], ["clm_hiring01"]);
    expect(short.metadata.writing.audit).toMatchObject({ verdict: "pass", findings: [], claims: { altered: [], missing: [], invented: [], privateIncluded: [] } });
    expect(helper.precheck(short, storedSpine(id))).toEqual({ ok: true, problems: [] });
    expect(await factsOf(id, await save(short))).toEqual({
      needed: [{ claimId: "clm_hiring01", text: "hiring its first ten engineers", reason: "The question is about their first engineers.", use: "used" }],
      alsoUsed: [], sellerProof: [],
    });
  });

  it("shows a recap as facts that the message doesn't need, and gives it no better audit", async () => {
    const id = await launch(NEEDED);
    const recap = draft(id, [RECAP], CLAIMS.map((entry) => entry.id));
    const short = draft(id, [SHORT], ["clm_hiring01"]);
    expect(recap.metadata.writing.audit.verdict).toBe(short.metadata.writing.audit.verdict);
    const facts = await factsOf(id, await save(recap)) as { needed: Entry[]; alsoUsed: Entry[]; sellerProof: Entry[] };
    expect(facts.needed.map((fact) => fact.claimId)).toEqual(["clm_hiring01"]);
    expect(facts.alsoUsed.map((fact) => fact.claimId)).toEqual(["clm_funding1", "clm_investor", "clm_customer", "clm_platform", "clm_proof001"]);
    // This launch has no offering, so nothing vouches for the proof.
    expect(facts.sellerProof).toEqual([{ claimId: "clm_proof001", text: PROOF, inOffering: false }]);
  });

  it("takes a plain question that needs no fact on every surface that needs no composed run", async () => {
    const id = await launch({ core: "How do you get new engineers set up?", supporting: [], proofClaimIds: [] });
    const surfaces = (Object.keys(WRITING_SURFACE_CAPABILITIES) as SurfaceId[]).filter((surface) => WRITING_SURFACE_CAPABILITIES[surface].draft === "supported" && WRITING_SURFACE_CAPABILITIES[surface].mandate !== "assist_only");
    expect(surfaces).toEqual(["x/post", "x/thread", "linkedin/post", "linkedin/quote", "facebook/post"]);
    const formulas = { "x/post": "one-liner-contrarian", "x/thread": "curiosity-gap-opener", "linkedin/post": "curiosity-gap", "facebook/post": "genuine-question" } as Record<SurfaceId, string>;
    // A repost needs the reposted post, too: src/lib/writing/linkedin-repost.test.ts.
    for (const surface of surfaces.filter((entry) => entry !== "linkedin/quote")) {
      const formulaId = `${surface}/${formulas[surface]}@1`;
      expect(readFileSync(path.join(SKILL_DIR, `overlays/${surface.split("/")[0]}.md`), "utf8")).toContain(`"id":"${formulaId}"`);
      const texts = surface === "x/thread" ? ["How do you get new engineers set up?", "And who helps them?"] : [`How do you get new engineers set up? ${surface}`];
      const question = draft(id, texts, [], surface, formulaId);
      expect({ surface, ...helper.precheck(question, storedSpine(id)) }).toEqual({ surface, ok: true, problems: [] });
      expect(question.metadata.writing.audit).toMatchObject({ verdict: "pass", claims: { missing: [] } });
      expect(await factsOf(id, await save(question))).toEqual({ needed: [], alsoUsed: [], sellerProof: [] });
    }
  });

  it("keeps the approval when the spine is sent back as it was read, and ends it with another reason", async () => {
    const id = await launch(NEEDED);
    const variantId = await save(draft(id, [SHORT], ["clm_hiring01"]));
    await approve(variantId);
    const { spine } = (await read(id)).launch.writing;
    await sendSpine(id, spine);
    expect(storedSpine(id).hash).toBe(spine.hash);
    expect(approvalOf(variantId)).toBe("approved");
    await sendSpine(id, { ...spine, message: { ...spine.message, selection: [{ claimId: "clm_hiring01", reason: "Better words." }] } });
    expect(storedSpine(id).hash).not.toBe(spine.hash);
    expect(approvalOf(variantId)).toBe("revoked");
    expect(await factsOf(id, variantId)).toBeNull();
  });

  it("hides the reason for a hidden claim, and keeps it when the view is sent back", async () => {
    const reason = "They said it in SECRETWORD.";
    const sources = [...SOURCES, HIDDEN];
    const claims = [...CLAIMS, claim("clm_hidden01", "Hidden text", "src_hidden1", { sensitivity: "private", includeInOutput: false })];
    const selection = [...NEEDED.selection, { claimId: "clm_hidden01", reason }, { sourceId: "src_hidden1", reason }];
    const id = await launch({ ...NEEDED, proofClaimIds: ["clm_hiring01", "clm_hidden01"], selection }, sources, claims);
    const variantId = await save(draft(id, [SHORT], ["clm_hiring01"]));
    const context = await read(id);
    expect(JSON.stringify(context)).not.toContain("SECRETWORD");
    expect(context.variants[0].facts).toMatchObject({ needed: [{ use: "used" }, { claimId: "clm_hidden01", text: null, reason: null, use: "not_approved" }] });

    const { spine } = context.launch.writing;
    expect(spine.message.selection.slice(1)).toEqual([{ claimId: "clm_hidden01", redacted: true }, { sourceId: "src_hidden1", redacted: true }]);
    await sendSpine(id, spine);
    expect(storedSpine(id).message.selection).toEqual(selection);
    expect(storedSpine(id).hash).toBe(spine.hash);
    expect(await factsOf(id, variantId)).not.toBeNull();

    // A caller that omits the selection leaves it as it is.
    const { selection: _selection, ...message } = spine.message;
    await sendSpine(id, { ...spine, message });
    expect(storedSpine(id).message.selection).toEqual(selection);
  });

  it("leaves out every reason while a niche of the launch is hidden, and keeps them when the view is sent back", async () => {
    const niche = await invokeAgentTool("upsert_niche", { name: "Private niche", scope: "local_only" }) as { id: string };
    const id = await launch({ ...NEEDED, selection: [...NEEDED.selection, { sourceId: "src_news01", reason: "SECRETWORD" }] });
    const variantId = await save(draft(id, [SHORT], ["clm_hiring01"]));
    expect(JSON.stringify(await read(id))).toContain("SECRETWORD");
    await invokeAgentTool("upsert_launch", { id, name: "Example Robotics", audienceSpec: { nicheIds: [niche.id] } });
    const before = storedSpine(id);
    const context = await read(id);
    expect(context.launch.writing.spine.message.selection).toEqual([{ claimId: "clm_hiring01", redacted: true }, { sourceId: "src_news01", redacted: true }]);
    expect(context.variants.find((variant) => variant.id === variantId)?.facts).toMatchObject({ needed: [{ claimId: "clm_hiring01", text: "hiring its first ten engineers", reason: null }] });
    await sendSpine(id, context.launch.writing.spine);
    expect(storedSpine(id)).toEqual(before);
    expect(JSON.stringify(await invokeAgentTool("get_writing_context", { launchId: id, includeLocalOnly: true }))).toContain("SECRETWORD");
  });

  const secretReason = { ...NEEDED, selection: [...NEEDED.selection, { sourceId: "src_hidden1", reason: "SECRETWORD" }] };
  const openContext = async (id: string, sourceIds: string[]) => invokeAgentTool("approve_launch_evidence", {
    launchId: id, evidenceRevision: ((await read(id)).launch.writing as unknown as { evidenceRevision: string }).evidenceRevision,
    context: { sourceIds, approval: { by: "user", at: 100, evidence: { kind: "thread_message", workspaceSlug: "w", threadSlug: "t", note: "yes" } } },
  });

  it("does not open a hidden reason by making its source public, with or without the selection", async () => {
    // The same text, so that only the source's level changes.
    for (const excerpt of ["Hidden excerpt", "Replaced"]) for (const omit of [false, true]) {
      const id = await launch(secretReason, [...SOURCES, HIDDEN]);
      const { spine } = (await read(id)).launch.writing;
      const sources = spine.sources.map((entry) => entry.id === "src_hidden1" ? { ...HIDDEN, excerpt, sensitivity: PUBLIC } : entry);
      const { selection, ...message } = spine.message;
      const send = (next: Entry) => invokeAgentTool("upsert_launch", { id, name: "Example Robotics", metadata: { writing: { sources, spine: { ...spine, sources, message: next } } } });
      // Without the texts that were written with it, the source stays private.
      await send(omit ? message : { ...message, selection });
      expect(JSON.stringify(await read(id))).not.toMatch(new RegExp(`${excerpt}|SECRETWORD`));
      // As for any private source, its reason goes when it gets another text.
      expect(JSON.stringify(storedSpine(id).message).includes("SECRETWORD")).toBe(excerpt === HIDDEN.excerpt);
      // With them it opens, and the reasons that came with the call are the only ones.
      await send(structuredClone(NEEDED));
      const after = await read(id);
      expect(JSON.stringify(after)).toContain(excerpt);
      expect(JSON.stringify(after)).not.toContain("SECRETWORD");
      expect(after.launch.writing.spine.message.selection).toEqual(NEEDED.selection);
    }
  });

  it("drops the reason for a hidden source when another private page takes its place", async () => {
    for (const other of [{ url: "https://example.test/b", excerpt: "Other page" }, { excerpt: "Other text" }]) {
      const id = await launch(secretReason, [...SOURCES, HIDDEN]);
      const { spine } = (await read(id)).launch.writing;
      const sources = spine.sources.map((entry) => entry.id === "src_hidden1" ? { ...HIDDEN, ...other } : entry);
      await invokeAgentTool("upsert_launch", { id, name: "Example Robotics", metadata: { writing: { sources, spine: { ...spine, sources } } } });
      await openContext(id, ["src_hidden1"]);
      const after = JSON.stringify(await read(id));
      expect(after).toContain(other.excerpt);
      expect(after).not.toContain("SECRETWORD");
    }
  });

  it("drops the reason for a hidden claim that is moved to another private source", async () => {
    const second = { ...HIDDEN, id: "src_hidden2", url: "https://example.test/b", excerpt: "Second page" };
    const hiddenClaim = claim("clm_hidden01", "Hidden text", "src_hidden1", { sensitivity: "private", includeInOutput: false });
    const id = await launch({ ...NEEDED, selection: [{ claimId: "clm_hidden01", reason: "SECRETWORD" }] }, [...SOURCES, HIDDEN, second], [...CLAIMS, hiddenClaim]);
    const { spine } = (await read(id)).launch.writing;
    const claims = spine.claims.map((entry) => entry.id === "clm_hidden01" ? { ...hiddenClaim, text: "My own text", sourceId: "src_hidden2" } : entry);
    await sendSpine(id, { ...spine, claims });
    await openContext(id, ["src_hidden2"]);
    const after = JSON.stringify(await read(id));
    expect(after).toContain("My own text");
    expect(after).not.toContain("SECRETWORD");
  });

  it("shows the reason again once the user approves the same source", async () => {
    const id = await launch(secretReason, [...SOURCES, HIDDEN]);
    await sendSpine(id, (await read(id)).launch.writing.spine);
    await openContext(id, ["src_hidden1"]);
    expect(JSON.stringify(await read(id))).toContain("SECRETWORD");
  });

  it("keeps and hides reasons in a launch of the older format too", async () => {
    const spine = { id: "spn_old00001", hash: "old", sources: [HIDDEN], claims: [], message: { core: "Core", selection: [{ sourceId: "src_hidden1", reason: "SECRETWORD" }] } };
    const { id } = await invokeAgentTool("upsert_launch", { name: "Old", metadata: { writing: { spine } } }) as { id: string };
    const shown = (await read(id)).launch.writing.spine;
    expect(shown.message.selection).toEqual([{ sourceId: "src_hidden1", redacted: true }]);
    await sendSpine(id, { ...shown, sources: [HIDDEN] });
    expect(storedSpine(id).message.selection).toEqual(spine.message.selection);
    await sendSpine(id, { ...shown, sources: [{ ...HIDDEN, url: "https://example.test/b" }] });
    expect(storedSpine(id).message.selection).toEqual([]);
  });

  it("keeps the reason for a hidden claim hidden in a launch of the older format when the claim is moved to another private source", async () => {
    const page = (sourceId: string) => ({ ...HIDDEN, id: sourceId, url: `https://example.test/${sourceId}`, excerpt: `Page ${sourceId}` });
    const spine = {
      id: "spn_old00001", hash: "old", sources: [page("src_first001"), page("src_second01")],
      claims: [{ id: "clm_moved001", kind: "fact", text: "Hidden", sourceId: "src_first001", sensitivity: "private", includeInOutput: false }],
      message: { core: "Core", selection: [{ claimId: "clm_moved001", reason: "SECRETWORD" }] },
    };
    const { id } = await invokeAgentTool("upsert_launch", { name: "Old", metadata: { writing: { spine } } }) as { id: string };
    const view = (await read(id)).launch.writing.spine;
    await sendSpine(id, { ...view, claims: [{ ...view.claims[0], sourceId: "src_second01" }] });
    await openContext(id, ["src_second01"]);
    const after = await read(id);
    // The approval opened the second source, so a reason that had moved with the claim would show.
    expect(after.launch.writing.spine.sources.map((entry) => entry.redacted)).toEqual([true, undefined]);
    expect(JSON.stringify(after)).not.toContain("SECRETWORD");
  });

  it.each(["shared", "local_only"] as const)("keeps every hidden reason when the view of a %s launch of the older format is sent back", async (scope) => {
    const item = createContentItem({ body: "Sent mail", contentType: "email", status: "published", origin: "authored" } as Parameters<typeof createContentItem>[0]);
    const spine = {
      id: "spn_old00001", hash: "old",
      sources: [HIDDEN, source("src_note0001", "Hidden note", PRIVATE), { id: "src_item0001", kind: "content_item", contentItemId: item.id, sensitivity: PRIVATE }, ...SOURCES],
      claims: [...CLAIMS, claim("clm_hidden01", "Hidden text", "src_hidden1"), { id: "clm_nosource", text: "No source" }],
      message: { core: "Core", selection: ["src_hidden1", "src_note0001", "src_item0001", "src_news01"].map((sourceId) => ({ sourceId, reason: `About ${sourceId}` }))
        .concat(["clm_hidden01", "clm_nosource", "clm_hiring01"].map((claimId) => ({ claimId, reason: `About ${claimId}` })) as never) },
    };
    const views = [{}, { includeLocalOnly: true }];
    for (const flag of views) {
      const { id } = await invokeAgentTool("upsert_launch", { name: "Old", scope, metadata: { writing: { spine } } }) as { id: string };
      // Twice, because this format stores a hidden entry without its text.
      for (let time = 0; time < 2; time += 1) {
        const view = await invokeAgentTool("get_writing_context", { launchId: id, ...flag }) as Context;
        expect(JSON.stringify(view)).not.toContain("About src_hidden1");
        await sendSpine(id, view.launch.writing.spine);
        expect(storedSpine(id).message.selection).toEqual(spine.message.selection);
      }
      // A text that comes later is another text.
      const { spine: view } = (await read(id)).launch.writing;
      await sendSpine(id, {
        ...view,
        sources: view.sources.map((entry) => entry.id === "src_hidden1" ? { ...entry, excerpt: "My own page" } : entry),
      });
      const kept = JSON.stringify(storedSpine(id).message.selection);
      expect(kept).not.toMatch(/About (src_hidden1|clm_hidden01)/);
      expect(kept).toContain("About src_note0001");
    }
  });

  it("drops a reason when its source got another text and the call sends no spine", async () => {
    const post = createContentItem({ body: "First text", contentType: "post", status: "published", origin: "authored" } as Parameters<typeof createContentItem>[0]);
    const selection = [...NEEDED.selection, { sourceId: "src_item0001", reason: "About the first text" }];
    const id = await launch({ ...NEEDED, selection }, [...SOURCES, { id: "src_item0001", kind: "content_item", contentItemId: post.id, sensitivity: PUBLIC }]);
    const setPolicy = (approvalPolicy: string) => invokeAgentTool("upsert_launch", { id, name: "Example Robotics", metadata: { writing: { approvalPolicy } } });
    await setPolicy("auto_low_risk");
    expect(storedSpine(id).message.selection).toEqual(selection);
    db.update(contentItems).set({ body: "Second text" }).where(eq(contentItems.id, post.id)).run();
    await setPolicy("explicit");
    expect(storedSpine(id).message.selection).toEqual(NEEDED.selection);
  });

  it("shows the reasons and facts of a private launch only with includeLocalOnly", async () => {
    const id = await launch({ ...NEEDED, selection: [{ claimId: "clm_hiring01", reason: "PRIVATEWORD one" }, { sourceId: "src_news01", reason: "PRIVATEWORD two" }, { sourceId: "src_hidden1", reason: "SECRETWORD" }] }, [...SOURCES, HIDDEN]);
    await invokeAgentTool("upsert_launch", { id, name: "Example Robotics", scope: "local_only" });
    // A note that is still hidden can't be sent back without its text, whatever the flag says.
    await openContext(id, ["src_news01", "src_proof01"]);
    const variantId = await save(draft(id, [SHORT], []));
    const full = async () => await invokeAgentTool("get_writing_context", { launchId: id, includeLocalOnly: true }) as Context;
    const before = storedSpine(id);

    const plain = await read(id);
    expect(JSON.stringify(plain)).not.toMatch(/PRIVATEWORD|SECRETWORD/);
    expect(plain.launch.writing.spine.message.selection).toEqual([{ claimId: "clm_hiring01", redacted: true }, { sourceId: "src_news01", redacted: true }, { sourceId: "src_hidden1", redacted: true }]);
    expect(plain.variants.find((variant) => variant.id === variantId)!.facts).toBeNull();

    // The flag opens the launch, not a source that nobody approved.
    const shown = await full();
    expect(JSON.stringify(shown)).not.toContain("SECRETWORD");
    expect(shown.launch.writing.spine.message.selection.map((entry) => entry.reason)).toEqual(["PRIVATEWORD one", "PRIVATEWORD two", undefined]);
    expect(shown.variants.find((variant) => variant.id === variantId)!.facts).toMatchObject({ needed: [{ claimId: "clm_hiring01", reason: "PRIVATEWORD one" }] });

    // Either view can be sent back without a loss.
    for (const { launch: view } of [plain, shown]) {
      await sendSpine(id, view.writing.spine).catch((error: Error) => { throw new Error(`${error.message}: ${JSON.stringify((error as { details?: unknown }).details)}`); });
      expect(storedSpine(id).message).toEqual(before.message);
    }
  });

  it("hides the reason for an item of another, private launch without includeLocalOnly", async () => {
    const other = await invokeAgentTool("upsert_launch", { name: "Private", scope: "local_only" }) as { id: string };
    const item = createContentItem({ body: "Draft of the private launch", title: "T", contentType: "post", status: "draft", origin: "authored", platformData: JSON.stringify({ writing: { launchId: other.id } }) } as Parameters<typeof createContentItem>[0]);
    const selection = [{ sourceId: "src_item0001", reason: "PRIVATEWORD" }, { claimId: "clm_item0001", reason: "Like the claim's text" }];
    const id = await launch({ ...NEEDED, selection }, [...SOURCES, { id: "src_item0001", kind: "content_item", contentItemId: item.id, sensitivity: PUBLIC }], [...CLAIMS, claim("clm_item0001", "From the item", "src_item0001")]);
    const { spine } = (await read(id)).launch.writing;
    expect(spine.message.selection).toEqual([{ sourceId: "src_item0001", redacted: true }, selection[1]]);
    expect(JSON.stringify(await invokeAgentTool("get_writing_context", { launchId: id, includeLocalOnly: true }))).toContain("PRIVATEWORD");
    await sendSpine(id, spine);
    expect(storedSpine(id).message.selection).toEqual(selection);
    // Another source under the same ID doesn't take the reason over.
    await sendSpine(id, { ...spine, sources: spine.sources.map((entry) => entry.id === "src_item0001" ? source("src_item0001", "Open note") : entry) });
    expect(JSON.stringify(await read(id))).not.toContain("PRIVATEWORD");
  });

  it("warns no surface about facts that only another one uses", async () => {
    // As the skill says: the list holds only what the thread and the post both need.
    const id = await launch(NEEDED);
    const thread = draft(id, ["Three things about hiring your first ten engineers.", "They raised $12 million.", "They have 340 customers."], ["clm_hiring01", "clm_funding1", "clm_customer"], "x/thread", "x/thread/listicle-promise@1");
    const post = draft(id, [SHORT], ["clm_hiring01"]);
    for (const input of [thread, post]) expect(input.metadata.writing.audit).toMatchObject({ verdict: "pass", claims: { missing: [] } });
    const facts = await factsOf(id, await save(thread)) as { alsoUsed: Entry[] };
    expect(facts.alsoUsed.map((fact) => fact.claimId)).toEqual(["clm_funding1", "clm_customer"]);
    expect(await factsOf(id, await save(post))).toMatchObject({ needed: [{ use: "used" }], alsoUsed: [] });
  });

  describe("with an item of another, private launch as source", () => {
    const privateItem = async (status = "draft") => {
      const other = await invokeAgentTool("upsert_launch", { name: "Private", scope: "local_only" }) as { id: string };
      return createContentItem({ body: "Item body", title: "ITEMTITLE", contentType: "post", status, origin: "authored", platformData: JSON.stringify({ writing: { launchId: other.id } }) } as Parameters<typeof createContentItem>[0]);
    };
    const itemSource = (contentItemId: string) => ({ id: "src_item0001", kind: "content_item", contentItemId, title: "ITEMTITLE", sensitivity: PUBLIC });

    it.each(["draft", "published"])("keeps the hash and the approval when the view is sent back unchanged (%s)", async (status) => {
      const item = await privateItem(status);
      const id = await launch(NEEDED, [...SOURCES, itemSource(item.id)]);
      const variantId = await save(draft(id, [SHORT], ["clm_hiring01"]));
      await approve(variantId);
      const before = JSON.parse(getLaunchById(id)!.metadata ?? "{}").writing;
      for (const flag of [{}, { includeLocalOnly: true }]) {
        const { launch: view } = await invokeAgentTool("get_writing_context", { launchId: id, ...flag }) as Context;
        const shown = view.writing.spine.sources.find((entry) => entry.id === "src_item0001")!;
        expect([shown.itemRedacted, shown.title]).toEqual("includeLocalOnly" in flag ? [undefined, "ITEMTITLE"] : [true, undefined]);
        // The spine alone, and the whole writing part with its second list of sources.
        for (const writing of [{ spine: view.writing.spine }, view.writing]) {
          await invokeAgentTool("upsert_launch", { id, name: "Example Robotics", metadata: { writing } });
          const after = JSON.parse(getLaunchById(id)!.metadata ?? "{}").writing;
          expect(after.spine).toEqual(before.spine);
          expect(after.sources).toEqual(before.sources);
          expect(JSON.stringify(after)).not.toMatch(/edacted"/);
          expect(approvalOf(variantId)).toBe("approved");
        }
      }
    });

    it("doesn't store the mark in a launch of the older format", async () => {
      const item = await privateItem();
      const spine = { id: "spn_old00001", hash: "old", sources: [itemSource(item.id)], claims: [], message: { core: "Core" } };
      const { id } = await invokeAgentTool("upsert_launch", { name: "Old", metadata: { writing: { sources: spine.sources, spine } } }) as { id: string };
      const before = JSON.parse(getLaunchById(id)!.metadata ?? "{}").writing;
      const { writing } = (await read(id)).launch as unknown as { writing: Entry & { spine: Entry } };
      expect(JSON.stringify(writing)).toContain("itemRedacted");
      await invokeAgentTool("upsert_launch", { id, name: "Old", metadata: { writing: { sources: writing.sources, spine: writing.spine } } });
      const after = JSON.parse(getLaunchById(id)!.metadata ?? "{}").writing;
      expect(JSON.stringify(after)).not.toContain("itemRedacted");
      for (const list of [after.sources, after.spine.sources]) expect(list[0].title).toBe("ITEMTITLE");
      expect(after.sources).toEqual(before.sources);
    });

    it("doesn't keep the unread title for an entry that comes with an approval or for a source that was hidden", async () => {
      const item = await privateItem("published");
      const approval = { by: "user", at: 100, evidence: { kind: "thread_message", workspaceSlug: "w", threadSlug: "t", note: "yes" } };
      for (const [stored, sent] of [[PUBLIC, { ...PUBLIC, contextApproval: approval }], [PRIVATE, PUBLIC]]) {
        const id = await launch(NEEDED, [...SOURCES, { ...itemSource(item.id), sensitivity: stored }]);
        const { spine } = (await read(id)).launch.writing;
        const message = structuredClone(NEEDED);
        await sendSpine(id, { ...spine, message, sources: spine.sources.map(({ redacted: _redacted, ...entry }) => entry.id === "src_item0001" ? { ...entry, itemRedacted: true, sensitivity: sent } : entry) });
        const [entry] = (storedSpine(id).sources as Entry[]).filter((value) => value.id === "src_item0001");
        expect([entry.title, entry.itemRedacted]).toEqual([undefined, undefined]);
      }
    });

    it("shows the title of a source that stays private although a call names it public only after the approval", async () => {
      const item = await privateItem("published");
      const entry = { ...itemSource(item.id), sensitivity: PRIVATE };
      const id = await launch(NEEDED, [...SOURCES, entry]);
      const { spine } = (await read(id)).launch.writing;
      const sources = [...SOURCES, { id: entry.id, kind: entry.kind, contentItemId: item.id, itemRedacted: true, sensitivity: PUBLIC }];
      const answer = await invokeAgentTool("upsert_launch", { id, name: "Example Robotics", metadata: { writing: { sources, spine: { ...spine, sources } } } });
      expect((answer as { message: string }).message).toContain("These sources stay private: src_item0001.");
      expect(JSON.stringify([answer, await read(id)])).not.toContain("ITEMTITLE");
      const { evidenceRevision } = (await read(id)).launch.writing as unknown as { evidenceRevision: string };
      await invokeAgentTool("approve_launch_evidence", {
        launchId: id, evidenceRevision,
        context: { sourceIds: [entry.id], approval: { by: "user", at: 100, evidence: { kind: "thread_message", workspaceSlug: "w", threadSlug: "t", note: "yes" } } },
      });
      expect(JSON.stringify(await read(id))).toContain("ITEMTITLE");
    });
  });

  // Signals and the skill's helper each have the function, so both get the same cases.
  it.each([["Signals", holdsText], ["the helper", helper.holdsText]])("finds a text only as whole words and numbers: %s", (_name, holds) => {
    const accents = "Khách hàng ở Hoà Bình";
    for (const [within, text] of [
      ["We have 340 customers.", "340 customers"], ["We have  340\ncustomers", "340 customers"], ["340 customers", "340 customers"],
      ["Not 1,340 customers but 340 customers", "340 customers"], ["In 2024, 340 customers came", "340 customers"], ["In 2024 340 customers came", "340 customers"],
      ["It grew to 340.", "grew to 340"], ["It took 1.6 minutes", "1.6 minutes"], ["Q4 340 people", "Q4"], ["raised $15M", "$15M"], ["(40%)", "40%"],
      [accents.normalize("NFD"), "Khách hàng"], [accents, "Khách hàng".normalize("NFD")], ["Made it 😀!", "😀"],
    ]) expect([within, text, holds(within, text)]).toEqual([within, text, true]);
    for (const [within, text] of [
      ["We have 1340 customers", "340 customers"], ["We have 1,340 customers", "340 customers"], ["We have 1.340 customers", "340 customers"],
      ["We have 1 340 customers", "340 customers"], ["We have 1\u202f340 customers", "340 customers"], ["We have 1’340 customers", "340 customers"],
      ["It took 1.6 minutes", "6 minutes"], ["Cuts time by 140%", "40%"], ["raised $15M", "5M"], ["raised $1,500", "raised $1"], ["raised $1.5", "raised $1"],
      ["about 1 340 000", "about 1 340"], ["340 customersome", "340 customers"], ["Hoà Bình", "Hoa"], ["Hoà Bình".normalize("NFD"), "Hoa"], ["anything", " "],
    ]) expect([within, text, holds(within, text)]).toEqual([within, text, false]);
  });

  it("precheck notes a claim whose words are in the draft but not marked as used", async () => {
    const id = await launch(NEEDED);
    const notes = (text: string, used: string[] = []) => helper.precheck(draft(id, [text], ["clm_hiring01", ...used]), storedSpine(id));
    expect(notes("They raised  $12\nmillion.")).toEqual({ ok: true, problems: [], notes: [{ reason: "claim_text_not_marked_as_used", claimId: "clm_funding1" }] });
    expect(notes("They raised $12 million.", ["clm_funding1"])).toEqual({ ok: true, problems: [] });
    // Part of a longer number or word is another text.
    expect(notes("They have 1340 customers, not 340 customersome ones.")).toEqual({ ok: true, problems: [] });
    expect(notes("They have 1,340 customers.")).toEqual({ ok: true, problems: [] });
  });

  it("precheck reports a claim block that doesn't fit the claim map", async () => {
    const id = await launch(NEEDED);
    const missing = draft(id, ["How do you get set up?"], []);
    expect(missing.metadata.writing.audit).toMatchObject({ claims: { missing: ["clm_hiring01"] } });
    const reasons = (change: Entry, skillVersion = "1.3.0") => {
      const changed = structuredClone(missing);
      Object.assign(changed.metadata.writing.audit.claims as Entry, change);
      (changed.metadata.writing.audit.auditor as Entry).skillVersion = skillVersion;
      return helper.precheck(changed, storedSpine(id)).problems.map((problem) => problem.reason);
    };
    expect(reasons({})).not.toContain("audit_claims_mismatch");
    for (const change of [{ missing: [] }, { altered: ["clm_hiring01"] }, { privateIncluded: ["clm_hiring01"] }, { total: 0 }, { preserved: 1 }]) {
      expect(reasons(change)).toContain("audit_claims_mismatch");
      // The block of an earlier skill was written by hand.
      expect(reasons(change, "1.2.0")).not.toContain("audit_claims_mismatch");
    }
  });
});
