// #552: the audit checks rules, the judgement of the text is the agent's own view. Neither one stands for the other.
// These tests check the instructions, the helper and what Signals shows. What a model will judge they can't check.
import { createRequire } from "node:module";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { ZodTypeAny } from "zod";
import { db } from "@/lib/db/client";
import { browserConnections, contentItems, launches, niches, platformTargets, variants } from "@/lib/db/schema";
import { createContact } from "@/lib/db/queries/contacts";
import { createContentItem } from "@/lib/db/queries/content";
import { getLaunchById } from "@/lib/db/queries/launches";
import { createOrg } from "@/lib/db/queries/orgs";
import { createPublishJob } from "@/lib/db/queries/publish-jobs";
import { getVariantById } from "@/lib/db/queries/variants";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { AGENT_TOOLS } from "@/lib/agent-tools/registry";
import { serializeVariant } from "@/lib/serializers/gtm";
import { listWorkflowRunProposals, type ValidWorkflowRunProposal } from "@/lib/writing/workflow-run-proposals";
import { resetCoreTables } from "@/test/db";

type Entry = Record<string, unknown>;
type Point = { point: string; mark: string; reason: string | null };
type View = {
  status: string; purpose: string | null; points: Point[]; voiceFile: string | null; reasonsHidden?: true;
  counted: { characters: number; lengthGuide: Entry | null; repeated: Entry[] | null };
};
type Context = { launch: { writing: { spine: Entry & { sources: Entry[]; hash: string } } }; variants: Array<{ id: string; textJudgement: View | null }> };
type Draft = ReturnType<typeof draft>;

const SKILL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../.claude/skills/signals-writing");
const helper = createRequire(import.meta.url)(path.join(SKILL_DIR, "scripts/writing-cli.cjs")) as {
  measure(surface: string, input: { texts: string[] }): { units: Entry; hard: Entry };
  deriveClaims(spine: Entry, claimMap: Entry[], judged?: Entry): Entry & { missing: string[] };
  deriveVerdict(audit: Entry, spine: Entry): string;
  precheck(variant: Entry, spine: Entry): { ok: boolean; problems: Entry[]; notes?: Entry[] };
  countText(writing: Entry, spine: Entry, purpose?: string): Entry;
  buildJudgement(writing: Entry, points: Entry, options: { purpose: string; voiceText: string | null; at: number }): Entry;
};

const PUBLIC = { level: "public", reason: "public_default" };
const PRIVATE = { level: "private", reason: "user_marked" };
const NEWS = "Example Robotics raised $12 million led by Sample Ventures. It has 340 customers. It is hiring its first ten engineers.";
const source = (id: string, text: string, sensitivity: Entry = PUBLIC) => ({ id, kind: "note", text, enteredAt: 10, sensitivity });
const claim = (id: string, text: string) => ({ id, kind: "fact", text, sourceId: "src_news01", verbatimRequired: false, sensitivity: "public", includeInOutput: true });
const CLAIMS = [claim("clm_funding1", "raised $12 million"), claim("clm_customer", "340 customers"), claim("clm_hiring01", "hiring its first ten engineers")];
const QUESTION = "You're hiring your first ten engineers. How will they get set up?";
const MARKED = ["reader", "aim", "facts", "tone", "length", "repetition", "ask", "voice"];
const all = (mark: string, reason?: string) => Object.fromEntries(MARKED.map((point) => [point, { mark, ...(reason ? { reason } : {}) }]));
const EVIDENCE = { kind: "thread_message", workspaceSlug: "w", threadSlug: "t", note: "yes" };

async function launch({ policy = "explicit", scope = "shared", sources = [source("src_news01", NEWS)], spineSources, spineNiches = [], over = {} }: { policy?: string; scope?: string; sources?: Entry[]; spineSources?: Entry[]; spineNiches?: string[]; over?: Entry } = {}): Promise<string> {
  return (await invokeAgentTool("upsert_launch", {
    name: "Example Robotics", scope, ...over,
    metadata: { writing: {
      schemaVersion: 1, goal: "replies", surfaces: [{ platform: "x", surface: "x/post", targetId: "target-x" }], sources,
      spine: {
        schemaVersion: 1, id: "spn_text0001", launchId: "placeholder", goal: "replies", audience: { nicheIds: spineNiches }, sources: spineSources ?? sources, claims: CLAIMS,
        message: { core: "Ask how new engineers get set up.", supporting: [], proofClaimIds: ["clm_hiring01"] }, extractedBy: { at: 10 }, hash: "replaced",
      },
      voiceProfile: null, voicePrecedence: "voice_first", approvalPolicy: policy,
      runs: [{ workflowRunId: "run-1", mode: "draft", startedAt: 10 }],
    } },
  }) as { id: string }).id;
}

const read = (id: string, flag: Entry = {}) => invokeAgentTool("get_writing_context", { launchId: id, ...flag }) as Promise<Context>;
const judgementOf = async (id: string, variantId: string, flag: Entry = {}) => (await read(id, flag)).variants.find((entry) => entry.id === variantId)!.textJudgement;
const storedSpine = (id: string) => JSON.parse(getLaunchById(id)!.metadata ?? "{}").writing.spine as Entry & { hash: string };
const storedWriting = (variantId: string) => JSON.parse(getVariantById(variantId)!.metadata ?? "{}").writing as Entry & { audit: Entry; approval: Entry };

