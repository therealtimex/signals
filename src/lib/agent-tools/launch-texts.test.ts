// #8: the free texts of a launch can quote anything that their writer had read, so an agent reads them only
// while everything that was private when they were stored is open to it. The tests go through the real tools.
import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/lib/db/client";
import { browserConnections, contentItems, launches, niches, platformTargets } from "@/lib/db/schema";
import { createContentItem } from "@/lib/db/queries/content";
import { getLaunchById, getLaunchWithDetails, upsertLaunch } from "@/lib/db/queries/launches";
import { getVariantById } from "@/lib/db/queries/variants";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { serializeLaunch } from "@/lib/serializers/gtm";
import { evidenceSpineSchema, preservedClaimSchema } from "@/lib/writing/contracts";
import { CLAIM_WITHOUT_TEXT, SPINE_TEXTS } from "@/lib/writing/launch-texts";
import { resetCoreTables } from "@/test/db";

type Entry = Record<string, unknown>;
type Spine = Entry & { id: string; hash: string; sources: Entry[]; claims: Entry[]; message: Entry; audience: Entry };
type Context = { launch: Entry & { writing: Entry & { evidenceRevision: string; spine: Spine } }; sources: Entry[]; variants: Array<Entry & { id: string }>; message?: string };
type Answer = { id: string; message: string; texts?: { hidden?: string[]; replaced?: string[]; waitingForApproval?: string[]; stayed?: string[] } };

const SKILL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../.claude/skills/signals-writing");
const helper = createRequire(import.meta.url)(path.join(SKILL_DIR, "scripts/writing-cli.cjs")) as {
  measure(surface: string, input: { texts: string[] }): { units: Entry; hard: Entry };
  deriveClaims(spine: Entry, claimMap: Entry[], judged?: Entry): Entry;
  deriveVerdict(audit: Entry, spine: Entry): string;
  buildJudgement(writing: Entry, points: Entry, options: { purpose: string; voiceText: string | null; at: number }): Entry;
  precheck(variant: Entry, spine: Entry): { ok: boolean; problems: Entry[]; notes?: Array<Entry & { reason: string; text?: string }> };
};

const PUBLIC = { level: "public", reason: "public_default" };
const PRIVATE = { level: "private", reason: "user_marked" };
const EVIDENCE = { kind: "thread_message", workspaceSlug: "w", threadSlug: "t", note: "yes" };
const APPROVED = { ...PRIVATE, contextApproval: { by: "user", at: 100, evidence: EVIDENCE } };
const FLAG = { includeLocalOnly: true };
const NEWS = { id: "src_news0001", kind: "note", text: "Example Robotics is hiring ten engineers.", enteredAt: 10, sensitivity: PUBLIC };
const HIDDEN = { id: "src_hidden01", kind: "note", text: "Hidden note", enteredAt: 10, sensitivity: PRIVATE };
const CLAIM = { id: "clm_hiring01", kind: "fact", text: "hiring ten engineers", sourceId: NEWS.id, verbatimRequired: false, sensitivity: "public", includeInOutput: true };
const TEXTS = {
  message: {
    core: "SECRET core", supporting: ["SECRET point"], opinion: ["SECRET opinion"], cta: { intent: "reply", text: "SECRET cta" },
    proofClaimIds: [CLAIM.id], selection: [{ claimId: CLAIM.id, reason: "SECRET reason" }],
  },
  audience: { nicheIds: [] as string[], cohortLabel: "SECRET cohort", personaHints: ["SECRET hint"] },
};
const IDS = ["message.core", "message.supporting", "message.opinion", "message.cta.text", "audience.cohortLabel", "audience.personaHints", "message.selection"];
const NAME = { name: "Example Robotics" };

const spineOf = (sources: Entry[], over: Entry = {}) => ({
  schemaVersion: 1, id: "spn_text0001", launchId: "placeholder", goal: "replies", sources, claims: [CLAIM], ...structuredClone(TEXTS),
  extractedBy: { at: 10 }, hash: "replaced", ...over,
});
const send = (input: Entry) => invokeAgentTool("upsert_launch", { ...NAME, ...input }) as Promise<Answer>;
const write = (id: string, writing: Entry, over: Entry = {}) => send({ id, name: getLaunchById(id)!.name, ...over, metadata: { writing } });
async function launch({ sources = [NEWS], spineSources = [NEWS], spine = {}, over = {}, legacy = false }: { sources?: Entry[]; spineSources?: Entry[]; spine?: Entry; over?: Entry; legacy?: boolean } = {}) {
  return (await send({
    ...over,
    metadata: { writing: {
      ...(legacy ? {} : { schemaVersion: 1 }), goal: "replies", surfaces: [{ platform: "x", surface: "x/post", targetId: "target-x" }], sources,
      spine: spineOf(spineSources, spine), voiceProfile: null, voicePrecedence: "voice_first", approvalPolicy: "explicit",
      runs: [{ workflowRunId: "run-1", mode: "draft", startedAt: 10 }],
    } },
  })).id;
}
const read = (id: string, flag: Entry = {}) => invokeAgentTool("get_writing_context", { launchId: id, ...flag }) as Promise<Context>;
const viewed = async (id: string, flag: Entry = {}) => (await read(id, flag)).launch.writing.spine;
const stored = (id: string) => JSON.parse(getLaunchById(id)!.metadata ?? "{}").writing as Entry & { spine: Spine; sources: Entry[]; textRecord?: Record<string, { private: string[] }> };
const approve = async (id: string, ...sourceIds: string[]) => invokeAgentTool("approve_launch_evidence", {
  launchId: id, evidenceRevision: (await read(id, FLAG)).launch.writing.evidenceRevision,
  context: { sourceIds, approval: { by: "user", at: 100, evidence: EVIDENCE } },
});
const niche = async (scope = "local_only") => (await invokeAgentTool("upsert_niche", { name: `Niche ${scope}`, description: "Hidden", scope }) as { id: string }).id;
const privateItem = async () => {
  const other = await invokeAgentTool("upsert_launch", { name: "Private", scope: "local_only" }) as { id: string };
  return createContentItem({
    body: "Private draft", title: "Private title", contentType: "post", status: "draft", origin: "authored", platformData: JSON.stringify({ writing: { launchId: other.id } }),
  } as Parameters<typeof createContentItem>[0]).id;
};
const briefEntry = (launchId: string, sensitivity: Entry = PRIVATE) => ({ id: "src_brief001", kind: "brief", launchId, sensitivity });

/** A draft as an agent makes it: from the spine that it was shown. */
function draftFrom(spine: Spine, launchId: string, text = "You are hiring ten engineers. How will they get set up?") {
  const claimMap = [{ claimId: CLAIM.id, present: true, unit: 0, verbatim: false }];
  const { units, hard } = helper.measure("x/post", { texts: [text] });
  const audit: Entry = {
    schemaVersion: 1, auditedAt: 20, auditor: { kind: "agent", skillVersion: "1.0.0" }, overlay: { id: "overlay:x", version: 1 }, core: { version: 1 },
    findings: [], claims: helper.deriveClaims(spine, claimMap, {}), hard, voice: { status: "none", skipped: [] }, heuristics: { applied: [], conflicts: [], skippedForVoice: [] },
  };
  audit.verdict = helper.deriveVerdict(audit, spine);
  return {
    launchId, body: text,
    generationMetadata: { schemaVersion: 1, kind: "signals-writing", mode: "draft", model: "m", skill: { name: "signals-writing", version: "1.0.0" }, agent: { workflowRunId: "run-1" }, requestHash: `r-${text}`, generatedAt: 20 },
    metadata: { writing: {
      schemaVersion: 1, platform: "x", surface: "x/post", targetId: "target-x", goal: "replies", formulaId: "x/post/data-point@1", overlay: { id: "overlay:x", version: 1 }, core: { version: 1 },
      voiceProfile: null, voicePrecedence: "voice_first", spine: { id: spine.id, hash: spine.hash }, units, claimMap, audit, lineage: { sourceIds: [NEWS.id] },
    } as Entry },
  };
}

