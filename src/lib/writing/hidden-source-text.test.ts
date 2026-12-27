// #562: a hidden URL source that comes back the way get_writing_context shows it lost its text.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { createContentItem } from "@/lib/db/queries/content";
import { getLaunchById, upsertLaunch } from "@/lib/db/queries/launches";
import { sha256 } from "@/lib/writing/hash";
import { resetCoreTables } from "@/test/db";

type Entry = Record<string, unknown>;

const EXCERPT = "Hidden excerpt 42";
const APPROVAL = { by: "user", at: 100, evidence: { kind: "thread_message", workspaceSlug: "w", threadSlug: "t", note: "yes" } };
const HIDDEN = { level: "private", reason: "user_marked" };

function urlSource(over: Entry = {}): Entry {
  return { id: "src_url001", kind: "url", url: "https://example.test/a", title: "Hidden title", retrievedAt: 5, excerpt: EXCERPT, sensitivity: HIDDEN, ...over };
}

function partial(over: Entry = {}): Entry {
  const { title: _title, excerpt: _excerpt, ...rest } = urlSource();
  return { ...rest, ...over };
}

function spine(sources: Entry[]) {
  return {
    schemaVersion: 1, id: "spn_spine01", launchId: "placeholder", goal: "likes", audience: { nicheIds: [] }, sources,
    claims: [{ id: "clm_claim01", kind: "fact", text: "Hidden claim", sourceId: "src_url001", verbatimRequired: false, sensitivity: "private", includeInOutput: false }],
    message: { core: "Core", supporting: [], proofClaimIds: [] }, extractedBy: { at: 10 }, hash: "replaced",
  };
}

async function launch(source: Entry = urlSource(), scope: "shared" | "local_only" = "shared", schemaVersion: 1 | undefined = 1) {
  const writing = schemaVersion ? { schemaVersion, sources: [source], spine: spine([source]) } : { sources: [source] };
  return (await invokeAgentTool("upsert_launch", { name: "L", scope, metadata: { writing } }) as { id: string }).id;
}

const send = (id: string, writing: Entry, over: Entry = {}) => invokeAgentTool("upsert_launch", { id, name: "L", metadata: { writing }, ...over });
const stored = (id: string) => JSON.parse(getLaunchById(id)!.metadata ?? "{}").writing;

async function view(id: string) {
  return await invokeAgentTool("get_writing_context", { launchId: id }) as {
    sources: Entry[];
    launch: { writing: { spine: { sources: Entry[] } } };
  };
}