function draft(launchId: string, text: string, claimIds: string[] = ["clm_hiring01"], judged: Entry = {}) {
  const spine = storedSpine(launchId);
  const claimMap = claimIds.map((claimId) => ({ claimId, present: true, unit: 0, verbatim: false }));
  const { units, hard } = helper.measure("x/post", { texts: [text] });
  const audit: Entry = {
    // Later skill versions need a bound Personality, which these tests don't look at.
    schemaVersion: 1, auditedAt: 20, auditor: { kind: "agent", skillVersion: "1.0.0" }, overlay: { id: "overlay:x", version: 1 }, core: { version: 1 },
    findings: [], claims: helper.deriveClaims(spine, claimMap, judged), hard, voice: { status: "none", skipped: [] }, heuristics: { applied: [], conflicts: [], skippedForVoice: [] },
  };
  audit.verdict = helper.deriveVerdict(audit, spine);
  const writing: Entry & { audit: Entry } = {
    schemaVersion: 1, platform: "x", surface: "x/post", targetId: "target-x", goal: "replies", formulaId: "x/post/data-point@1", overlay: { id: "overlay:x", version: 1 }, core: { version: 1 },
    voiceProfile: null, voicePrecedence: "voice_first", spine: { id: spine.id, hash: spine.hash }, units, claimMap, audit, lineage: { sourceIds: ["src_news01"] },
  };
  return {
    launchId, body: text,
    generationMetadata: { schemaVersion: 1, kind: "signals-writing", mode: "draft", model: "m", skill: { name: "signals-writing", version: "1.0.0" }, agent: { workflowRunId: "run-1" }, requestHash: `r-${text}`, generatedAt: 20 },
    metadata: { writing },
  };
}

function judge(input: Draft, points: Entry, purpose = "question") {
  input.metadata.writing.textJudgement = helper.buildJudgement(input.metadata.writing, points, { purpose, voiceText: "Warm and brief.", at: 30 });
  return input;
}
const openSource = async (id: string, sourceId: string) => invokeAgentTool("approve_launch_evidence", {
  launchId: id, evidenceRevision: ((await read(id, { includeLocalOnly: true })).launch.writing as unknown as { evidenceRevision: string }).evidenceRevision,
  context: { sourceIds: [sourceId], approval: { by: "user", at: 100, evidence: EVIDENCE } },
});
const save = async (input: Entry) => (await invokeAgentTool("upsert_variant", input) as { id: string }).id;
const mark = (view: View | null, point: string) => view?.points.find((entry) => entry.point === point);

