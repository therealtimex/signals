// #562: a hidden URL source that comes back the way get_writing_context shows it lost its text.
import { beforeEach, describe, expect, it } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { getLaunchById } from "@/lib/db/queries/launches";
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
});