describe("text of a hidden URL source (#562)", () => {
  beforeEach(() => resetCoreTables());

  it.each(["shared", "local_only"] as const)("survives when the hidden entry of a %s launch is sent back", async (scope) => {
    const id = await launch(urlSource(), scope);
    const before = stored(id);
    const shown = await view(id);
    expect(shown.sources[0]).toMatchObject({ redacted: true });
    await send(id, { sources: shown.sources, spine: { sources: shown.launch.writing.spine.sources } });
    expect(stored(id)).toEqual(before);
    expect(JSON.stringify(await view(id))).not.toContain(EXCERPT);
  });

  it("survives in a launch without a schema version", async () => {
    const id = await launch(urlSource(), "shared", undefined);
    const before = stored(id);
    await send(id, { sources: (await view(id)).sources });
    expect(stored(id)).toEqual(before);
  });

  it("survives next to the claims of a launch without a schema version only when the entry comes back as it was read", async () => {
    const { schemaVersion: _version, ...legacy } = spine([urlSource()]);
    for (const [change, isKept] of [[(entry: Entry) => entry, true], [({ redacted: _redacted, ...entry }: Entry) => entry, false]] as const) {
      const { id } = await invokeAgentTool("upsert_launch", { name: "L", metadata: { writing: { sources: [urlSource()], spine: legacy } } }) as { id: string };
      const shown = await view(id);
      const read = shown.launch.writing.spine;
      await send(id, { sources: shown.sources.map(change), spine: { ...read, sources: read.sources.map(change) } });
      expect(stored(id).sources[0]).toMatchObject({ title: "Hidden title", excerpt: EXCERPT });
      expect(stored(id).spine.sources[0].title).toBe(isKept ? "Hidden title" : undefined);
      expect(stored(id).spine.sources[0].excerpt).toBe(isKept ? EXCERPT : undefined);
      expect(JSON.stringify(await view(id))).not.toContain(EXCERPT);
    }
  });

  it("keeps only the text that is missing", async () => {
    const id = await launch();
    await send(id, { sources: [partial({ excerpt: "New excerpt" })] });
    expect(stored(id).sources[0]).toMatchObject({ title: "Hidden title", excerpt: "New excerpt", sha256: sha256("New excerpt") });
  });

  it("is still cleared by an empty text, and is not carried to another address", async () => {
    const id = await launch();
    await send(id, { sources: [partial({ title: "", excerpt: "" })] });
    expect(stored(id).sources[0]).toMatchObject({ title: "", excerpt: "", sha256: sha256("") });

    const other = await launch();
    await send(other, { sources: [partial({ url: "https://example.test/b" })] });
    expect(stored(other).sources[0]).not.toHaveProperty("excerpt");
    expect(stored(other).sources[0]).not.toHaveProperty("title");
  });

  it("is not opened by a partial entry that calls the source public or leaves its level out", async () => {
    const id = await launch();
    await send(id, { sources: [partial({ sensitivity: { level: "public", reason: "public_default" } })] });
    await send(id, { spine: { sources: [partial({ sensitivity: undefined })] } });
    const shown = JSON.stringify(await view(id));
    expect(shown).not.toContain(EXCERPT);
    expect(shown).not.toContain("Hidden title");
  });

  it("is kept, but not opened, by a partial entry that brings an approval", async () => {
    const id = await launch();
    const source = partial({ sensitivity: { ...HIDDEN, contextApproval: APPROVAL } });
    await send(id, { sources: [source], spine: { sources: [source] } });
    expect(stored(id).sources[0]).toMatchObject({ excerpt: EXCERPT, sha256: sha256(EXCERPT) });
    expect(JSON.stringify(await view(id))).not.toContain(EXCERPT);
  });

  it("leaves an approval that comes with the excerpt, and a text the caller could see, as they were", async () => {
    const id = await launch();
    await send(id, { sources: [partial({ excerpt: EXCERPT, sensitivity: { ...HIDDEN, contextApproval: APPROVAL } })] });
    expect((await view(id)).sources[0]).toMatchObject({ excerpt: EXCERPT, sensitivity: { contextApproval: true } });
    expect(stored(id).sources[0]).not.toHaveProperty("title");
    await send(id, { sources: [partial()] });
    expect(stored(id).sources[0]).not.toHaveProperty("excerpt");
  });

  it("treats a source as visible when only this write makes the launch private", async () => {
    const id = await launch(urlSource({ sensitivity: { level: "public", reason: "public_default" } }));
    await send(id, { sources: [partial()] }, { scope: "local_only" });
    expect(stored(id).sources[0]).not.toHaveProperty("excerpt");
  });

  it("never stores the redacted mark of the view", async () => {
    const id = await launch();
    await send(id, { sources: [urlSource({ redacted: true }), { id: "src_note01", kind: "note", text: "n", enteredAt: 1, sensitivity: HIDDEN, redacted: true }] });
    expect(JSON.stringify(stored(id))).not.toContain("redacted");
  });

  it("keeps text and level when an entry of the spine says nothing about its level", async () => {
    const id = await launch();
    const before = stored(id);
    await send(id, { spine: { sources: [partial({ sensitivity: undefined })] } });
    expect(stored(id).spine).toEqual(before.spine);
    await send(id, { spine: { sources: [partial({ sensitivity: { reason: "public_default" } })] } });
    expect(stored(id).spine.sources[0]).toMatchObject({ excerpt: EXCERPT, sensitivity: { level: "private" } });
    // In `sources` the schema refuses such an entry, as before.
    await expect(send(id, { sources: [partial({ sensitivity: undefined })] })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(stored(id).sources).toEqual(before.sources);
  });

  it("takes the text of a new entry from the other list only for the same address", async () => {
    const id = (await invokeAgentTool("upsert_launch", { name: "L", metadata: { writing: { schemaVersion: 1, sources: [urlSource()] } } }) as { id: string }).id;
    await send(id, { spine: spine([partial({ url: "https://example.test/b" })]) });
    expect(stored(id).spine.sources[0]).not.toHaveProperty("excerpt");
    const same = (await invokeAgentTool("upsert_launch", { name: "L", metadata: { writing: { schemaVersion: 1, sources: [urlSource()] } } }) as { id: string }).id;
    await send(same, { spine: spine([partial()]) });
    expect(stored(same).spine.sources[0]).toMatchObject({ title: "Hidden title", excerpt: EXCERPT });
    expect(JSON.stringify(await view(same))).not.toContain(EXCERPT);
  });
});

describe("a hidden source that comes back without a level (#562)", () => {
  let dir: string;
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "signals-562-level-")); writeFileSync(join(dir, "plan.txt"), "Plan"); });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  beforeEach(() => resetCoreTables());

  const POST = "Hidden post body 7";
  const kinds: [string, () => Entry][] = [
    ["a post without a title", () => ({ kind: "content_item", contentItemId: createContentItem({ body: POST, contentType: "post", status: "published", origin: "authored", direction: "outbound" } as Parameters<typeof createContentItem>[0]).id })],
    ["a page without a text", () => ({ kind: "url", url: "https://example.test/a", retrievedAt: 5 })],
    ["a file", () => ({ kind: "file", path: join(dir, "plan.txt") })],
    ["a note", () => ({ kind: "note", text: "Hidden note 8", enteredAt: 5 })],
    ["a brief", () => ({ kind: "brief", launchId: upsertLaunch({ name: "Other", brief: "Hidden brief 9" }).id })],
  ];

  /** Everything that isn't "public" says nothing about the level. */
  const UNNAMED: (Entry | undefined)[] = [undefined, {}, { reason: "public_default" }, ...[null, "", "Private", "Public", "secret", 0].map((level) => ({ level }))];

  async function expectHidden(id: string) {
    const shown = await invokeAgentTool("get_writing_context", { launchId: id }) as { sources: Entry[]; launch: { writing: { spine: { sources: Entry[]; claims: Entry[] } } } };
    for (const source of [shown.sources[0], shown.launch.writing.spine.sources[0]]) {
      expect(source).toMatchObject({ redacted: true, sensitivity: { level: "private" } });
    }
    expect(shown.launch.writing.spine.claims[0]).toMatchObject({ text: null, redacted: true });
    for (const text of ["Hidden claim", POST, "Hidden note 8", "Hidden brief 9"]) expect(JSON.stringify(shown)).not.toContain(text);
  }

  async function approveById(id: string) {
    const { launch: { writing } } = await invokeAgentTool("get_writing_context", { launchId: id }) as { launch: { writing: { evidenceRevision: string } } };
    await invokeAgentTool("approve_launch_evidence", { launchId: id, evidenceRevision: writing.evidenceRevision, context: { sourceIds: ["src_url001"], approval: APPROVAL } });
  }

  const withdrawById = (id: string) => invokeAgentTool("approve_launch_evidence", { launchId: id, action: "withdraw", context: { sourceIds: ["src_url001"] } });

  describe.each(kinds)("%s", (_name, make) => {
    it.each([["never approved", false], ["after a withdrawal", true]])("stays hidden with its claims, %s", async (_state, withdrawn) => {
      const place = { id: "src_url001", ...make() };
      const id = await launch({ ...place, sensitivity: HIDDEN });
      if (withdrawn) { await approveById(id); await withdrawById(id); }
      const before = stored(id);
      await expectHidden(id);
      for (const sensitivity of UNNAMED) {
        const entry = { ...place, ...(sensitivity ? { sensitivity } : {}) };
        await send(id, { spine: { sources: [entry] } });
        await expectHidden(id);
        // In `sources` the schema refuses such an entry, as before.
        await expect(send(id, { sources: [entry] })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
      }
      expect(stored(id).spine).toEqual(before.spine);
    });

    it.each(["by ID", "through upsert_launch"])("stays private and readable while it is approved %s, and is hidden after the withdrawal", async (way) => {
      const place = { id: "src_url001", ...make() };
      const id = await launch({ ...place, sensitivity: way === "by ID" ? HIDDEN : { ...HIDDEN, contextApproval: APPROVAL } });
      if (way === "by ID") await approveById(id);
      const before = stored(id);
      for (const sensitivity of UNNAMED) {
        await send(id, { spine: { sources: [{ ...place, ...(sensitivity ? { sensitivity } : {}) }] } });
        expect(stored(id).spine).toEqual(before.spine);
      }
      expect((await view(id)).sources[0]).not.toHaveProperty("redacted");
      await withdrawById(id);
      await expectHidden(id);
    });

    describe.each<[string, (approved: Entry, entry: Entry) => [Entry, Entry]]>([
      ["a spine stored for the first time", (approved, entry) => [{ schemaVersion: 1, sources: [approved] }, { spine: spine([entry]) }]],
      ["the first spine without a schema version", (approved, entry) => [{ sources: [approved] }, { spine: spine([entry]) }]],
      ["a later spine without a schema version", (approved, entry) => [{ sources: [approved], spine: spine([approved]) }, { spine: spine([entry]) }]],
      // Such a document reaches the server through the launch route.
      ["sources without a schema version", (approved, entry) => [{ spine: spine([approved]) }, { sources: [entry] }]],
    ])("with an older approval in %s", (_place, writings) => {
      function sent(sensitivity: Entry | undefined) {
        const place = { id: "src_url001", ...make() };
        const [first, second] = writings(
          { ...place, sensitivity: { ...HIDDEN, contextApproval: APPROVAL } },
          { ...place, ...(sensitivity ? { sensitivity } : {}) },
        );
        const { id } = upsertLaunch({ name: "L", metadata: { writing: first } });
        upsertLaunch({ id, name: "L", metadata: { writing: second } });
        return id;
      }

      it("stays readable with its claims, as before", async () => {
        for (const sensitivity of UNNAMED) {
          const shown = await view(sent(sensitivity)) as unknown as { sources: Entry[]; launch: { writing: { spine: { sources: Entry[]; claims: Entry[] } } } };
          for (const entry of [shown.sources[0], shown.launch.writing.spine.sources[0]]) expect(entry).not.toHaveProperty("redacted");
          expect(shown.launch.writing.spine.claims[0].text).toBe("Hidden claim");
        }
      });

      it("stays private, and is hidden after the withdrawal", async () => {
        for (const sensitivity of UNNAMED) {
          const id = sent(sensitivity);
          const shown = await view(id);
          for (const entry of [shown.sources[0], shown.launch.writing.spine.sources[0]]) {
            expect(entry).toMatchObject({ sensitivity: { level: "private", contextApproval: true } });
          }
          await withdrawById(id);
          await expectHidden(id);
        }
      });
    });

    it("stays hidden in a launch without a schema version", async () => {
      const place = { id: "src_url001", ...make() };
      const source = { ...place, sensitivity: HIDDEN };
      const { id } = await invokeAgentTool("upsert_launch", { name: "L", metadata: { writing: { sources: [source], spine: spine([source]) } } }) as { id: string };
      await expectHidden(id);
      await send(id, { spine: spine([place]) });
      await expectHidden(id);
      upsertLaunch({ id, name: "L", metadata: { writing: { sources: [place] } } });
      await expectHidden(id);
    });

    it("becomes public when the entry says so, once no claim is taken from it and the core comes with it", async () => {
      const place = { id: "src_url001", ...make() };
      const id = await launch({ ...place, sensitivity: HIDDEN });
      const sources = [{ ...place, sensitivity: { level: "public", reason: "public_default" } }];
      await send(id, { spine: { sources } });
      await expectHidden(id);
      await send(id, { spine: { sources, claims: [] } });
      await expect(view(id)).resolves.toMatchObject({ launch: { writing: { spine: { message: { core: null } } } } });
      await send(id, { spine: { sources, message: { core: "Core" } } });
      expect(stored(id).spine.sources[0].sensitivity).toEqual({ level: "public", reason: "public_default" });
    });
  });

  it("becomes public when a page comes with its text, and with its claims or without them", async () => {
    const whole = await launch();
    await send(whole, { spine: { sources: [urlSource({ sensitivity: { level: "public" } })], claims: spine([]).claims, message: { core: "Core" } } });
    expect(stored(whole).spine.sources[0]).toMatchObject({ excerpt: EXCERPT, sensitivity: { level: "public" } });
    const id = await launch();
    await send(id, { spine: { sources: [partial({ excerpt: "Own text", sensitivity: undefined })], claims: [], message: { core: "Core" } } });
    expect(stored(id).spine.sources[0]).toMatchObject({ excerpt: "Own text", sensitivity: { level: "public" } });
    expect(stored(id).spine.sources[0]).not.toHaveProperty("title");
  });

  it("stays private when a page approved by ID comes back with its text, and is hidden with another one", async () => {
    const id = await launch();
    await approveById(id);
    const before = stored(id);
    const { sensitivity: _sensitivity, ...page } = urlSource();
    await send(id, { spine: { sources: [page] } });
    expect(stored(id).spine).toEqual(before.spine);
    await send(id, { spine: { sources: [{ ...page, excerpt: "Another text" }] } });
    expect(stored(id).spine.sources[0].sensitivity).toEqual(HIDDEN);
  });

  it("doesn't open an email, a source that is sent as private, or one of a local_only launch, with an older approval from the other list, as before", async () => {
    const mail = createContentItem({ body: "Mail", contentType: "email", status: "imported", origin: "imported", direction: "inbound" } as Parameters<typeof createContentItem>[0]);
    const note = { id: "src_url001", kind: "note", text: "Hidden note 8", enteredAt: 5 };
    const cases: [Entry, "shared" | "local_only"][] = [[{ id: "src_url001", kind: "content_item", contentItemId: mail.id }, "shared"], [{ ...note, sensitivity: HIDDEN }, "shared"], [note, "local_only"]];
    for (const [place, scope] of cases) {
      for (const schemaVersion of [{ schemaVersion: 1 }, {}]) {
        const approved = { ...place, sensitivity: { ...HIDDEN, contextApproval: APPROVAL } };
        const { id } = upsertLaunch({ name: "L", scope, metadata: { writing: { ...schemaVersion, sources: [approved] } } });
        await send(id, { spine: spine([place]) });
        const shown = await view(id) as unknown as { launch: { writing: { spine: { claims: Entry[] } } } };
        expect(shown.launch.writing.spine.claims[0]).toMatchObject({ text: null, redacted: true });
      }
    }
  });

  it("stays private when a page with a text of its own names a level that isn't public", async () => {
    const id = await launch();
    for (const level of [null, "", "Private", "secret"]) {
      await send(id, { spine: { sources: [partial({ excerpt: "Own text", sensitivity: { level } })] } });
      await expectHidden(id);
    }
  });

  it("becomes public as before when a page with an older approval comes with its text and no level", async () => {
    const page = urlSource({ sensitivity: { ...HIDDEN, contextApproval: APPROVAL } });
    const id = await launch(page);
    await send(id, { spine: { sources: [{ ...page, sensitivity: undefined }] } });
    expect(stored(id).spine.sources[0].sensitivity).toMatchObject({ level: "public" });
  });

  it("isn't opened by an empty text, or by an excerpt on something that isn't a page", async () => {
    const page = await launch();
    await send(page, { spine: { sources: [partial({ excerpt: " ", sensitivity: undefined })] } });
    await expectHidden(page);
    const post = { id: "src_url001", ...kinds[0][1]() };
    const id = await launch({ ...post, sensitivity: HIDDEN });
    await send(id, { spine: { sources: [{ ...post, excerpt: "Own text" }] } });
    await expectHidden(id);
  });
});