describe("judgement of the text, next to the audit (#552)", () => {
  const reset = () => {
    resetCoreTables();
    db.insert(browserConnections).values({ id: "connection-1", sessionName: "text-test", kind: "dedicated", status: "active" }).run();
    for (const [id, kind] of [["target-x", "profile"], ["target-page", "page"]] as const) {
      db.insert(platformTargets).values({ id, connectionId: "connection-1", platform: "x", kind, name: id, capabilities: "[]", status: "active" }).run();
    }
  };
  beforeEach(reset);

  it.each(["explicit", "auto_low_risk"])("treats the best, the worst, an unreadable and no judgement the same under the policy %s", async (policy) => {
    const results = [];
    const judgements: Array<(input: Draft) => Draft> = [
      (input) => input,
      (input) => judge(input, all("good")),
      (input) => judge(input, all("could_be_better", "Don't send this.")),
      (input) => { input.metadata.writing.textJudgement = { verdict: "pass", approved: true, score: 100 }; return input; },
    ];
    for (const change of judgements) {
      reset();
      const id = await launch({ policy });
      const input = change(draft(id, QUESTION));
      expect(helper.precheck(input, storedSpine(id))).toMatchObject({ ok: true, problems: [] });
      const variantId = await save(input);
      const { audit, approval } = storedWriting(variantId);
      const approve = policy === "explicit" ? { approval: { by: "user", at: 100, evidence: EVIDENCE } } : {};
      await invokeAgentTool("materialize_variant", { variantId, ...approve });
      const [item] = db.select().from(contentItems).all();
      results.push({
        verdict: audit.verdict, findings: audit.findings, inputHash: typeof audit.inputHash,
        state: approval.state, by: approval.by, riskTier: approval.riskTier, policy: approval.policy, item: item.status, body: item.body,
      });
      // The judgement belongs to the draft, not to the content item made from it.
      expect(String(item.platformData)).not.toContain("textJudgement");
    }
    expect(results[0]).toMatchObject({ verdict: "pass", riskTier: "low", state: policy === "explicit" ? "pending" : "approved" });
    for (const result of results) expect(result).toEqual(results[0]);
  });

  it("keeps the audit ID and the approval when only the judgement changes", async () => {
    const id = await launch();
    const input = judge(draft(id, QUESTION), all("good"));
    const variantId = await save(input);
    await invokeAgentTool("materialize_variant", { variantId, approval: { by: "user", at: 100, evidence: EVIDENCE } });
    const before = storedWriting(variantId);
    await save({ ...judge(input, all("not_sure", "I don't know this reader.")), id: variantId });
    const after = storedWriting(variantId);
    expect(after.audit.id).toBe(before.audit.id);
    expect(after.approval).toMatchObject({ state: "approved", auditId: before.audit.id });
    expect(mark(await judgementOf(id, variantId), "tone")).toEqual({ point: "tone", mark: "not_sure", reason: "I don't know this reader." });
  });

  it("shows a draft without a judgement as not judged and refuses no form of one", async () => {
    const id = await launch();
    const plain = draft(id, QUESTION);
    expect(await judgementOf(id, await save(plain))).toEqual({
      status: "not_judged", purpose: null, points: [], voiceFile: null, counted: { characters: QUESTION.length, lengthGuide: null, repeated: [] },
    });
    for (const [index, wrong] of ["good", 7, [], {}, { of: 1 }, { of: "x", points: [] }, { points: all("good") }, { of: "x", points: { tone: { mark: "great" } } }].entries()) {
      const input = draft(id, `${QUESTION} ${index}`);
      input.metadata.writing.textJudgement = wrong;
      const variantId = await save(input);
      // Only an object can hold the server's record of what was private then.
      expect(storedWriting(variantId).textJudgement).toEqual(typeof wrong === "object" && !Array.isArray(wrong) ? { ...wrong, privateThen: [] } : wrong);
      expect({ wrong, status: (await judgementOf(id, variantId))?.status }).toEqual({ wrong, status: "unreadable" });
    }
  });

  it("shows the points that can be read when one can't", async () => {
    const id = await launch();
    const input = judge(draft(id, QUESTION), all("good"));
    const stored = input.metadata.writing.textJudgement as { points: Entry };
    stored.points.tone = "fine";
    const view = await judgementOf(id, await save(input));
    expect(view?.status).toBe("judged");
    expect(mark(view, "tone")).toEqual({ point: "tone", mark: "not_judged", reason: null });
    expect(mark(view, "reader")).toEqual({ point: "reader", mark: "good", reason: null });
  });

  it("holds a judgement for the text and the facts it was made for, and for nothing else", async () => {
    const id = await launch();
    const input = judge(draft(id, QUESTION), all("could_be_better", "REMARK"));
    const variantId = await save(input);
    expect((await judgementOf(id, variantId))?.status).toBe("judged");
    // A revision that carries the old judgement along.
    const revised = draft(id, `${QUESTION} Who helps them?`);
    revised.metadata.writing.textJudgement = input.metadata.writing.textJudgement;
    expect(helper.precheck(revised, storedSpine(id))).toEqual({ ok: true, problems: [], notes: [{ reason: "text_judgement_of_another_draft" }] });
    const copied = await judgementOf(id, await save(revised));
    expect(copied).toMatchObject({ status: "other_version", points: [], purpose: null });
    expect(JSON.stringify(copied)).not.toContain("REMARK");
    // Another speaker for the same text.
    const page = structuredClone(input);
    page.metadata.writing.targetId = "target-page";
    expect((await judgementOf(id, await save({ ...page, generationMetadata: { ...page.generationMetadata, requestHash: "r-page" } })))?.status).toBe("other_version");
    // Another version of the facts.
    const { spine } = (await read(id)).launch.writing;
    await invokeAgentTool("upsert_launch", { id, name: "Example Robotics", metadata: { writing: { spine: { ...spine, message: { ...(spine.message as Entry), core: "Another message." } } } } });
    expect(await judgementOf(id, variantId)).toMatchObject({ status: "other_version", points: [], counted: { repeated: null } });
  });

  describe("with something hidden in the same answer", () => {
    const HIDDEN = source("src_hidden1", "Hidden note", PRIVATE);
    const NEWS_SOURCE = source("src_news01", NEWS);
    const FLAG = { includeLocalOnly: true };
    const brief = async (id: string, sources: Entry[] = [NEWS_SOURCE]) => invokeAgentTool("upsert_launch", {
      id, name: "Example Robotics", metadata: { writing: { sources: [...sources, { id: "src_brief001", kind: "brief", launchId: id, sensitivity: PRIVATE }] } },
    });
    const otherItem = async () => {
      const other = await invokeAgentTool("upsert_launch", { name: "Private", scope: "local_only" }) as { id: string };
      return createContentItem({
        body: "Private draft", title: "Private title", contentType: "post", status: "draft", origin: "authored", platformData: JSON.stringify({ writing: { launchId: other.id } }),
      } as Parameters<typeof createContentItem>[0]);
    };
    const nothing = async () => undefined;
    /** What hides something, the mark in the answer, and what opens it. `flag` stands for the caller that sees nothing hidden. */
    const cases: Array<{ name: string; mark: string; make: () => Promise<string>; open: (id: string) => Promise<unknown>; hiddenFlag?: Entry; openFlag?: Entry }> = [
      { name: "a source of the spine", mark: "redacted", make: () => launch({ sources: [NEWS_SOURCE, HIDDEN] }), open: (id) => openSource(id, "src_hidden1") },
      { name: "a source of the launch that isn't in the spine", mark: "redacted", make: () => launch({ sources: [NEWS_SOURCE, HIDDEN], spineSources: [NEWS_SOURCE] }), open: (id) => openSource(id, "src_hidden1") },
      {
        name: "an item of another, private launch", mark: "itemRedacted", open: nothing, openFlag: FLAG,
        make: async () => launch({ sources: [NEWS_SOURCE, { id: "src_item0001", kind: "content_item", contentItemId: (await otherItem()).id, sensitivity: PUBLIC }] }),
      },
      {
        name: "a private niche", mark: "redacted", open: nothing, openFlag: FLAG,
        make: async () => launch({ over: { audienceSpec: { nicheIds: [(await invokeAgentTool("upsert_niche", { name: "Private niche", description: "Hidden", scope: "local_only" }) as { id: string }).id] } } }),
      },
      {
        name: "a private brief", mark: "briefRedacted", open: (id) => openSource(id, "src_brief001"),
        make: async () => { const id = await launch({ over: { brief: "Hidden brief" } }); await brief(id); return id; },
      },
      {
        name: "the brief of a private launch, read with the flag", mark: "briefRedacted", open: (id) => openSource(id, "src_brief001"), hiddenFlag: FLAG, openFlag: FLAG,
        make: async () => { const id = await launch({ scope: "local_only", over: { brief: "Hidden brief" } }); await brief(id); await openSource(id, "src_news01"); return id; },
      },
      {
        name: "the sources of a private launch, read with the flag", mark: "redacted", open: (id) => openSource(id, "src_news01"), hiddenFlag: FLAG, openFlag: FLAG,
        make: async () => { const id = await launch({ scope: "local_only" }); await brief(id); await openSource(id, "src_brief001"); return id; },
      },
    ];
    /** Every mark in an answer that says that something is left out. */
    const marksIn = (value: unknown): string[] => value && typeof value === "object"
      ? Object.entries(value).flatMap(([key, entry]) => [...(entry === true && /redacted$/i.test(key) ? [key] : []), ...marksIn(entry)])
      : [];
    /**
     * Texts that the open answer has and the other one lacks, in an entry without such a mark. `facts`
     * repeats texts of claims, and a hidden claim has its mark in the spine.
     */
    const lostWithoutMark = (open: unknown, hidden: unknown, at = ""): string[] => {
      if (typeof open === "string") return typeof hidden === "string" ? [] : [at];
      if (!open || typeof open !== "object") return [];
      const other = (hidden ?? {}) as Entry;
      if (Object.entries(other).some(([key, value]) => value === true && /redacted$/i.test(key)) && !("writing" in other)) return [];
      return Object.entries(open).filter(([key]) => !["textJudgement", "facts", "contextApproval"].includes(key) && !(key === "brief" && other.briefRedacted === true))
        .flatMap(([key, value]) => lostWithoutMark(value, other[key], `${at}.${key}`));
    };

    it.each(cases)("leaves out every reason, and keeps the marks: $name", async ({ mark: expected, make, open, hiddenFlag = {}, openFlag = {} }) => {
      const id = await make();
      const variantId = await save(judge(draft(id, QUESTION), all("could_be_better", "SECRETWORD")));
      const hidden = await read(id, hiddenFlag);
      expect(marksIn(hidden)).toContain(expected);
      for (const flag of [hiddenFlag, { ...hiddenFlag, includeSources: false }]) {
        const view = await judgementOf(id, variantId, flag);
        expect(view).toMatchObject({ status: "judged", reasonsHidden: true });
        expect(mark(view, "reader")).toEqual({ point: "reader", mark: "could_be_better", reason: null });
        expect(JSON.stringify(await read(id, flag))).not.toContain("SECRETWORD");
      }
      await open(id);
      const opened = await read(id, openFlag);
      expect(marksIn(opened)).toEqual([]);
      expect(mark(await judgementOf(id, variantId, openFlag), "reader")?.reason).toBe("SECRETWORD");
      // Whatever this answer leaves out has a mark next to it, else the reasons would stay.
      expect(lostWithoutMark(opened, hidden)).toEqual([]);
    });

    it("leaves the reasons out again when the user withdraws an approval", async () => {
      const id = await launch({ sources: [NEWS_SOURCE, HIDDEN], spineSources: [NEWS_SOURCE] });
      await openSource(id, "src_hidden1");
      const variantId = await save(judge(draft(id, QUESTION), all("could_be_better", "SECRETWORD")));
      expect(mark(await judgementOf(id, variantId), "reader")?.reason).toBe("SECRETWORD");
      const { evidenceRevision } = (await read(id)).launch.writing as unknown as { evidenceRevision: string };
      await invokeAgentTool("approve_launch_evidence", { launchId: id, evidenceRevision, action: "withdraw", context: { sourceIds: ["src_hidden1"] } });
      expect(await judgementOf(id, variantId)).toMatchObject({ status: "judged", reasonsHidden: true });
      expect(JSON.stringify(await read(id))).not.toContain("SECRETWORD");
    });

    it("shows the reasons of a private launch that has no brief once nothing else is hidden", async () => {
      const id = await launch({ scope: "local_only" });
      const variantId = await save(judge(draft(id, QUESTION), all("could_be_better", "SECRETWORD")));
      await openSource(id, "src_news01");
      const answer = await read(id, FLAG);
      expect(marksIn(answer)).toEqual(["briefRedacted"]);
      expect(mark(await judgementOf(id, variantId, FLAG), "reader")?.reason).toBe("SECRETWORD");
      await invokeAgentTool("upsert_launch", { id, name: "Example Robotics", brief: "Hidden brief" });
      expect(await judgementOf(id, variantId, FLAG)).toMatchObject({ status: "judged", reasonsHidden: true });
    });

    const niche = async (scope = "local_only") => (await invokeAgentTool("upsert_niche", { name: "Private niche", description: "Hidden", scope }) as { id: string }).id;
    const writeSources = (id: string, sources: Entry[]) => invokeAgentTool("upsert_launch", { id, name: "Example Robotics", metadata: { writing: { sources } } });
    const reasonOf = async (id: string, variantId: string, flag: Entry = {}) => mark(await judgementOf(id, variantId, flag), "reader")?.reason;

    // Opened by the user with an earlier way of approving, which holds without the text.
    const OPENED = { ...PRIVATE, contextApproval: { by: "user", at: 100, evidence: EVIDENCE } };
    const files: string[] = [];
    const gone: Array<{ name: string; make: () => Promise<string>; remove: (id: string) => Promise<unknown>; flag?: Entry; isStillNamed?: true }> = [
      { name: "a source is left out of the list", make: () => launch({ sources: [NEWS_SOURCE, HIDDEN], spineSources: [NEWS_SOURCE] }), remove: (id) => writeSources(id, [NEWS_SOURCE]) },
      {
        name: "a source gets another text under its ID", make: () => launch({ sources: [NEWS_SOURCE, HIDDEN], spineSources: [NEWS_SOURCE] }),
        remove: (id) => writeSources(id, [NEWS_SOURCE, source("src_hidden1", "Another note", OPENED)]),
      },
      { name: "a niche is taken off", make: async () => launch({ over: { audienceSpec: { nicheIds: [await niche()] } } }), remove: (id) => invokeAgentTool("upsert_launch", { id, name: "Example Robotics", audienceSpec: { nicheIds: [] } }) },
      { name: "a niche is deleted", make: async () => launch({ over: { audienceSpec: { nicheIds: [await niche()] } } }), remove: async () => db.delete(niches).run(), flag: FLAG, isStillNamed: true },
      {
        name: "a niche is renamed and shared", make: async () => launch({ over: { audienceSpec: { nicheIds: [await niche()] } } }),
        remove: async () => db.update(niches).set({ name: "Another name", scope: "shared" }).run(),
      },
      {
        name: "an item is deleted", make: async () => launch({ sources: [NEWS_SOURCE, { id: "src_item0001", kind: "content_item", contentItemId: (await otherItem()).id, sensitivity: PUBLIC }] }),
        remove: async () => db.delete(contentItems).run(), flag: FLAG,
      },
      {
        name: "the brief of a private launch is replaced", make: () => launch({ scope: "local_only", over: { brief: "Hidden brief" } }),
        remove: async (id) => { await invokeAgentTool("upsert_launch", { id, name: "Example Robotics", brief: "Another brief", scope: "shared" }); await openSource(id, "src_news01"); },
      },
      {
        name: "a private file is deleted",
        make: async () => {
          const file = path.join(mkdtempSync(path.join(tmpdir(), "text-judgement-")), "note.txt");
          writeFileSync(file, "Private file");
          files.push(file);
          return launch({ sources: [NEWS_SOURCE, { id: "src_file0001", kind: "file", path: file, sha256: "0".repeat(64), sensitivity: OPENED }], spineSources: [NEWS_SOURCE] });
        },
        remove: async () => files.forEach((file) => rmSync(path.dirname(file), { recursive: true, force: true })),
      },
      {
        name: "a private message is deleted",
        make: async () => {
          const item = createContentItem({ body: "Private message", contentType: "dm", direction: "inbound", status: "published", origin: "received" } as Parameters<typeof createContentItem>[0]);
          return launch({ sources: [NEWS_SOURCE, { id: "src_item0002", kind: "content_item", contentItemId: item.id, sensitivity: OPENED }], spineSources: [NEWS_SOURCE] });
        },
        remove: async () => db.delete(contentItems).run(),
      },
      { name: "a private launch gets another name", make: () => launch({ scope: "local_only" }), remove: async (id) => { await invokeAgentTool("upsert_launch", { id, name: "Another name", scope: "shared" }); await openSource(id, "src_news01"); } },
    ];

    it.each(gone)("keeps the reasons out until the text is judged again when $name", async ({ make, remove, flag = {}, isStillNamed }) => {
      const id = await make();
      const input = judge(draft(id, QUESTION), all("could_be_better", "SECRETWORD"));
      const variantId = await save(input);
      await remove(id);
      const answer = await read(id, flag);
      // Only the records know: nothing but the core, which was written then, says that something is left out.
      expect(marksIn(answer)).toEqual(["coreRedacted"]);
      expect(await judgementOf(id, variantId, flag)).toMatchObject({ status: "judged", reasonsHidden: true });
      expect(JSON.stringify(answer)).not.toContain("SECRETWORD");
      // Sent once more, for this draft or for a copy, it is still the earlier judgement.
      await save({ ...input, id: variantId });
      const copyId = await save({ ...input, generationMetadata: { ...input.generationMetadata, requestHash: "r-copy" } });
      expect(copyId).not.toBe(variantId);
      expect([await reasonOf(id, variantId, flag), await reasonOf(id, copyId, flag)]).toEqual([null, null]);
      // With a new core nothing in the answer is left out, and the earlier judgement still has no reasons.
      await invokeAgentTool("upsert_launch", {
        id, name: getLaunchById(id)!.name,
        // A write checks every source, so one whose item or file is gone goes first.
        metadata: { writing: { sources: [NEWS_SOURCE], spine: { sources: [NEWS_SOURCE], message: { core: "Ask them." } } } },
      });
      expect(marksIn(await read(id, flag))).toEqual([]);
      const anew = draft(id, QUESTION);
      anew.metadata.writing.textJudgement = input.metadata.writing.textJudgement;
      await save({ ...anew, id: variantId });
      expect(await reasonOf(id, variantId, flag) ?? null).toBeNull();
      await save({ ...judge(draft(id, QUESTION), all("could_be_better", "A new remark.")), id: variantId });
      // A deleted niche that the launch still names counts as an unknown one.
      expect(await reasonOf(id, variantId, flag)).toBe(isStillNamed ? null : "A new remark.");
    });

    it("shows the reasons when a private launch is shared as it is, and when something public changes", async () => {
      const id = await launch({ scope: "local_only", over: { brief: "The brief" } });
      const variantId = await save(judge(draft(id, QUESTION), all("could_be_better", "REMARK")));
      await invokeAgentTool("upsert_launch", { id, name: "Example Robotics", scope: "shared" });
      // A source keeps its mark from the private launch until the user approves it.
      await openSource(id, "src_news01");
      expect(await reasonOf(id, variantId)).toBe("REMARK");
      const publicId = await launch({ sources: [NEWS_SOURCE, source("src_public01", "Public note")], spineSources: [NEWS_SOURCE], over: { brief: "The brief" } });
      const publicVariant = await save(judge(draft(publicId, QUESTION), all("could_be_better", "REMARK")));
      await writeSources(publicId, [NEWS_SOURCE]);
      await invokeAgentTool("upsert_launch", { id: publicId, name: "Another name", brief: "Another brief", audienceSpec: { nicheIds: [await niche("shared")] } });
      expect(await reasonOf(publicId, publicVariant)).toBe("REMARK");
    });

    it("takes the record of what was private from no caller, and shows no reasons without one", async () => {
      const id = await launch({ sources: [NEWS_SOURCE, HIDDEN], spineSources: [NEWS_SOURCE] });
      const input = judge(draft(id, QUESTION), all("could_be_better", "SECRETWORD"));
      (input.metadata.writing.textJudgement as Entry).privateThen = [];
      const variantId = await save(input);
      const stored = storedWriting(variantId).textJudgement as { privateThen: string[] };
      expect(stored.privateThen).toHaveLength(1);
      expect(stored.privateThen[0]).toMatch(/^source:src_hidden1:/);
      for (const answer of [await read(id), await read(id, FLAG), serializeVariant(getVariantById(variantId)!)]) {
        expect(JSON.stringify(answer)).not.toContain("privateThen");
      }
      await writeSources(id, [NEWS_SOURCE]);
      const metadata = JSON.parse(getVariantById(variantId)!.metadata ?? "{}");
      delete metadata.writing.textJudgement.privateThen;
      db.update(variants).set({ metadata: JSON.stringify(metadata) }).where(eq(variants.id, variantId)).run();
      expect(await reasonOf(id, variantId)).toBeNull();
      await save({ ...input, id: variantId });
      expect(await reasonOf(id, variantId)).toBeNull();
    });

    it("counts a private niche that only the spine names, and an unknown one", async () => {
      const id = await launch({ spineNiches: [await niche()] });
      const variantId = await save(judge(draft(id, QUESTION), all("could_be_better", "SECRETWORD")));
      expect([await reasonOf(id, variantId), await reasonOf(id, variantId, FLAG)]).toEqual([null, "SECRETWORD"]);
      const other = await launch({ spineNiches: ["no-such-niche"] });
      const otherVariant = await save(judge(draft(other, QUESTION), all("could_be_better", "SECRETWORD")));
      expect([await reasonOf(other, otherVariant), await reasonOf(other, otherVariant, FLAG)]).toEqual([null, null]);
    });

    it.each(["audienceSpec", "spine"])("lets the agent find an unknown niche ID in the %s and correct it without ending an approval", async (place) => {
      const known = await niche("shared");
      const ids = [known, "robotics-founders"];
      const id = await launch(place === "spine" ? { over: { audienceSpec: { nicheIds: [known] } }, spineNiches: ids } : { over: { audienceSpec: { nicheIds: ids } } });
      // The skill asks for a reason for each fact that the message needs.
      const spine = storedSpine(id);
      const selection = [{ claimId: "clm_hiring01", reason: "They hire now." }];
      await invokeAgentTool("upsert_launch", { id, name: "Example Robotics", metadata: { writing: { spine: { ...spine, message: { ...(spine.message as Entry), selection } } } } });
      const { hash } = storedSpine(id);
      const variantId = await save(judge(draft(id, QUESTION), all("could_be_better", "REMARK")));
      await invokeAgentTool("materialize_variant", { variantId, approval: { by: "user", at: 100, evidence: EVIDENCE } });
      type Answer = Context & { niches: Array<{ id: string }>; launch: { audienceSpec: { nicheIds: string[] }; writing: { spine: { audience: { nicheIds: string[] }; message: Entry } } } };
      const answer = await read(id) as unknown as Answer;
      const seen = answer.launch.writing.spine;
      expect(seen.message.selection).toEqual([expect.objectContaining({ redacted: true })]);
      expect(await judgementOf(id, variantId)).toMatchObject({ status: "judged", reasonsHidden: true });
      const missing = [...answer.launch.audienceSpec.nicheIds, ...seen.audience.nicheIds].filter((nicheId) => !answer.niches.some((entry) => entry.id === nicheId));
      expect(missing).toEqual(["robotics-founders"]);
      expect(await invokeAgentTool("query_niches", { id: missing[0] })).toMatchObject({ total: 0, niches: [] });
      const change = place === "spine"
        ? { metadata: { writing: { spine: { ...seen, audience: { ...seen.audience, nicheIds: [known] } } } } }
        : { audienceSpec: { nicheIds: [known] } };
      await invokeAgentTool("upsert_launch", { id, name: "Example Robotics", ...change });
      expect(await reasonOf(id, variantId)).toBe("REMARK");
      expect(storedSpine(id).hash).toBe(hash);
      expect((storedSpine(id).message as Entry).selection).toEqual(selection);
      expect((await read(id)).variants.find((entry) => entry.id === variantId)).toMatchObject({ approvalState: "approved", auditStale: false, contentItemStatus: "approved" });
    });

    describe("a spine with something private, sent back as the agent reads it with one niche ID changed", () => {
      const approvedDraft = async (privateSource: Entry) => {
        const id = await launch({ sources: [NEWS_SOURCE, privateSource], spineNiches: ["robotics-founders"] });
        const spine = storedSpine(id);
        const claims = [...CLAIMS, { ...claim("clm_private1", "Private claim"), sourceId: privateSource.id, sensitivity: "private", includeInOutput: false }];
        const selection = [{ claimId: "clm_hiring01", reason: "They hire now." }, { sourceId: privateSource.id, reason: "Not needed." }];
        await invokeAgentTool("upsert_launch", { id, name: "Example Robotics", metadata: { writing: { spine: { ...spine, claims, message: { ...(spine.message as Entry), selection } } } } });
        const variantId = await save(judge(draft(id, QUESTION), all("could_be_better", "REMARK")));
        await invokeAgentTool("materialize_variant", { variantId, approval: { by: "user", at: 100, evidence: EVIDENCE } });
        const seen = (await read(id)).launch.writing.spine;
        const corrected = { ...seen, audience: { ...(seen.audience as Entry), nicheIds: [await niche("shared")] } };
        return { id, variantId, seen, before: storedSpine(id), send: () => invokeAgentTool("upsert_launch", { id, name: "Example Robotics", metadata: { writing: { spine: corrected } } }) };
      };
      const stateOf = async (id: string, variantId: string) => (await read(id)).variants.find((entry) => entry.id === variantId);

      it("keeps a private page, a private claim, the hash and the approval", async () => {
        const page = { id: "src_page0001", kind: "url", url: "https://example.com/private", title: "Private title", excerpt: "Private excerpt", retrievedAt: 10, sensitivity: PRIVATE };
        const { id, variantId, seen, before, send } = await approvedDraft(page);
        expect(JSON.stringify(seen)).not.toMatch(/Private (title|excerpt|claim)/);
        await send();
        const after = storedSpine(id);
        expect(JSON.stringify(after)).toMatch(/Private title.*Private excerpt.*Private claim/);
        expect({ ...after, audience: null }).toEqual({ ...before, audience: null });
        expect(after.audience).not.toEqual(before.audience);
        expect(await stateOf(id, variantId)).toMatchObject({ approvalState: "approved", auditStale: false, contentItemStatus: "approved" });
      });

      it("keeps a private note, a private claim, the hash and the approval", async () => {
        const { id, variantId, seen, before, send } = await approvedDraft(HIDDEN);
        expect(JSON.stringify(seen)).not.toMatch(/Hidden note|Private claim/);
        await send();
        expect({ ...storedSpine(id), audience: null }).toEqual({ ...before, audience: null });
        expect(await stateOf(id, variantId)).toMatchObject({ approvalState: "approved", auditStale: false, contentItemStatus: "approved" });
        await openSource(id, "src_hidden1");
        const { spine } = (await read(id)).launch.writing;
        await invokeAgentTool("upsert_launch", { id, name: "Example Robotics", metadata: { writing: { spine: { ...spine, audience: { nicheIds: [] } } } } });
        expect(storedSpine(id).hash).toBe(before.hash);
        expect(JSON.stringify(storedSpine(id).sources)).toContain("Hidden note");
        expect(await stateOf(id, variantId)).toMatchObject({ approvalState: "approved", auditStale: false });
      });
    });

    const SILENT = ["get_voice_profile", "query_goal_members", "get_persona", "get_persona_evidence", "query_niche_report", "query_cohort_reconciliation", "check_published_post"];
    it("gives the reasons out in no answer of the agent tools", async () => {
      const id = await launch({ sources: [NEWS_SOURCE, HIDDEN] });
      const spine = storedSpine(id);
      const selection = [{ claimId: "clm_hiring01", reason: "SELECTIONWORD" }, { sourceId: "src_hidden1", reason: "SECRETWORD" }];
      await invokeAgentTool("upsert_launch", { id, name: "Example Robotics", metadata: { writing: { spine: { ...spine, message: { ...(spine.message as Entry), selection } } } } });
      const variantId = await save(judge(draft(id, QUESTION), all("could_be_better", "SECRETWORD")));
      const answers: Record<string, unknown> = {
        materialize_variant: await invokeAgentTool("materialize_variant", { variantId, approval: { by: "user", at: 100, evidence: EVIDENCE } }),
      };
      const contentItemId = getVariantById(variantId)!.contentItemId!;
      const { id: contactId } = createContact({ name: "Sample Person" });
      const { id: orgId } = createOrg({ name: "Example Robotics" });
      const { id: eventId } = await invokeAgentTool("upsert_event", { name: "Sample Day" }) as { id: string };
      const { id: jobId } = createPublishJob({ contentItemId, payload: { text: QUESTION, platforms: ["x"], mediaAssetIds: [], composedAt: 10 }, platforms: ["x"] });
      await invokeAgentTool("create_simulation_run", { variantId, populationSpec: {} }).catch(() => null);
      const known: Entry = {
        contentItemId, variantId, launchId: id, contactId, orgId, eventId, jobId, targetId: "target-x", nodeType: "variant", nodeId: variantId,
        includeLocalOnly: true, includeMetrics: true, includeAgents: true, includeTranscripts: true,
      };
      const silent: string[] = [];
      for (const [name, tool] of Object.entries(AGENT_TOOLS)) {
        // The search by meaning needs a model; its answer has IDs, scores and labels only.
        if (!/^(get|list|query|find|check)_/.test(name)) continue;
        const schema = tool.schema as unknown as { shape?: Record<string, ZodTypeAny>; _def: { schema?: { shape: Record<string, ZodTypeAny> } } };
        const fields = Object.entries(schema.shape ?? schema._def.schema?.shape ?? {}).filter(([field]) => field in known);
        const input = (wanted: (field: string, type: ZodTypeAny) => boolean) =>
          Object.fromEntries(fields.filter(([field, type]) => wanted(field, type)).map(([field]) => [field, known[field]]));
        // Without any filter first: one more ID could empty the answer.
        const inputs = [input((_, type) => !type.isOptional()), input((field, type) => !type.isOptional() || field.startsWith("include")), input(() => true)];
        const got = await Promise.all(inputs.map((sent) => invokeAgentTool(name, sent).catch(() => null)));
        got.forEach((answer, index) => { answers[`${name} ${index}`] = answer; });
        if (got.every((answer) => answer === null || Object.keys(answer as Entry).join() === "error")) silent.push(name);
      }
      // These read something else, by an ID that doesn't exist here. A new tool has to answer or to stand in this list.
      expect(silent).toEqual(SILENT);
      Object.assign(answers, {
        upsert_launch: await invokeAgentTool("upsert_launch", { id, name: "Example Robotics", includeLocalOnly: true }),
        approve_launch_evidence: await openSource(id, "src_news01").catch(() => null),
        revoke_variant_approval: await invokeAgentTool("revoke_variant_approval", { variantId, reason: "user" }),
      });
      expect(Object.entries(answers).filter(([, answer]) => JSON.stringify(answer ?? null).includes("SECRETWORD")).map(([name]) => name)).toEqual([]);
      // The variant is in the answer, so there was something to leave out.
      const { gtm } = answers["get_content 1"] as { gtm: { variant: { metadata: { writing: Entry } } } };
      expect(gtm.variant.metadata.writing).toMatchObject({ surface: "x/post", audit: { verdict: "pass" } });
      expect(gtm.variant.metadata.writing).not.toHaveProperty("textJudgement");
      // So do these answers name the draft, its launch, its item or its job.
      for (const [name, named] of [["query_content", contentItemId], ["get_writing_context", variantId], ["query_launches", variantId], ["query_graph", variantId], ["get_publish_job", jobId]]) {
        expect({ name, named: JSON.stringify([0, 1, 2].map((index) => answers[`${name} ${index}`])).includes(named) }).toEqual({ name, named: true });
      }
    });

    it("shows no judgement of a private launch without the flag", async () => {
      const id = await launch({ scope: "local_only" });
      const variantId = await save(judge(draft(id, QUESTION), all("could_be_better", "SECRETWORD")));
      expect(await judgementOf(id, variantId)).toBeNull();
    });
  });

  it("shows the operator the whole judgement on the run page, also with a source that is hidden from the agent", async () => {
    const id = await launch({ sources: [source("src_news01", NEWS), source("src_hidden1", "Hidden note", PRIVATE)] });
    const variantId = await save(judge(draft(id, QUESTION), { ...all("good"), reader: { mark: "could_be_better", reason: "Ask about the first week." } }));
    const metadata = JSON.parse(getLaunchById(id)!.metadata ?? "{}") as { writing: Entry };
    metadata.writing.composition = {
      schemaVersion: 1, workflowRunId: "run-page", templateId: null, consumer: "contact_relationship_nurture", mandate: "assist_only", surfaces: ["x/post"], stampedAt: 10,
    };
    db.update(launches).set({ metadata: JSON.stringify(metadata) }).where(eq(launches.id, id)).run();
    expect(await judgementOf(id, variantId)).toMatchObject({ status: "judged", reasonsHidden: true });
    const [proposal] = listWorkflowRunProposals("run-page").proposals as ValidWorkflowRunProposal[];
    expect(proposal).toMatchObject({ valid: true, variantId, audit: { verdict: "pass" }, textJudgement: { status: "judged", purpose: "question", voiceFile: "read", counted: { repeated: [] } } });
    expect(proposal.textJudgement.reasonsHidden).toBeUndefined();
    expect(mark(proposal.textJudgement, "reader")).toEqual({ point: "reader", mark: "could_be_better", reason: "Ask about the first week." });
  });

  it("needs a reason for a weak mark, every point, and a VOICE.md for the voice", async () => {
    const id = await launch();
    const { writing } = draft(id, QUESTION).metadata;
    const build = (points: Entry, voiceText: string | null = "Warm.", purpose = "question") => () => helper.buildJudgement(writing, points, { purpose, voiceText, at: 30 });
    expect(build(all("could_be_better"))).toThrow("could_be_better needs a reason");
    expect(build(all("not_sure", " "))).toThrow("not_sure needs a reason");
    expect(build({ ...all("good"), score: { mark: "good" } })).toThrow("Unknown points: score");
    expect(build({ tone: { mark: "good" } })).toThrow("missing: reader");
    expect(build(all("good"), "Warm.", "sale")).toThrow("--purpose");
    const { voice: _voice, ...others } = all("good");
    for (const none of [null, "", " \n"]) {
      expect(build(all("good"), none)).toThrow("leave out the point voice");
      expect(build(others, none)()).toMatchObject({ voiceFile: "none" });
    }
    expect(build(others)).toThrow("missing: voice");
    const input = draft(id, QUESTION);
    input.metadata.writing.textJudgement = build(others, null)();
    const view = await judgementOf(id, await save(input));
    expect(view?.voiceFile).toBe("none");
    expect(mark(view, "voice")).toEqual({ point: "voice", mark: "not_judged", reason: null });
    // Naming no voice profile is another statement.
    expect((input.metadata.writing.audit.voice as Entry).status).toBe("none");
  });

  describe("the examples of the issue", () => {
    it("right facts that the reader knows: a clean audit next to a remark", async () => {
      const id = await launch();
      const recap = "Congrats on having raised $12 million, the 340 customers and hiring your first ten engineers!";
      const input = judge(draft(id, recap, CLAIMS.map((entry) => entry.id)), { ...all("good"), reader: { mark: "could_be_better", reason: "They know all of this. Ask about the open roles." } }, "greeting");
      expect(helper.countText(input.metadata.writing, storedSpine(id), "greeting")).toMatchObject({ usedBeyondNeeded: ["clm_funding1", "clm_customer"] });
      expect(input.metadata.writing.audit).toMatchObject({ verdict: "pass", findings: [] });
      expect(mark(await judgementOf(id, await save(input)), "reader")).toMatchObject({ mark: "could_be_better" });
    });

    it("short but unsupported: a good length lifts no block", async () => {
      const id = await launch();
      const text = "We cut onboarding time in half. Worth a call?";
      const input = judge(draft(id, text, [], { invented: [{ text: "cut onboarding time in half", location: { unit: 0 } }] }), all("good"), "proposal");
      const variantId = await save(input);
      expect(storedWriting(variantId)).toMatchObject({ audit: { verdict: "block" }, approval: { riskTier: "high", state: "pending" } });
      expect(mark(await judgementOf(id, variantId), "length")).toMatchObject({ mark: "good" });
    });

    it("the right voice with empty praise: the voice is good, the use isn't", async () => {
      const id = await launch();
      const input = judge(draft(id, "Love what you're building. Truly inspiring!", []), { ...all("good"), reader: { mark: "could_be_better", reason: "It would fit anybody." } }, "greeting");
      const view = await judgementOf(id, await save(input));
      expect([mark(view, "voice")?.mark, mark(view, "reader")?.mark]).toEqual(["good", "could_be_better"]);
    });

    it("a useful question that names no offering: good without a next step", async () => {
      const id = await launch();
      const input = judge(draft(id, QUESTION), all("good"));
      expect(helper.countText(input.metadata.writing, storedSpine(id), "question")).toEqual({ characters: QUESTION.length, lengthGuide: null, repeated: [], usedBeyondNeeded: [] });
      expect((await judgementOf(id, await save(input)))?.points.every((entry) => entry.mark === "good")).toBe(true);
    });
  });
});