const hiddenIn = (spine: Spine) => {
  const found: string[] = [];
  const walk = (value: unknown, at: string[]) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    for (const [key, inner] of Object.entries(value)) {
      if (key.endsWith("Redacted") && inner === true) found.push([...at, key.slice(0, -"Redacted".length)].join("."));
      else walk(inner, [...at, key]);
    }
  };
  walk({ message: spine.message, audience: spine.audience }, []);
  if ((spine.message.selection as Entry[] | undefined)?.some((entry) => entry.redacted)) found.push("message.selection");
  return found.sort();
};
const ALL = [...IDS].sort();
const expectShown = (spine: Spine) => {
  expect(hiddenIn(spine)).toEqual([]);
  expect(spine.message).toEqual(TEXTS.message);
  expect(spine.audience).toMatchObject({ cohortLabel: "SECRET cohort", personaHints: ["SECRET hint"] });
};

describe("texts of a launch that can quote something private (#8)", () => {
  beforeEach(() => {
    resetCoreTables();
    db.insert(browserConnections).values({ id: "connection-1", sessionName: "texts-test", kind: "dedicated", status: "active" }).run();
    db.insert(platformTargets).values({ id: "target-x", connectionId: "connection-1", platform: "x", kind: "profile", name: "x", capabilities: "[]", status: "active" }).run();
  });

  it("shows them in a launch without anything private, with and without the flag", async () => {
    const id = await launch();
    expectShown(await viewed(id));
    expectShown(await viewed(id, FLAG));
  });

  const cases: Array<{ name: string; make: () => Promise<string>; needsFlag?: true; open?: (id: string) => Promise<unknown> }> = [
    { name: "a private source of the launch", make: () => launch({ sources: [NEWS, HIDDEN] }), open: (id) => approve(id, HIDDEN.id) },
    { name: "a private source that only the spine has", make: () => launch({ spineSources: [NEWS, HIDDEN] }), open: (id) => approve(id, HIDDEN.id) },
    { name: "a private brief", make: async () => launch({ over: { brief: "Hidden brief" }, sources: [NEWS, briefEntry("not-known-yet")] }), open: (id) => approve(id, "src_brief001") },
    { name: "a private brief that only the spine names", make: async () => launch({ over: { brief: "Hidden brief" }, spineSources: [NEWS, briefEntry("not-known-yet")] }), open: (id) => approve(id, "src_brief001") },
    { name: "a private niche of the launch", make: async () => launch({ over: { audienceSpec: { nicheIds: [await niche()] } } }), needsFlag: true },
    { name: "a private niche of the spine", make: async () => launch({ spine: { audience: { ...TEXTS.audience, nicheIds: [await niche()] } } }), needsFlag: true },
    { name: "an item of another, private launch", make: async () => launch({ sources: [NEWS, { id: "src_item0001", kind: "content_item", contentItemId: await privateItem(), sensitivity: PUBLIC }] }), needsFlag: true },
    { name: "a private launch", make: () => launch({ over: { scope: "local_only" }, sources: [{ ...NEWS, sensitivity: APPROVED }], spineSources: [{ ...NEWS, sensitivity: APPROVED }] }), needsFlag: true },
  ];

  it.each(cases)("leaves out each of them while $name is hidden", async ({ name, make, needsFlag, open }) => {
    const id = await make();
    // The reasons for a source or claim of the spine follow their own source (#551).
    const expected = name.endsWith("only the spine has") ? ALL.filter((text) => text !== "message.selection") : ALL;
    const hidden = await read(id);
    expect(hiddenIn(hidden.launch.writing.spine)).toEqual(expected);
    if (expected === ALL) expect(JSON.stringify(hidden)).not.toContain("SECRET");
    expect(hidden.launch.writing.spine.message).toMatchObject({ core: null, coreRedacted: true, proofClaimIds: [CLAIM.id], cta: { intent: "reply", text: null, textRedacted: true } });
    expect(JSON.stringify(await read(id, { includeSources: false }))).not.toMatch(/SECRET (core|point|opinion|cta|cohort|hint)/);
    if (!needsFlag) expect(hiddenIn(await viewed(id, FLAG))).toEqual(expected);
    await open?.(id);
    expectShown(await viewed(id, needsFlag ? FLAG : {}));
  });

  it("hides a claim whose private source stands only in the launch's list, in a launch without a schema version", async () => {
    const claims = [CLAIM, { ...CLAIM, id: "clm_hidden01", text: "SECRET claim", sourceId: HIDDEN.id, locator: "SECRET locator" }];
    const id = await launch({ legacy: true, sources: [NEWS, HIDDEN], spine: { claims } });
    expect((await viewed(id)).claims[1]).toMatchObject({ id: "clm_hidden01", text: null, redacted: true, locator: null, locatorRedacted: true });
    expect((await viewed(id)).claims[0]).toEqual(stored(id).spine.claims[0]);
    await write(id, { spine: await viewed(id) });
    expect(stored(id).spine.claims[1]).toMatchObject({ text: "SECRET claim", locator: "SECRET locator" });
    expect(JSON.stringify(stored(id).spine)).not.toMatch(/edacted/);
    await approve(id, HIDDEN.id);
    expect((await viewed(id)).claims[1]).toMatchObject({ text: "SECRET claim", locator: "SECRET locator" });
  });

  describe("the run goes on", () => {
    const seed = () => launch({ sources: [NEWS, HIDDEN], over: { brief: "The brief" } });

    it("lets the writer of the texts reach a draft, and tells it once what waits for the person", async () => {
      const answer = await send({
        brief: "The brief",
        metadata: { writing: { schemaVersion: 1, goal: "replies", surfaces: [{ platform: "x", surface: "x/post", targetId: "target-x" }], sources: [NEWS, HIDDEN], spine: spineOf([NEWS]), voiceProfile: null, voicePrecedence: "voice_first", approvalPolicy: "explicit", runs: [{ workflowRunId: "run-1", mode: "draft", startedAt: 10 }] } },
      });
      expect(answer.texts).toEqual({ hidden: expect.arrayContaining(IDS), waitingForApproval: [HIDDEN.id] });
      expect(answer.message).toContain(`approval of ${HIDDEN.id}. When the person has approved, record it`);
      expect(answer.message).toContain("A draft doesn't need them.");
      expect(JSON.stringify(answer)).not.toContain("SECRET");
      const input = draftFrom(await viewed(answer.id), answer.id);
      expect(helper.precheck(input, await viewed(answer.id))).toMatchObject({ ok: true, problems: [] });
      const { id: variantId } = await invokeAgentTool("upsert_variant", input) as { id: string };
      await invokeAgentTool("materialize_variant", { variantId, approval: { by: "user", at: 100, evidence: EVIDENCE } });
      expect(getVariantById(variantId)!.contentItemId).toBeTruthy();
    });

    it("lets an agent that takes over reach a draft while nobody answers, and leaves the stored texts as they are", async () => {
      const id = await seed();
      const spine = await viewed(id);
      const before = getLaunchById(id)!.metadata;
      const input = draftFrom(spine, id);
      // The formula has a slot from the core. The agent fills it with its own wording, as the skill says.
      const formula = readFileSync(path.join(SKILL_DIR, "overlays/x.md"), "utf8").split("```").find((block) => block.includes(`"${input.metadata.writing.formulaId as string}"`));
      expect(formula).toContain("message.core");
      const checked = helper.precheck(input, spine);
      expect(checked).toMatchObject({ ok: true, problems: [] });
      expect(checked.notes!.filter((note) => note.reason === "launch_text_hidden").map((note) => note.text).sort()).toEqual(hiddenIn(spine).filter((text) => text !== "message.selection"));
      const { id: variantId } = await invokeAgentTool("upsert_variant", input) as { id: string };
      const shown = (await read(id)).variants.find((entry) => entry.id === variantId)!;
      expect(shown).toMatchObject({ approvalState: "pending", auditStale: false, facts: { needed: [{ claimId: CLAIM.id, text: CLAIM.text, reason: null, use: "used" }] } });
      expect(getLaunchById(id)!.metadata).toBe(before);
      // It may also store the spine as it read it, and still nothing changes.
      const answer = await write(id, { spine });
      expect(answer.texts?.replaced).toBeUndefined();
      expect(stored(id).spine).toEqual(JSON.parse(before!).writing.spine);
      await approve(id, HIDDEN.id);
      expectShown(await viewed(id));
    });

    it("says that a hidden text was replaced, and shows the new one to the next agent", async () => {
      const id = await seed();
      const answer = await write(id, { spine: { message: { core: "Ask about the setup." } } });
      expect(answer.texts).toMatchObject({ replaced: ["message.core"] });
      expect(answer.message).toContain("The earlier texts are gone.");
      const { message } = await viewed(id);
      expect(message).toMatchObject({ core: "Ask about the setup.", supporting: null, supportingRedacted: true });
      expect(message).not.toHaveProperty("coreRedacted");
      expect(stored(id).spine.message).toMatchObject({ supporting: TEXTS.message.supporting, cta: TEXTS.message.cta });
    });

    it("keeps a new text hidden when its call brings the private source or a claim from it", async () => {
      const id = await seed();
      await write(id, { sources: [NEWS, HIDDEN], spine: { message: { core: "Another core" } } });
      expect((await viewed(id)).message.core).toBeNull();
      const other = await seed();
      await write(other, { spine: { sources: [NEWS, HIDDEN], claims: [CLAIM, { ...CLAIM, id: "clm_hidden01", sourceId: HIDDEN.id, text: "Hidden claim", sensitivity: "private", includeInOutput: false }], message: { core: "Another core" } } });
      expect((await viewed(other)).message.core).toBeNull();
    });

    it("says nothing about texts when there is nothing to say", async () => {
      const id = await launch();
      expect(await write(id, { sources: [NEWS] })).toEqual(expect.objectContaining({ message: "Launch upserted." }));
      expect(await send({ id })).not.toHaveProperty("texts");
    });
  });

  describe("sent back as an agent reads them", () => {
    it.each([["with", false], ["without", true]] as const)("changes nothing in a launch %s a schema version", async (_name, legacy) => {
      const claims = [CLAIM, { ...CLAIM, id: "clm_hidden01", text: "Hidden claim", sourceId: HIDDEN.id, sensitivity: "private", includeInOutput: false, locator: "line 3" }];
      const id = await launch({ legacy, sources: [NEWS, HIDDEN], spineSources: [NEWS, HIDDEN], spine: { claims } });
      const before = stored(id);
      for (const strip of [false, true]) {
        const spine = structuredClone(await viewed(id));
        expect(spine.message.core).toBeNull();
        // Some agents take the marks for a mistake and leave them out.
        if (strip) for (const part of [spine.message, spine.audience, spine.message.cta as Entry]) for (const key of Object.keys(part)) if (key.endsWith("Redacted")) delete part[key];
        await write(id, { spine });
        expect(stored(id)).toEqual(before);
      }
      const { message: { selection }, audience: _audience, ...rest } = await viewed(id);
      await write(id, { spine: { ...rest, message: { proofClaimIds: [CLAIM.id], selection }, audience: { nicheIds: [] } } });
      expect(stored(id).spine).toEqual(before.spine);
    });

    it("keeps the text of a hidden note, and never opens it", async () => {
      const id = await launch({ sources: [NEWS, HIDDEN] });
      const before = stored(id).sources;
      const sources = (await read(id)).sources.map(({ redacted: _mark, ...entry }) => entry);
      expect(sources[1]).not.toHaveProperty("text");
      await write(id, { sources });
      expect(stored(id).sources).toEqual(before);
      await write(id, { sources: [sources[0], { ...sources[1], sensitivity: APPROVED }] });
      expect((await read(id)).sources[1]).toMatchObject({ redacted: true });
      expect((stored(id).sources[1].sensitivity as Entry).contextApproval).toBeUndefined();
      expect((await write(id, { sources: [sources[0], { ...sources[1], sensitivity: PUBLIC }] })).message).toContain(`These sources stay private: ${HIDDEN.id}.`);
      expect((await read(id)).sources[1]).toMatchObject({ redacted: true });
      await expect(write(id, { sources: [NEWS, { ...sources[1], id: "src_new00001" }] })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
      expect(stored(id).sources).toEqual(before);
    });

    it.each([["with", false], ["without", true]] as const)("takes a note without its text only when it is hidden, %s a schema version", async (_name, legacy) => {
      const bare = ({ text: _text, ...note }: Entry) => note;
      const refused = { code: "VALIDATION_ERROR", details: { reason: "note_text_required" } };
      const id = await launch({ legacy, sources: [NEWS, HIDDEN] });
      await write(id, { sources: [NEWS, bare(HIDDEN)] });
      const before = stored(id);
      expect(before.sources[1]).toMatchObject({ text: HIDDEN.text });
      for (const note of [bare(NEWS), { ...bare(NEWS), sensitivity: PRIVATE }, { ...bare(HIDDEN), id: "src_new00001" }]) {
        await expect(write(id, { sources: [note, HIDDEN] })).rejects.toMatchObject(refused);
      }
      await expect(launch({ legacy, sources: [bare(HIDDEN)] })).rejects.toMatchObject(refused);
      // An approved note is read with its text, and one that stands only in the spine's list counts too.
      await approve(id, HIDDEN.id);
      await expect(write(id, { sources: [NEWS, bare(HIDDEN)] })).rejects.toMatchObject(refused);
      const other = await launch({ legacy, sources: [], spineSources: [NEWS, HIDDEN] });
      await write(other, { sources: [bare(HIDDEN)] });
      expect(stored(other).sources[0]).toMatchObject({ text: HIDDEN.text });
      await expect(write(other, { sources: [bare(NEWS)] })).rejects.toMatchObject(refused);
      expect(stored(id).sources.map(({ text }) => text)).toEqual(before.sources.map(({ text }) => text));
    });

    it("keeps the proof from the offering, with the locator hidden", async () => {
      const claims = [{ ...CLAIM, sourceId: HIDDEN.id, sensitivity: "private", outputApproval: { by: "user", at: 100, evidence: EVIDENCE }, locator: "offering:setup#proof[0]" }];
      const id = await launch({ sources: [NEWS, HIDDEN], spineSources: [NEWS, HIDDEN], spine: { claims } });
      const spine = await viewed(id);
      expect(spine.claims[0]).toMatchObject({ text: null, locator: null, locatorRedacted: true });
      const { id: variantId } = await invokeAgentTool("upsert_variant", draftFrom(spine, id)) as { id: string };
      const proof = async () => ((await read(id)).variants.find((entry) => entry.id === variantId)!.facts as { sellerProof: Entry[] }).sellerProof;
      expect(await proof()).toEqual([{ claimId: CLAIM.id, text: null, inOffering: null }]);
      await write(id, { spine });
      expect(stored(id).spine.claims[0].locator).toBe("offering:setup#proof[0]");
      await approve(id, HIDDEN.id);
      expect(await proof()).toEqual([{ claimId: CLAIM.id, text: CLAIM.text, inOffering: false }]);
    });
  });

  describe("after something private is taken off or changed", () => {
    const gone: Array<{ name: string; make: () => Promise<string>; remove: (id: string) => Promise<unknown> | unknown; flag?: Entry }> = [
      { name: "a source", make: () => launch({ sources: [NEWS, HIDDEN] }), remove: (id) => write(id, { sources: [NEWS] }) },
      { name: "an approved source", make: async () => launch({ sources: [NEWS, { ...HIDDEN, sensitivity: APPROVED }] }), remove: (id) => write(id, { sources: [NEWS] }) },
      { name: "a niche", make: async () => launch({ over: { audienceSpec: { nicheIds: [await niche()] } } }), remove: (id) => send({ id, audienceSpec: { nicheIds: [] } }) },
      { name: "a deleted niche", make: async () => launch({ over: { audienceSpec: { nicheIds: [await niche()] } } }), remove: () => db.delete(niches).run(), flag: FLAG },
      { name: "a deleted item", make: async () => launch({ sources: [NEWS, { id: "src_item0001", kind: "content_item", contentItemId: await privateItem(), sensitivity: PUBLIC }] }), remove: (id) => { db.delete(contentItems).run(); return write(id, { sources: [NEWS] }); }, flag: FLAG },
      { name: "the brief", make: () => launch({ over: { brief: "Hidden brief" }, sources: [NEWS, briefEntry("not-known-yet")] }), remove: (id) => write(id, { sources: [NEWS, briefEntry(id, PUBLIC)] }, { brief: "Another brief" }) },
      { name: "the name of a private launch", make: () => launch({ over: { scope: "local_only" }, sources: [], spineSources: [], spine: { claims: [], message: { ...TEXTS.message, proofClaimIds: [] } } }), remove: async (id) => { await send({ id, name: "Another name", scope: "shared" }); await send({ id, name: "Another name" }); } },
      { name: "the audience of a private launch", make: () => launch({ over: { scope: "local_only", audienceSpec: { cohortLabel: "Hidden cohort" } }, sources: [], spineSources: [], spine: { claims: [], message: { ...TEXTS.message, proofClaimIds: [] } } }), remove: async (id) => { await send({ id, scope: "shared", audienceSpec: { cohortLabel: "Another cohort" } }); await send({ id }); } },
    ];

    it.each(gone)("keeps the texts hidden until they are written anew: $name", async ({ make, remove, flag = {} }) => {
      const id = await make();
      await remove(id);
      expect(JSON.stringify(await viewed(id, flag))).not.toMatch(/SECRET (core|point|opinion|cta|cohort|hint)/);
      // The same text sent once more is no new text, and one kept point keeps the whole list hidden.
      await write(id, { spine: { message: { core: TEXTS.message.core, supporting: [...TEXTS.message.supporting, "New point"] } } });
      expect((await viewed(id, flag)).message).toMatchObject({ core: null, supporting: null });
      await write(id, { spine: { message: { core: "New core", supporting: [] } } });
      expect((await viewed(id, flag)).message).toMatchObject({ core: "New core", supporting: [] });
    });

    it("shows them when a private launch is shared as it is, also after a later change of its name", async () => {
      const id = await launch({ over: { scope: "local_only", audienceSpec: { cohortLabel: "Founders" } }, sources: [], spineSources: [], spine: { claims: [], message: { ...TEXTS.message, proofClaimIds: [], selection: [] } } });
      await send({ id, scope: "shared" });
      expect(hiddenIn(await viewed(id))).toEqual([]);
      await send({ id, name: "Another name", audienceSpec: { cohortLabel: "Engineers" } });
      expect(hiddenIn(await viewed(id))).toEqual([]);
    });

    it("judges a text without a record by what is private now, and gives it a record with the next write", async () => {
      const id = await launch({ sources: [NEWS, HIDDEN] });
      const withoutRecord = () => {
        const metadata = JSON.parse(getLaunchById(id)!.metadata!);
        delete metadata.writing.textRecord;
        db.update(launches).set({ metadata: JSON.stringify(metadata) }).where(eq(launches.id, id)).run();
      };
      withoutRecord();
      expect((await viewed(id)).message.core).toBeNull();
      await write(id, { sources: [NEWS] });
      expect((await viewed(id)).message.core).toBeNull();
      withoutRecord();
      expect((await viewed(id)).message.core).toBe("SECRET core");
    });

    it("doesn't use a record for another text, as an earlier version of Signals can leave it", async () => {
      const id = await launch({ sources: [NEWS, HIDDEN] });
      await write(id, { sources: [NEWS] });
      const metadata = JSON.parse(getLaunchById(id)!.metadata!);
      metadata.writing.spine.message.core = "Written by an earlier version";
      db.update(launches).set({ metadata: JSON.stringify(metadata) }).where(eq(launches.id, id)).run();
      expect((await viewed(id)).message).toMatchObject({ core: "Written by an earlier version", supporting: null });
      await send({ id });
      expect((await viewed(id)).message).toMatchObject({ core: "Written by an earlier version", supporting: null });
    });
  });

  describe.each([["with", false], ["without", true]] as const)("a hidden source that a call names public, %s a schema version", (_name, legacy) => {
    const PAGE = { id: HIDDEN.id, kind: "url", url: "https://example.test/a", title: "SECRET title", excerpt: "SECRET excerpt", retrievedAt: 5, sensitivity: PRIVATE };
    const { title: _title, excerpt: _excerpt, ...page } = PAGE;
    const { text: _text, ...note } = HIDDEN;
    const claims = [CLAIM, { ...CLAIM, id: "clm_hidden01", text: "SECRET claim", sourceId: HIDDEN.id, sensitivity: "private", includeInOutput: false, locator: "SECRET locator" }];
    const make = (entry: Entry, scope = "shared") => launch({ legacy, over: { scope }, sources: [NEWS, entry], spineSources: [NEWS, entry], spine: { claims } });
    const sendSpine = async (id: string, entry: Entry, over: Entry = {}, bothLists = false) => {
      // Without a schema version a sent spine replaces the stored one.
      const rest = legacy ? await viewed(id) : {};
      return write(id, { ...(bothLists ? { sources: [NEWS, entry] } : {}), spine: { ...rest, sources: [NEWS, entry], ...over } });
    };

    it.each([
      ["a page without its text", PAGE, { ...page, sensitivity: PUBLIC }],
      ["a page with another text", PAGE, { ...page, excerpt: "Own text", sensitivity: PUBLIC }],
      ["a page with another text and no level", PAGE, { ...page, excerpt: "Own text", sensitivity: undefined }],
      ["another address", PAGE, { ...page, url: "https://example.test/b", sensitivity: PUBLIC }],
      ["another kind", PAGE, { ...HIDDEN, text: "Own text", sensitivity: PUBLIC }],
      ["a note without its text", HIDDEN, { ...note, sensitivity: PUBLIC }],
      ["a note with another text", HIDDEN, { ...note, text: "Own text", sensitivity: PUBLIC }],
    ])("stays private with its claims: %s", async (_case, before, entry) => {
      for (const scope of ["shared", "local_only"]) {
        const id = await make(before, scope);
        const answer = await sendSpine(id, entry);
        // In a private launch every source is private, so no level opens one.
        expect(answer.message).toMatch(scope === "shared" ? /These sources stay private: src_hidden\w+\. .*, or when a call sends/ : /These sources stay private: [^.]*src_hidden\w+\. Agents read them when the person approves them\./);
        for (const answered of [answer, await read(id), await read(id, { includeSources: false })]) expect(JSON.stringify(answered)).not.toMatch(/SECRET (title|excerpt|claim|locator)|Hidden note/);
        expect((await viewed(id)).claims[1]).toMatchObject({ text: null, redacted: true });
        expect(stored(id).spine.claims[1]).toMatchObject({ text: "SECRET claim" });
      }
    });

    it.each([["a page", PAGE], ["a note", HIDDEN]])("turns public with its text and those of its claims: %s", async (_case, entry) => {
      const id = await make(entry);
      const answer = await sendSpine(id, { ...entry, sensitivity: PUBLIC }, { claims, ...structuredClone(TEXTS) }, true);
      expect(answer.message).not.toContain("stay private");
      expect((await viewed(id)).claims[1]).toMatchObject({ text: "SECRET claim" });
    });

    it.each<[string, Entry, Entry[]]>([
      ["its own text twice", PAGE, [{ ...page, excerpt: "Own text", sensitivity: PUBLIC }, { ...page, excerpt: "Own text", sensitivity: PUBLIC }]],
      ["its own text as private, then as public", PAGE, [{ ...page, excerpt: "Own text", sensitivity: PRIVATE }, { ...page, excerpt: "Own text", sensitivity: PUBLIC }]],
      ["its own note as private, then as public", HIDDEN, [{ ...note, text: "Own text", sensitivity: PRIVATE }, { ...note, text: "Own text", sensitivity: PUBLIC }]],
      ["a file in its place, then as public", PAGE, [
        { id: HIDDEN.id, kind: "file", path: "own.txt", sensitivity: PRIVATE }, { id: HIDDEN.id, kind: "file", path: "own.txt", sensitivity: PUBLIC },
      ]],
    ])("keeps the claims hidden when a caller sends %s", async (_case, before, series) => {
      const id = await make(before);
      for (const entry of series) await sendSpine(id, entry).catch((error: { code?: string }) => expect(error.code).toBeDefined());
      expect((await viewed(id)).claims[1]).toMatchObject({ text: null, redacted: true });
      expect(JSON.stringify(await read(id))).not.toContain("SECRET claim");
    });

    it("keeps a claim from the private brief hidden when a call brings another brief", async () => {
      for (const next of ["src_brief001", "src_brief002"]) {
        const id = await launch({
          legacy, over: { brief: "SECRET brief" }, sources: [NEWS, briefEntry("not-known-yet")], spineSources: [NEWS, briefEntry("not-known-yet")],
          spine: { claims: [CLAIM, { ...claims[1], sourceId: "src_brief001" }] },
        });
        const entry = { ...briefEntry(id, PUBLIC), id: next };
        const rest = legacy ? await viewed(id) : {};
        await send({ id, brief: "Own brief", metadata: { writing: { sources: [NEWS, entry], spine: { ...rest, sources: [NEWS, entry] } } } })
          .catch((error: { code?: string }) => expect(error.code).toBeDefined());
        expect(JSON.stringify(await read(id))).not.toContain("SECRET claim");
      }
    });

    it("keeps a claim hidden when only the launch's list calls its source public", async () => {
      const id = await launch({ legacy, sources: [NEWS, { ...PAGE, excerpt: "Own text", sensitivity: PUBLIC }], spineSources: [NEWS, PAGE], spine: { claims } });
      const { sources: _sources, ...rest } = await viewed(id);
      await write(id, { spine: legacy ? rest : { goal: "likes" } });
      expect(JSON.stringify(await read(id))).not.toContain("SECRET claim");
    });

    describe("the answer's advice", () => {
      const byLevel = /or when a call sends/;
      const twoLists = (entry: Entry, over: Entry = {}) => launch({
        legacy, over, sources: [NEWS, entry], spineSources: [NEWS, entry],
        spine: { claims: [CLAIM, { ...claims[1], sourceId: entry.id }] },
      });
      /** What the call sends: the entry in the lists named, and the texts of its claim and of the launch when they are named. */
      const sendEntry = async (id: string, entry: Entry, parts: string[], over: Entry = {}, texts: Entry = TEXTS) => {
        const { sources: _sources, claims: read, ...rest } = await viewed(id);
        return send({ id, ...over, metadata: { writing: {
          ...(parts.includes("launch") ? { sources: [NEWS, entry] } : {}),
          spine: {
            ...(legacy ? { ...rest, sources: _sources } : {}), ...(parts.includes("spine") ? { sources: [NEWS, entry] } : {}),
            claims: parts.includes("claims") ? [CLAIM, { ...claims[1], sourceId: entry.id }] : read, ...(parts.includes("texts") ? structuredClone(texts) : {}),
          },
        } } });
      };
      const file = () => {
        const where = path.join(process.env.SIGNALS_DATA_DIR!, "own.txt");
        writeFileSync(where, "File text");
        return { id: HIDDEN.id, kind: "file", path: where, sensitivity: PRIVATE };
      };
      const post = () => ({
        id: HIDDEN.id, kind: "content_item", sensitivity: PRIVATE,
        contentItemId: createContentItem({ body: "Post", title: "Post", contentType: "post", status: "draft", origin: "authored" } as Parameters<typeof createContentItem>[0]).id,
      });
      const WHOLE = ["launch", "spine", "claims", "texts"];
      const without = (part: string) => WHOLE.filter((one) => one !== part);
      const waiting = "These texts were written while that was private: ";
      const kinds: Array<[string, () => Entry]> = [["a page", () => PAGE], ["a page without an excerpt", () => page], ["a note", () => HIDDEN], ["a file", file], ["a post", post]];

      it.each(kinds)("opens %s when a call follows it, and says the same again until then", async (_case, make) => {
        const entry = { ...make(), sensitivity: PUBLIC };
        let id = "";
        for (const missing of ["claims", "texts", "spine", "launch"]) {
          id = await twoLists({ ...entry, sensitivity: PRIVATE });
          const held = await sendEntry(id, entry, without(missing));
          expect(held.message).toContain(`These sources stay private: ${HIDDEN.id}.`);
          expect(held.message).toMatch(byLevel);
          expect(held.message).toContain("in each list that has them");
          const named = held.message.split(waiting)[1].split(". The same call")[0];
          for (const text of ["message.core", "message.cta.text", "audience.personaHints"]) expect(named).toContain(text);
          expect(held.message).toContain("write them anew when the person agrees, or ask the person for the approval");
          expect((await viewed(id)).message.core).toBeNull();
        }
        const opened = await sendEntry(id, entry, WHOLE);
        expect(opened.message).not.toContain("private:");
        const answer = await read(id);
        expect(answer.sources[1]).not.toHaveProperty("redacted");
        expect(answer.launch.writing.spine.claims[1]).toMatchObject({ text: "SECRET claim" });
        expectShown(answer.launch.writing.spine);
      });

      it.each(kinds)("opens %s when each text is written anew or left empty, and the person's approval opens it at once", async (_case, make) => {
        const entry = { ...make(), sensitivity: PUBLIC };
        const id = await twoLists({ ...entry, sensitivity: PRIVATE });
        const anew = { message: { core: "Own core", supporting: [], opinion: [], cta: { intent: "reply", text: "" }, selection: [] }, audience: { nicheIds: [], cohortLabel: "", personaHints: ["Own hint"] } };
        expect((await sendEntry(id, entry, WHOLE, {}, anew)).message).not.toContain("private:");
        const spine = await viewed(id);
        expect(hiddenIn(spine)).toEqual([]);
        expect(spine.message).toMatchObject({ core: "Own core", supporting: [] });
        expect(JSON.stringify(stored(id).spine)).not.toMatch(/SECRET (core|point|opinion|cta|cohort|hint|reason)/);
        const other = await twoLists({ ...entry, sensitivity: PRIVATE });
        await approve(other, HIDDEN.id);
        expectShown(await viewed(other));
      });

      it("doesn't advise to leave the core empty, and an empty one is refused with a schema version", async () => {
        const id = await twoLists(PAGE);
        const entry = { ...PAGE, sensitivity: PUBLIC };
        const held = await sendEntry(id, entry, without("texts"));
        expect(held.message).toContain("The same call has to send each of them, or, except for the core, an empty text or list in its place.");
        // The first read of a launch stores a key.
        await read(id);
        const before = stored(id);
        const sent = sendEntry(id, entry, WHOLE, {}, { ...TEXTS, message: { ...TEXTS.message, core: "" } });
        if (legacy) {
          expect((await sent).message).not.toContain("private:");
          expect((await viewed(id)).message.core).toBe("");
        } else {
          await expect(sent).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
          expect(stored(id)).toEqual(before);
        }
      });

      it("opens the brief when a call follows it", async () => {
        const id = await twoLists(briefEntry("not-known-yet"), { brief: "SECRET brief" });
        const entry = briefEntry(id, PUBLIC);
        // Each step leaves out one thing that the answer asks for.
        const brief = { brief: "SECRET brief" };
        const steps: Array<[string[], Entry]> = [[WHOLE, {}], [without("claims"), brief], [without("texts"), brief], [without("launch"), brief]];
        for (const [parts, over] of steps) {
          const held = await sendEntry(id, entry, parts, over);
          expect(held.message).toContain("The brief stays private as src_brief001.");
          expect(held.message).toMatch(/or when a call sends the brief's text together with this entry, level public in each list that has it, and claims/);
          expect(held.message).toContain(waiting);
          expect(held.message).not.toContain("These sources stay private");
          expect((await read(id)).launch).toMatchObject({ brief: null, writing: { spine: { message: { core: null } } } });
        }
        const opened = await sendEntry(id, entry, WHOLE, brief);
        expect(opened.message).not.toContain("stays private");
        expect((await read(id)).launch).toMatchObject({ brief: "SECRET brief" });
        expectShown(await viewed(id));
      });

      it.each(kinds)("keeps %s and its claim private when the entry becomes the launch's own brief", async (_case, make) => {
        for (const brief of [undefined, "A brief for everybody"]) {
          const id = await twoLists(make(), brief ? { brief } : {});
          const entry = { ...briefEntry(id, PUBLIC), id: HIDDEN.id };
          const held = await sendEntry(id, entry, ["launch", "spine"]);
          expect(held.message).toMatch(new RegExp(`stays? private(:| as) ${HIDDEN.id}`));
          expect((await viewed(id)).claims[1]).toMatchObject({ text: null, locator: null });
          expect((await viewed(id)).message.core).toBeNull();
          const opened = await sendEntry(id, entry, WHOLE, brief ? { brief } : {});
          expect(opened.message).not.toMatch(/stays? private/);
          expect((await viewed(id)).claims[1]).toMatchObject({ text: "SECRET claim" });
        }
      });

      it.each(kinds)("keeps the texts hidden when %s is taken off and comes back as public", async (_case, make) => {
        const entry = make();
        const id = await launch({ legacy, sources: [NEWS, entry], spineSources: [NEWS] });
        await write(id, { sources: [NEWS] });
        expect((await viewed(id)).message.core).toBeNull();
        const back = await write(id, { sources: [NEWS, { ...entry, sensitivity: PUBLIC }] });
        expect(back.message).toContain(`These sources stay private: ${HIDDEN.id}.`);
        expect((await viewed(id)).message.core).toBeNull();
        await approve(id, HIDDEN.id);
        expect((await viewed(id)).message.core).toBe("SECRET core");
      });

      it("names the brief when an entry without a level takes the place of a private source", async () => {
        const id = await twoLists(PAGE, { brief: "A brief for everybody" });
        const { sensitivity: _sensitivity, ...entry } = briefEntry(id);
        const held = await sendEntry(id, { ...entry, id: HIDDEN.id }, ["spine"]);
        expect(held.message).toContain(`The brief stays private as ${HIDDEN.id}.`);
        expect((await viewed(id)).claims[1]).toMatchObject({ text: null });
      });

      it("asks for the reasons of the selection too, when they were written with a private source of the launch's list", async () => {
        const list = [NEWS, { ...page, sensitivity: PUBLIC }];
        const { selection: _selection, ...message } = structuredClone(TEXTS.message);
        const call = async (selection: (read: Spine) => unknown) => {
          const id = await launch({ legacy, sources: [NEWS, page], spineSources: [NEWS] });
          const spine = await viewed(id);
          expect(spine.message.selection).toEqual([expect.objectContaining({ redacted: true })]);
          const sent = selection(spine);
          const answer = await write(id, { sources: list, spine: { ...(legacy ? spine : {}), audience: TEXTS.audience, message: { ...message, ...(sent === undefined ? {} : { selection: sent }) } } });
          return { id, answer };
        };
        for (const selection of [() => undefined, (read: Spine) => read.message.selection]) {
          const { id, answer } = await call(selection);
          expect(answer.message).toContain(`These sources stay private: ${HIDDEN.id}.`);
          expect(answer.message).toMatch(/written while that was private: [^:]*message\.selection/);
          expect(JSON.stringify(await read(id))).not.toContain("SECRET reason");
        }
        const { id, answer } = await call(() => TEXTS.message.selection);
        expect(answer.message).not.toContain("private:");
        expectShown(await viewed(id));
      });

      it("takes a new source as public, and hides the texts when an approved one gets another text", async () => {
        const id = await launch({ legacy, sources: [NEWS, PAGE], spineSources: [NEWS] });
        const fresh = await write(id, { sources: [NEWS, PAGE, { ...page, id: "src_fresh001", sensitivity: PUBLIC }] });
        expect(fresh.message).not.toContain("These sources stay private");
        expect(stored(id).sources[2]).toMatchObject({ sensitivity: { level: "public" } });
        await approve(id, HIDDEN.id);
        expectShown(await viewed(id));
        await write(id, { sources: [NEWS, { ...page, excerpt: "Own text", sensitivity: PUBLIC }] });
        expect((await read(id)).sources[1]).toMatchObject({ excerpt: "Own text", sensitivity: { level: "public" } });
        expect((await viewed(id)).message.core).toBeNull();
      });

      it("keeps the texts hidden while one of two entries under one ID is", async () => {
        const other = { ...page, url: "https://example.test/b" };
        for (const lists of [["launch"], ["spine"], ["launch", "spine"]]) {
          const id = await launch({ legacy, sources: [NEWS, { ...other, sensitivity: PUBLIC }], spineSources: [NEWS, page] });
          for (const entries of [[other], [page], [other, page]]) {
            const list = [NEWS, ...entries.map((entry) => ({ ...entry, sensitivity: PUBLIC }))];
            await write(id, { ...(lists.includes("launch") ? { sources: list } : {}), ...(lists.includes("spine") ? { spine: { ...(legacy ? await viewed(id) : {}), sources: list } } : {}) })
              .catch((error: { code?: string }) => expect(error.code).toBe("VALIDATION_ERROR"));
            expect((await viewed(id)).message.core).toBeNull();
          }
        }
      });

      it("names only the approval for an email, which no level opens", async () => {
        const { id: contentItemId } = createContentItem({
          body: "Mail text", title: "Mail title", contentType: "email", status: "imported", origin: "imported", direction: "inbound",
        } as Parameters<typeof createContentItem>[0]);
        const email = { id: HIDDEN.id, kind: "content_item", contentItemId };
        const id = await twoLists({ ...email, sensitivity: PRIVATE });
        const held = await sendEntry(id, { ...email, sensitivity: PUBLIC }, WHOLE);
        expect(held.message).toContain(`These sources stay private: ${HIDDEN.id}. Agents read them when the person approves them.`);
        expect(held.message).not.toMatch(byLevel);
        await approve(id, HIDDEN.id);
        expect((await viewed(id)).claims[1]).toMatchObject({ text: "SECRET claim" });
      });
    });

    it("turns public with another text when no claim is taken from the earlier one", async () => {
      for (const next of [[CLAIM], [CLAIM, { ...claims[1], text: "Own claim" }]]) {
        const id = await make(PAGE);
        const answer = await sendSpine(id, { ...page, excerpt: "Own text", sensitivity: PUBLIC }, { claims: next, ...structuredClone(TEXTS) }, true);
        expect(answer.message).not.toContain("stay private");
        expect((await viewed(id)).sources[1]).toMatchObject({ excerpt: "Own text", sensitivity: { level: "public" } });
        expect(JSON.stringify(await read(id))).not.toMatch(/SECRET (title|excerpt|claim)/);
        // The call brought the launch's texts as they were, so none of them waits for the earlier text of the page.
        expectShown(await viewed(id));
      }
    });
  });

  describe("with another wording of what the flag shows", () => {
    const open = (over: Entry) => launch({ over, sources: [], spineSources: [], spine: { claims: [], message: { ...TEXTS.message, proofClaimIds: [], selection: [] } } });
    const changes: Array<{ name: string; make: () => Promise<string>; change: (id: string) => Promise<unknown> }> = [
      { name: "the name of a private launch", make: () => open({ scope: "local_only" }), change: (id) => send({ id, name: "Another name" }) },
      { name: "the audience of a private launch", make: () => open({ scope: "local_only", audienceSpec: { cohortLabel: "One" } }), change: (id) => send({ id, audienceSpec: { cohortLabel: "Two" } }) },
      {
        name: "a private niche", make: async () => open({ audienceSpec: { nicheIds: [await niche()] } }),
        change: async () => db.update(niches).set({ description: "Another description" }).run(),
      },
    ];

    it.each(changes)("goes on showing the texts and the reasons of a judgement to a caller with the flag: $name", async ({ make, change }) => {
      const id = await make();
      const input = draftFrom({ ...(await viewed(id, FLAG)) }, id);
      (input.metadata.writing.claimMap as Entry[]).length = 0;
      (input.metadata.writing.lineage as Entry).sourceIds = [];
      const audit = input.metadata.writing.audit as Entry;
      audit.claims = helper.deriveClaims(await viewed(id, FLAG), [], {});
      audit.verdict = helper.deriveVerdict(audit, await viewed(id, FLAG));
      const points = Object.fromEntries(["reader", "aim", "facts", "tone", "length", "repetition", "ask"].map((point) => [point, { mark: "could_be_better", reason: "REMARK" }]));
      input.metadata.writing.textJudgement = helper.buildJudgement(input.metadata.writing, points, { purpose: "question", voiceText: null, at: 30 });
      await invokeAgentTool("upsert_variant", input);
      await change(id);
      const answer = await read(id, FLAG);
      expect(hiddenIn(answer.launch.writing.spine)).toEqual([]);
      expect(answer.launch.writing.spine.message.core).toBe("SECRET core");
      // A private launch without a brief says so with a mark, and the brief isn't what changed.
      expect(JSON.stringify(answer.variants)).toContain("REMARK");
      expect(JSON.stringify(await read(id))).not.toMatch(/SECRET (core|point|opinion|cta|cohort|hint)|REMARK/);
    });

    it("says so when a call hides a text that its caller could read", async () => {
      const id = await open({ audienceSpec: { nicheIds: [await niche()] } });
      const answer = await send({ id, audienceSpec: { nicheIds: [] }, ...FLAG });
      expect(answer.message).toContain("Before this call you could read message.core");
      expect(answer.texts?.hidden).toContain("message.core");
      expect(await send({ id, ...FLAG })).not.toHaveProperty("texts");
    });
  });

  describe("in a launch without a schema version", () => {
    const legacyBrief = async (inList: boolean) => {
      const id = await launch({ legacy: true, over: { brief: "SECRET brief" }, ...(inList ? { sources: [NEWS, briefEntry("not-known-yet")] } : {}), spineSources: [NEWS, briefEntry("not-known-yet")] });
      expect((await read(id)).launch).toMatchObject({ brief: null, briefRedacted: true });
      return id;
    };
    const { sources: _sources, ...spineWithoutList } = spineOf([]);

    it.each([[true, { sources: [NEWS], spine: spineWithoutList }], [false, { spine: spineWithoutList }], [false, { sources: [NEWS], spine: { ...spineWithoutList, sources: [] } }]])(
      "keeps the brief private when a spine comes without its entry (%s, %#)", async (inList, writing) => {
        const id = await legacyBrief(inList);
        const answer = await write(id, writing);
        expect((await read(id)).launch).toMatchObject({ brief: null, briefRedacted: true });
        expect(answer.message).toContain("The brief stays private as src_brief001.");
        await approve(id, "src_brief001");
        expect((await read(id)).launch).toMatchObject({ brief: "SECRET brief" });
      });

    const claims = [CLAIM, { ...CLAIM, id: "clm_hidden01", text: "SECRET claim", sourceId: HIDDEN.id, locator: "SECRET locator" }];
    it.each([["the launch's list", true], ["the spine's list", false]] as const)("keeps a private source of %s while a claim is taken from it", async (_name, inList) => {
      const id = await launch({ legacy: true, sources: inList ? [NEWS, HIDDEN] : [NEWS], spineSources: inList ? [NEWS] : [NEWS, HIDDEN], spine: { claims } });
      const spine = await viewed(id);
      const answer = await write(id, inList ? { sources: [NEWS] } : { spine: { ...spine, sources: [NEWS] } });
      expect(answer.message).toContain(`because claims are taken from them: ${HIDDEN.id}.`);
      expect((await viewed(id)).claims[1]).toMatchObject({ text: null, locator: null });
      expect(stored(id).spine.claims[1]).toMatchObject({ text: "SECRET claim", locator: "SECRET locator" });
      // Without the claim nothing holds the source any more.
      await write(id, { sources: [NEWS], spine: { ...spine, sources: [NEWS], claims: [CLAIM] } });
      expect(JSON.stringify([stored(id).sources, stored(id).spine.sources])).not.toContain(HIDDEN.id);
    });

    it("keeps a private source that a claim is taken from when only the launch's list calls it public", async () => {
      const id = await launch({ legacy: true, sources: [NEWS, { ...HIDDEN, sensitivity: PUBLIC }], spineSources: [NEWS, HIDDEN], spine: { claims } });
      const { sources: _list, ...rest } = await viewed(id);
      await write(id, { spine: rest });
      expect((await viewed(id)).claims[1]).toMatchObject({ text: null, locator: null });
    });

    it("keeps a source private that stood only in the launch's list and comes as public in the spine's", async () => {
      const id = await launch({ legacy: true, sources: [NEWS, HIDDEN], spineSources: [NEWS], spine: { claims } });
      const { text: _text, ...note } = HIDDEN;
      const answer = await write(id, { spine: { ...(await viewed(id)), sources: [NEWS, { ...note, sensitivity: PUBLIC }] } });
      expect(answer.message).toContain(`These sources stay private: ${HIDDEN.id}.`);
      expect((await viewed(id)).claims[1]).toMatchObject({ text: null, locator: null });
    });

    it("keeps the entry of the brief that a claim is taken from when another entry takes its place", async () => {
      const id = await launch({
        legacy: true, over: { brief: "SECRET brief" }, sources: [NEWS, briefEntry("not-known-yet")], spineSources: [NEWS, briefEntry("not-known-yet")],
        spine: { claims: [CLAIM, { ...claims[1], sourceId: "src_brief001" }] },
      });
      const list = [NEWS, { ...briefEntry(id), id: "src_brief002" }];
      await write(id, { sources: list, spine: { ...(await viewed(id)), sources: list } });
      expect((await viewed(id)).claims[1]).toMatchObject({ text: null, locator: null });
    });

    it("says which hidden texts stay when a call leaves them out, and removes them with an empty value", async () => {
      const id = await launch({ legacy: true, sources: [NEWS, HIDDEN] });
      const answer = await write(id, { spine: { ...spineOf([NEWS]), message: { cta: { intent: "reply" }, supporting: [], proofClaimIds: [] }, audience: { nicheIds: [], cohortLabel: "", personaHints: null } } });
      expect(answer.texts?.stayed?.sort()).toEqual(["message.core", "message.cta.text", "message.opinion", "message.selection"]);
      expect(answer.texts?.replaced?.sort()).toEqual(["audience.cohortLabel", "message.supporting"]);
      expect(stored(id).spine.message).toMatchObject({ core: "SECRET core", supporting: [], cta: { text: "SECRET cta" } });
      expect(stored(id).spine.audience).toMatchObject({ cohortLabel: "", personaHints: ["SECRET hint"] });
      await write(id, { spine: { ...spineOf([NEWS]), message: { core: "", cta: { intent: "reply", text: "" }, opinion: [], selection: [], proofClaimIds: [] } } });
      expect(JSON.stringify(stored(id).spine.message)).not.toContain("SECRET");
    });

    it("keeps a message and an audience that are stored as plain texts", async () => {
      const id = await launch({ legacy: true, sources: [NEWS, HIDDEN], spine: { message: "SECRET message", audience: "SECRET audience" } });
      const spine = await viewed(id);
      expect(spine).toMatchObject({ message: null, messageRedacted: true, audience: null, audienceRedacted: true });
      const answer = await write(id, { spine });
      expect(answer.texts?.replaced).toBeUndefined();
      expect(stored(id).spine).toMatchObject({ message: "SECRET message", audience: "SECRET audience" });
      expect(JSON.stringify(stored(id).spine)).not.toMatch(/edacted/);
    });
  });

  describe("the brief", () => {
    const withBrief = (sensitivity: Entry = PRIVATE) => launch({ over: { brief: "SECRET brief" }, sources: [NEWS, briefEntry("not-known-yet", sensitivity)] });
    const briefOf = async (id: string) => (await read(id)).launch as Entry;

    it("belongs to the new launch when the entry names a launch that doesn't exist", async () => {
      const id = await withBrief();
      expect(stored(id).sources[1]).toMatchObject({ kind: "brief", launchId: id });
      expect(await briefOf(id)).toMatchObject({ brief: null, briefRedacted: true });
      const other = await launch({ sources: [NEWS, briefEntry(id)] });
      expect(stored(other).sources[1]).toMatchObject({ launchId: id });
    });

    it("stays private when a list comes without its entry, and says how it opens", async () => {
      const id = await withBrief();
      for (const sources of [[NEWS], [], [NEWS, { ...HIDDEN, id: "src_brief001" }]]) {
        const answer = await write(id, { sources });
        expect(stored(id).sources.find((entry) => entry.kind === "brief")).toMatchObject({ launchId: id, sensitivity: { level: "private" } });
        expect(answer.message).toMatch(/The brief stays private as src_/);
        expect(await briefOf(id)).toMatchObject({ brief: null, briefRedacted: true });
      }
    });

    it("opens by the person's approval, or when the call brings its text, and not by a level alone", async () => {
      const id = await withBrief();
      const answer = await write(id, { sources: [NEWS, briefEntry(id, PUBLIC)] });
      expect(answer.message).toContain("The brief stays private as src_brief001.");
      expect(await briefOf(id)).toMatchObject({ brief: null, briefRedacted: true });
      await approve(id, "src_brief001");
      expect(await briefOf(id)).toMatchObject({ brief: "SECRET brief" });
      const other = await withBrief();
      await write(other, { sources: [NEWS, briefEntry(other, PUBLIC)], spine: structuredClone(TEXTS) }, { brief: "SECRET brief" });
      expect(await briefOf(other)).toMatchObject({ brief: "SECRET brief" });
    });

    it.each([["without", {}], ["with", FLAG]])("isn't called hidden when its reader replaces an approved one, %s the flag", async (_case, flag) => {
      const id = await withBrief();
      await approve(id, "src_brief001");
      expect((await read(id, flag)).launch).toMatchObject({ brief: "SECRET brief" });
      const answer = await send({ id, brief: "New brief", ...flag });
      expect(answer.texts?.replaced).toBeUndefined();
      expect(answer.message).toContain("Before this call you could read message.core");
      const own = await withBrief();
      await write(own, { spine: { claims: [CLAIM] } });
      await approve(own, "src_brief001");
      const entry = briefEntry(own, PUBLIC);
      const opened = await send({ id: own, brief: "New brief", ...flag, metadata: { writing: { sources: [NEWS, entry] } } });
      expect((await read(own, flag)).launch).toMatchObject({ brief: "New brief" });
      expect(opened.message).not.toContain("The brief stays private");
    });

    it("is named when a call replaces it unread, and its privacy also in a private launch without the flag", async () => {
      const id = await withBrief();
      expect((await send({ id, brief: "New brief" })).texts?.replaced).toEqual(["brief"]);
      const own = await launch({ over: { brief: "SECRET brief", scope: "local_only" }, sources: [NEWS, briefEntry("not-known-yet")] });
      expect((await write(own, { sources: [NEWS, briefEntry(own, PUBLIC)] })).message).toContain("The brief stays private as src_brief001.");
      expect(await send({ id: own, brief: "New brief" })).toMatchObject({ texts: { replaced: ["brief"] } });
      const open = await launch({ over: { brief: "The brief" } });
      expect(await send({ id: open, brief: "New brief" })).not.toHaveProperty("texts");
    });

    it("is named with each of its private entries, and opens when all of them are approved", async () => {
      const id = await launch({ over: { brief: "SECRET brief" }, sources: [NEWS, briefEntry("not-known-yet"), { ...briefEntry("not-known-yet"), id: "src_brief002" }] });
      const answer = await write(id, { sources: [NEWS, briefEntry(id, PUBLIC), { ...briefEntry(id, PUBLIC), id: "src_brief002" }] });
      expect(answer.message).toContain("Agents read it when the person approves src_brief001, src_brief002, or when");
      await approve(id, "src_brief001");
      expect(await briefOf(id)).toMatchObject({ brief: null });
      await approve(id, "src_brief002");
      expect(await briefOf(id)).toMatchObject({ brief: "SECRET brief" });
    });

    it("is hidden while one of its entries is, and an approval sent with an entry works as before", async () => {
      const id = await launch({ over: { brief: "SECRET brief" }, sources: [NEWS, briefEntry("not-known-yet", APPROVED)], spineSources: [NEWS, { ...briefEntry("not-known-yet"), id: "src_brief002" }] });
      expect(await briefOf(id)).toMatchObject({ brief: null, briefRedacted: true });
      await approve(id, "src_brief002");
      expect(await briefOf(id)).toMatchObject({ brief: "SECRET brief" });
      expect(await briefOf(await withBrief(APPROVED))).toMatchObject({ brief: "SECRET brief" });
      expect(await briefOf(await withBrief(PUBLIC))).toMatchObject({ brief: "SECRET brief" });
    });
  });

  it("keeps its record out of every answer and takes none from a caller", async () => {
    const id = await launch({ sources: [NEWS, HIDDEN] });
    expect(Object.keys(stored(id).textRecord!).sort()).toEqual(ALL);
    const { hash } = stored(id).spine;
    for (const answer of [await read(id), await read(id, FLAG), serializeLaunch(getLaunchWithDetails(id)!), await write(id, { textRecord: {} }), await invokeAgentTool("query_launches", { includeLocalOnly: true })]) {
      expect(JSON.stringify(answer)).not.toMatch(/textRecord|source:src_hidden01/);
    }
    expect(Object.keys(stored(id).textRecord!).sort()).toEqual(ALL);
    // The launch route takes a whole document of the person.
    // react-doctor-disable-next-line react-doctor/no-json-parse-stringify-clone -- not a copy: the route gets the document as JSON
    const metadata = JSON.parse(JSON.stringify(serializeLaunch(getLaunchWithDetails(id)!).metadata));
    upsertLaunch({ id, ...NAME, metadata });
    expect(Object.keys(stored(id).textRecord!).sort()).toEqual(ALL);
    expect(stored(id).spine.hash).toBe(hash);
  });

  it("has a decision for every field of the spine, and hides one that nobody decided about", async () => {
    const { shape } = evidenceSpineSchema.innerType();
    // What the view shows of a spine. `sources` and `claims` have rules of their own; the others are IDs, choices and numbers.
    expect(Object.keys(shape).sort()).toEqual(["audience", "claims", "extractedBy", "goal", "hash", "id", "launchId", "message", "schemaVersion", "sources"]);
    expect(Object.keys(SPINE_TEXTS).sort()).toEqual(["audience", "extractedBy", "message"]);
    expect(SPINE_TEXTS.message).toEqual({ proofClaimIds: "no_text", selection: "no_text", cta: { intent: "no_text" } });
    expect(SPINE_TEXTS.audience).toEqual({ nicheIds: "no_text" });
    expect(Object.keys(shape.message.shape).sort()).toEqual(["core", "cta", "opinion", "proofClaimIds", "supporting"]);
    expect(Object.keys(shape.audience.shape).sort()).toEqual(["cohortLabel", "nicheIds", "personaHints"]);
    expect(Object.keys(preservedClaimSchema.shape).filter((field) => !CLAIM_WITHOUT_TEXT.has(field)).sort()).toEqual(["locator", "text"]);

    const later = { later: "SECRET later" };
    const id = await launch({
      sources: [NEWS, HIDDEN], spineSources: [NEWS, HIDDEN],
      spine: {
        message: { ...TEXTS.message, ...later, cta: { ...TEXTS.message.cta, ...later } }, audience: { ...TEXTS.audience, ...later }, extractedBy: { at: 10, ...later },
        claims: [CLAIM, { ...CLAIM, id: "clm_hidden01", sourceId: HIDDEN.id, text: "SECRET claim", ...later }],
      },
    });
    const spine = await viewed(id);
    expect(JSON.stringify(spine)).not.toContain("SECRET later");
    await write(id, { spine });
    expect(JSON.stringify(stored(id).spine).match(/SECRET later/g)).toHaveLength(5);
  });

  it("keeps the reasons of a judgement out after the audience of a private launch was replaced", async () => {
    const id = await launch({ over: { scope: "local_only", audienceSpec: { cohortLabel: "Hidden cohort" } } });
    const input = draftFrom(await viewed(id, FLAG), id);
    const points = { reader: { mark: "could_be_better", reason: "Hidden cohort knows this." }, aim: { mark: "good" }, facts: { mark: "good" }, tone: { mark: "good" }, length: { mark: "good" }, repetition: { mark: "good" }, ask: { mark: "good" } };
    input.metadata.writing.textJudgement = helper.buildJudgement(input.metadata.writing, points, { purpose: "question", voiceText: null, at: 30 });
    await invokeAgentTool("upsert_variant", input);
    await send({ id, scope: "shared", audienceSpec: { cohortLabel: "Another cohort" } });
    await write(id, { spine: { message: { core: "New", supporting: [], opinion: [], cta: { intent: "reply", text: "New" }, selection: [] }, audience: { nicheIds: [], cohortLabel: "New", personaHints: ["New"] } } });
    await approve(id, NEWS.id);
    const answer = await read(id);
    expect(hiddenIn(answer.launch.writing.spine)).toEqual([]);
    expect(JSON.stringify(answer)).not.toContain("Hidden cohort");
  });

  it("reminds of a selection entry that names nothing in the spine, which hides the reasons of a judgement", async () => {
    const id = await launch({ spine: { message: { ...TEXTS.message, selection: [{ claimId: CLAIM.id, reason: "Known." }, { claimId: "clm_unknown1", reason: "Unknown." }, { claimId: CLAIM.id, sourceId: "src_other001", reason: "Not its source." }] } } });
    for (const spine of [await viewed(id), stored(id).spine]) {
      const { ok, notes } = helper.precheck(draftFrom(spine, id), spine);
      expect(ok).toBe(true);
      expect(notes).toEqual([1, 2].map((index) => ({ reason: "selection_entry_unknown", path: ["message", "selection", index] })));
    }
    const { selection } = (await viewed(id)).message as { selection: Entry[] };
    expect(selection.map((entry) => entry.redacted === true)).toEqual([false, true, true]);
  });
});
