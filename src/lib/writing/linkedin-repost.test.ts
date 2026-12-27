// #563: a LinkedIn repost with the person's own words, as a draft that is tied to the reposted post.
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST as composeLinkedIn } from "@/app/api/platforms/linkedin/compose/route";
import { PUT as changeItem } from "@/app/api/content/[id]/route";
import { POST as composeX } from "@/app/api/platforms/x/compose/route";
import ContentDetailPage from "@/app/dashboard/content/[id]/page";
import VariantDetailPage from "@/app/dashboard/launches/[id]/variants/[variantId]/page";
import { RepostSourceCard } from "@/components/repost-source-card";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { db } from "@/lib/db/client";
import { createContentItem, getContentItem, updateContentItem } from "@/lib/db/queries/content";
import { getLaunchById } from "@/lib/db/queries/launches";
import { getVariantById } from "@/lib/db/queries/variants";
import { browserConnections, mediaAssets, platformAccounts, platformTargets, variants } from "@/lib/db/schema";
import { buildWritingUnits, readContentWriting } from "@/lib/writing/content-writing";
import { computeAuditInputHash } from "@/lib/writing/hash";
import { evaluateWritingPublishGate } from "@/lib/writing/publish-gate";
import { resetCoreTables } from "@/test/db";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(),
  notFound: () => { throw new Error("not found"); },
}));

type Entry = Record<string, unknown>;
const SKILL_CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../.claude/skills/signals-writing/scripts/writing-cli.cjs");
const { precheck } = createRequire(import.meta.url)(SKILL_CLI) as {
  precheck(variant: Entry, spine: Entry): { ok: boolean; problems: { reason: string }[] };
};

const POST_ID = "7300000000000000001";
const OTHER_ID = "7300000000000000002";
const ADDRESS = `https://www.linkedin.com/feed/update/urn:li:activity:${POST_ID}/`;
const OWN_WORDS = "This is what we saw last week, too.";
const AUTHOR = "Alex Example";
const CORE = "We saw the same.";
const OPENING = "Most teams measure the wrong thing";
const PUBLIC = { level: "public", reason: "public_default" };
const PRIVATE = { level: "private", reason: "user_marked" };
const YES = { by: "user", at: 100, evidence: { kind: "thread_message", workspaceSlug: "w", threadSlug: "t", note: "approve" } };
const REPOST = { sourceId: "src_repost1", author: AUTHOR, opening: OPENING };

const post = (over: Entry = {}): Entry => ({
  id: "src_repost1", kind: "url", url: ADDRESS, title: "A post", retrievedAt: 5, excerpt: `${OPENING}, says the post.`, sensitivity: PUBLIC, ...over,
});
const note = { id: "src_note001", kind: "note", text: "We saw it, too.", enteredAt: 5, sensitivity: PUBLIC };

async function launch(over: { sources?: Entry[]; scope?: string; approvalPolicy?: string } = {}): Promise<string> {
  const sources = over.sources ?? [post(), note];
  return (await invokeAgentTool("upsert_launch", {
    name: "Reposts", scope: over.scope ?? "shared",
    metadata: { writing: {
      schemaVersion: 1, goal: "replies", surfaces: [{ platform: "linkedin", surface: "linkedin/quote", targetId: "target-1" }], sources,
      spine: {
        schemaVersion: 1, id: "spn_repost1", launchId: "placeholder", goal: "replies", audience: { nicheIds: [] }, sources, claims: [],
        message: { core: CORE, supporting: [], proofClaimIds: [] }, extractedBy: { at: 10 }, hash: "replaced",
      },
      voiceProfile: null, voicePrecedence: "voice_first", approvalPolicy: over.approvalPolicy ?? "explicit",
      runs: [{ workflowRunId: "run-1", mode: "draft", startedAt: 10 }],
    } },
  }) as { id: string }).id;
}

function draft(launchId: string, over: Entry = {}, text = OWN_WORDS) {
  const { spine } = JSON.parse(getLaunchById(launchId)!.metadata ?? "{}").writing;
  const units = buildWritingUnits([text]);
  return {
    launchId, body: text,
    // Later skill versions need a bound Personality, which these tests don't look at.
    generationMetadata: {
      schemaVersion: 1, kind: "signals-writing", mode: "draft", model: "m", skill: { name: "signals-writing", version: "1.0.0" },
      agent: { workflowRunId: "run-1" }, requestHash: "request-1", generatedAt: 20,
    },
    metadata: { writing: {
      schemaVersion: 1, platform: "linkedin", surface: "linkedin/quote", targetId: "target-1", goal: "replies",
      formulaId: "linkedin/quote/own-view@1", overlay: { id: "overlay:linkedin", version: 1 }, core: { version: 1 },
      voiceProfile: null, voicePrecedence: "voice_first", spine: { id: spine.id, hash: spine.hash }, units, claimMap: [],
      audit: {
        schemaVersion: 1, auditedAt: 20, auditor: { kind: "agent", skillVersion: "1.0.0" }, overlay: { id: "overlay:linkedin", version: 1 },
        core: { version: 1 }, verdict: "pass", findings: [],
        claims: { total: 0, preserved: 0, altered: [], missing: [], invented: [], privateIncluded: [] },
        hard: { units: 1, chars: [text.length], limit: 3000, hashtags: 0, links: 0, mediaCount: 0 },
        voice: { status: "none", skipped: [] }, heuristics: { applied: [], conflicts: [], skippedForVoice: [] },
      },
      lineage: { sourceIds: ["src_repost1"] },
      repostOf: REPOST,
      ...over,
    } },
  };
}

const save = async (input: ReturnType<typeof draft>) => (await invokeAgentTool("upsert_variant", input) as { id: string }).id;
const materialize = async (variantId: string, approval: Entry | null = YES) =>
  (await invokeAgentTool("materialize_variant", { variantId, ...(approval ? { approval } : {}) }) as { contentItemId: string; nextAction: string });
const stored = (variantId: string) => JSON.parse(getVariantById(variantId)!.metadata ?? "{}").writing as Entry & { approval: Entry; audit: Entry };
const variantView = async (launchId: string, over: Entry = {}) =>
  (await invokeAgentTool("get_writing_context", { launchId, ...over }) as { variants: Entry[] }).variants[0];
const STORED = { sourceId: "src_repost1", url: ADDRESS, author: AUTHOR, opening: OPENING };
const HIDDEN = { repostOf: null, repostOfRedacted: true };

beforeEach(() => {
  resetCoreTables();
  db.insert(browserConnections).values({ id: "connection-1", sessionName: "repost-test", kind: "dedicated", status: "active" }).run();
  db.insert(platformTargets).values({
    id: "target-1", connectionId: "connection-1", platform: "linkedin", kind: "profile", name: "Sam Sample", capabilities: '["publish"]', status: "active",
  }).run();
});

describe("draft of a LinkedIn repost with own words (#563)", () => {
  it("keeps the reposted post with the draft, from the source to the approved item", async () => {
    const launchId = await launch();
    const variantId = await save(draft(launchId));
    expect(stored(variantId)).toMatchObject({ surface: "linkedin/quote", capability: { publish: "beta" }, repostOf: STORED });
    expect(await variantView(launchId)).toMatchObject({ repostOf: STORED, lineage: { sourceIds: ["src_repost1"] } });

    const { contentItemId, nextAction } = await materialize(variantId);
    expect(nextAction).toBe("publish");
    const item = getContentItem(contentItemId)!;
    expect(item).toMatchObject({ body: OWN_WORDS, platformTarget: "linkedin", contentType: "post", status: "approved" });
    expect(readContentWriting(item)).toMatchObject({ surface: "linkedin/quote", repostOf: STORED });
    expect(await invokeAgentTool("get_content", { contentItemId })).toMatchObject({ contentItem: { writing: { repostOf: STORED } } });
  });

  it.each([
    ["a feed address of a share", `https://www.linkedin.com/feed/update/urn:li:share:${POST_ID}?utm_source=x`, `https://www.linkedin.com/feed/update/urn:li:share:${POST_ID}/`],
    ["an encoded address", `https://linkedin.com/feed/update/urn%3Ali%3AugcPost%3A${POST_ID}`, `https://www.linkedin.com/feed/update/urn:li:ugcPost:${POST_ID}/`],
    ["a post address with words in it", `https://www.linkedin.com/posts/alex-example_topic-activity-${OTHER_ID}-more-activity-${POST_ID}-AbC_/?rcm=ACoAA`, ADDRESS],
    ["a post address without words", `https://www.linkedin.com/posts/alex-example_activity-${POST_ID}-AbC_`, ADDRESS],
  ])("takes %s and keeps it without what follows the post", async (_name, url, kept) => {
    const variantId = await save(draft(await launch({ sources: [post({ url })] }), { repostOf: { ...REPOST, url } }));
    expect(stored(variantId).repostOf).toEqual({ ...STORED, url: kept });
  });

  it.each([
    ["a short link", "https://lnkd.in/p/dAbCdEf", /short link/i],
    ["a post in a group", "https://www.linkedin.com/feed/update/urn:li:groupPost:1-2/", /address of a LinkedIn post/i],
    ["a profile", "https://www.linkedin.com/in/alex-example/", /address of a LinkedIn post/i],
    ["a post that isn't on the web", ADDRESS.replace("https:", "ftp:"), /address of a LinkedIn post/i],
    ["a number without its kind", `https://www.linkedin.com/posts/alex-example_topicactivity-${POST_ID}-AbC_`, /address of a LinkedIn post/i],
    ["a post address inside another path", `https://www.linkedin.com/redir/posts/alex-example_topic-activity-${POST_ID}-AbC_`, /address of a LinkedIn post/i],
    ["another site", `https://www.linkedin.com.example.test/feed/update/urn:li:activity:${POST_ID}/`, /address of a LinkedIn post/i],
    ["an address with a sign-in in it", `https://www.linkedin.com@example.test/feed/update/urn:li:activity:${POST_ID}/`, /address of a LinkedIn post/i],
  ])("refuses %s as the source", async (_name, url, reason) => {
    const launchId = await launch({ sources: [post({ url })] });
    await expect(save(draft(launchId))).rejects.toMatchObject({ message: expect.stringMatching(reason), details: { reason: "repost_source_invalid" } });
  });

  it.each([
    ["no reposted post", { repostOf: undefined }, "repost_source_required"],
    ["what a hidden one looks like in an answer", HIDDEN, "repost_source_required"],
    ["no author", { repostOf: { ...REPOST, author: " " } }, "repost_source_required"],
    ["opening words that are too long", { repostOf: { ...REPOST, opening: "a".repeat(201) } }, "repost_source_required"],
    ["a source that the launch doesn't have", { repostOf: { ...REPOST, sourceId: "src_unknown" } }, "repost_source_unknown"],
    ["a source that is no address", { repostOf: { ...REPOST, sourceId: "src_note001" }, lineage: { sourceIds: ["src_note001"] } }, "repost_source_invalid"],
    ["a source that the draft doesn't name as its own", { lineage: { sourceIds: ["src_note001"] } }, "repost_source_not_in_lineage"],
    ["the address of another post", { repostOf: { ...REPOST, url: ADDRESS.replace(POST_ID, OTHER_ID) } }, "repost_source_mismatch"],
  ])("refuses a draft with %s", async (_name, over, reason) => {
    await expect(save(draft(await launch(), over))).rejects.toMatchObject({ details: { reason } });
    expect(db.select().from(variants).all()).toEqual([]);
  });

  it.each([
    ["no author", { ...REPOST, author: undefined }, "repostOf.author must be a text that isn't empty"],
    ["an author that is a number", { ...REPOST, author: 5 }, "repostOf.author must be a text that isn't empty"],
    ["opening words that are missing", { ...REPOST, opening: undefined }, "repostOf.opening must be a text."],
    ["an author that is too long", { ...REPOST, author: "a".repeat(201) }, "repostOf.author has more than 200 characters"],
    ["opening words that are too long", { ...REPOST, opening: "a".repeat(201) }, "repostOf.opening has more than 200 characters"],
    ["a field that doesn't belong there", { ...REPOST, wasPrivate: true }, "repostOf has fields that don't belong there: wasPrivate"],
    ["nothing", undefined, "repostOf is missing or isn't an object"],
    ["what an answer shows instead of a hidden post", null, "If the source is public by now, read the post again and send a new repostOf"],
  ])("says what is wrong with %s", async (_name, repostOf, message) => {
    await expect(save(draft(await launch(), { repostOf }))).rejects.toMatchObject({
      message: expect.stringContaining(message), details: { reason: "repost_source_required" },
    });
  });

  it("keeps its approved text when a LinkedIn draft is composed", async () => {
    db.insert(platformAccounts).values({ id: "account-1", platform: "linkedin", displayName: "Sam Sample", authType: "session" }).run();
    const compose = (draftId: string) => composeLinkedIn(new Request("http://127.0.0.1/", {
      method: "POST", body: JSON.stringify({ tweets: ["Words nobody approved"], draftId }),
    }) as Parameters<typeof composeLinkedIn>[0]);
    const { contentItemId } = await materialize(await save(draft(await launch())));
    const refused = await compose(contentItemId);
    expect([refused.status, await refused.json()]).toEqual([409, expect.objectContaining({ code: "writing_content_locked" })]);
    expect(getContentItem(contentItemId)).toMatchObject({ body: OWN_WORDS, status: "approved" });

    // It goes on for every other item, with and without a writing record.
    const { contentItemId: written } = await materialize(await save(draft(await launch(), {
      surface: "linkedin/post", formulaId: "linkedin/post/anaphora@1", repostOf: undefined,
    })));
    expect(readContentWriting(getContentItem(written)!)).toMatchObject({ surface: "linkedin/post" });
    const { id: plain } = createContentItem({ body: "Old", contentType: "post", status: "draft", origin: "authored", direction: "outbound", platformTarget: "linkedin" });
    for (const id of [written, plain]) {
      expect((await compose(id)).status).toBe(200);
      expect(getContentItem(id)!.body).toBe("Words nobody approved");
    }
  });

  it.each([true, false])("keeps its approved text and its status when a post for X is composed (saved as a draft: %s)", async (saveAsDraft) => {
    const compose = async (draftId: string) => {
      const answer = await composeX(new Request("http://127.0.0.1/", {
        method: "POST", body: JSON.stringify({ tweets: ["Words nobody approved"], draftId, saveAsDraft }),
      }) as Parameters<typeof composeX>[0]);
      return [answer.status, await answer.json()];
    };
    const { contentItemId } = await materialize(await save(draft(await launch())));
    expect(await compose(contentItemId)).toEqual([409, expect.objectContaining({ code: "writing_content_locked" })]);
    expect(getContentItem(contentItemId)).toMatchObject({ body: OWN_WORDS, contentType: "post", status: "approved" });

    // It goes on for every other item, with and without a writing record. Without an X account nothing is posted.
    const { contentItemId: written } = await materialize(await save(draft(await launch(), {
      surface: "linkedin/post", formulaId: "linkedin/post/anaphora@1", repostOf: undefined,
    })));
    const { id: plain } = createContentItem({ body: "Old", contentType: "post", status: "draft", origin: "authored", direction: "outbound", platformTarget: "x" });
    for (const id of [written, plain, "unknown"]) {
      expect(await compose(id)).toEqual(saveAsDraft
        ? [200, expect.objectContaining({ success: true, draft: true })]
        : [400, { error: "No X account connected" }]);
    }
    if (saveAsDraft) expect([written, plain].map((id) => getContentItem(id)!.body)).toEqual(["Words nobody approved", "Words nobody approved"]);
  });

  it("keeps its type and its platform when the item is changed", async () => {
    const change = async (id: string, body: Record<string, unknown>) => {
      const answer = await changeItem(new Request("http://127.0.0.1/", { method: "PUT", body: JSON.stringify(body) }) as Parameters<typeof changeItem>[0], { params: Promise.resolve({ id }) });
      return { status: answer.status, ...await answer.json() };
    };
    const { contentItemId } = await materialize(await save(draft(await launch())));
    const before = getContentItem(contentItemId)!;
    for (const body of [{ contentType: "article" }, { platformTarget: "x" }, { title: "Mine", platformTarget: "x" }, { body: "Other" }, { status: "draft" }]) {
      expect(await change(contentItemId, body), JSON.stringify(body)).toMatchObject({ status: 409, code: "writing_content_locked" });
      expect(getContentItem(contentItemId)).toEqual(before);
    }
    expect(await change(contentItemId, { title: "Mine" })).toMatchObject({ title: "Mine", platformTarget: "linkedin", contentType: "post" });

    // Every other item takes both, with and without a writing record.
    const { contentItemId: written } = await materialize(await save(draft(await launch(), {
      surface: "linkedin/post", formulaId: "linkedin/post/anaphora@1", repostOf: undefined,
    })));
    const { id: plain } = createContentItem({ body: "Old", contentType: "post", status: "draft", origin: "authored", direction: "outbound", platformTarget: "linkedin" });
    for (const id of [written, plain]) {
      await change(id, { contentType: "article", platformTarget: "x" });
      expect(getContentItem(id)).toMatchObject({ contentType: "article", platformTarget: "x" });
    }
    expect(await change(written, { body: "Other" })).toMatchObject({ status: 409, code: "writing_content_locked" });
    expect(await change("unknown", { contentType: "article" })).toMatchObject({ status: 404 });
  });

  it("refuses a repost without own words, and one with media", async () => {
    const launchId = await launch();
    await expect(save(draft(launchId, {}, " \n"))).rejects.toMatchObject({
      message: expect.stringContaining("without your own words"), details: { reason: "repost_text_required" },
    });
    db.insert(mediaAssets).values({ id: "asset-1", filename: "a.png", storagePath: "a.png", mimeType: "image/png", fileSize: 1 }).run();
    await expect(save(draft(launchId, { media: { assetIds: ["asset-1"] } }))).rejects.toMatchObject({ details: { reason: "repost_media_unsupported" } });
  });

  it("never stores the mark of an answer that hides the post", async () => {
    const variantId = await save(draft(await launch(), { repostOfRedacted: true }));
    expect(stored(variantId)).toMatchObject({ repostOf: STORED });
    expect(stored(variantId)).not.toHaveProperty("repostOfRedacted");
  });

  it("takes a post without a text, and puts white space in order", async () => {
    const launchId = await launch();
    const variantId = await save(draft(launchId, { repostOf: { ...REPOST, author: " Alex \n Example ", opening: "" } }));
    expect(stored(variantId).repostOf).toEqual({ ...STORED, opening: "" });
  });

  it("always waits for the person, also when the launch lets low-risk drafts pass", async () => {
    const variantId = await save(draft(await launch({ approvalPolicy: "auto_low_risk" })));
    expect(stored(variantId).approval).toMatchObject({ state: "pending", policy: "explicit", riskTier: "low" });
    await expect(materialize(variantId, null)).rejects.toMatchObject({ code: "APPROVAL_REQUIRED" });
  });

  it.each([
    ["other opening words", { opening: "Other words" }],
    ["another author", { author: "Robin Sample" }],
  ])("ends the approval with %s", async (_name, change) => {
    const launchId = await launch();
    const variantId = await save(draft(launchId));
    const { contentItemId } = await materialize(variantId);
    await save(draft(launchId));
    expect(stored(variantId).approval.state).toBe("approved");
    await save(draft(launchId, { repostOf: { ...REPOST, ...change } }));
    expect(stored(variantId).approval).toMatchObject({ state: "revoked", revokedReason: "audit_stale" });
    expect(getContentItem(contentItemId)!.status).toBe("draft");
  });

  it("ends the approval when the source gets another address", async () => {
    const launchId = await launch();
    const variantId = await save(draft(launchId));
    await materialize(variantId);
    const { spine } = JSON.parse(getLaunchById(launchId)!.metadata ?? "{}").writing;
    const sources = [post({ url: ADDRESS.replace(POST_ID, OTHER_ID) }), note];
    await invokeAgentTool("upsert_launch", { id: launchId, name: "Reposts", metadata: { writing: { sources, spine: { ...spine, sources } } } });
    expect(stored(variantId).approval).toMatchObject({ state: "revoked", revokedReason: "spine_changed" });
  });

  it("gives no way to an item whose reposted post isn't the approved one", async () => {
    const variantId = await save(draft(await launch()));
    const { contentItemId } = await materialize(variantId);
    const item = getContentItem(contentItemId)!;
    const writing = readContentWriting(item)!;
    const gate = (over: Entry) => evaluateWritingPublishGate({ item, writing: { ...writing, ...over }, variant: getVariantById(variantId)! });
    expect(gate({})).toMatchObject({ ok: true });
    for (const repostOf of [undefined, { ...STORED, url: ADDRESS.replace(POST_ID, OTHER_ID) }, { ...STORED, opening: "Other words" }]) {
      expect(gate({ repostOf })).toMatchObject({ ok: false, code: "WRITING_ARTIFACT_STALE" });
    }
  });
});

describe("the skill's check before saving (#563)", () => {
  const reasons = (launchId: string, over: Entry = {}, text?: string) => {
    const { spine } = JSON.parse(getLaunchById(launchId)!.metadata ?? "{}").writing;
    return precheck(draft(launchId, over, text), spine).problems.map((problem) => problem.reason);
  };

  it("finds what the server refuses", async () => {
    const launchId = await launch();
    expect(reasons(launchId)).toEqual([]);
    expect(reasons(launchId, {}, " ")).toEqual(["unit_blank"]);
    expect(reasons(launchId, { targetId: undefined })).toEqual(["target_required_for_publish_surface"]);
    for (const repostOf of [undefined, null, { ...REPOST, author: " " }, { ...REPOST, opening: undefined }, { ...REPOST, opening: "a".repeat(201) },
      { ...REPOST, author: "a".repeat(201) }, { ...REPOST, url: "" }, { ...REPOST, wasPrivate: true }]) {
      expect(reasons(launchId, { repostOf })).toEqual(["repost_source_required"]);
    }
    expect(reasons(launchId, { repostOf: { ...REPOST, opening: "" } })).toEqual([]);
    expect(reasons(launchId, { repostOf: { ...REPOST, url: ADDRESS, author: ` ${"a".repeat(200)} ` } })).toEqual([]);
    expect(reasons(launchId, { media: { assetIds: ["asset-1"] } })).toContain("repost_media_unsupported");
    expect(reasons(launchId, { repostOf: { ...REPOST, sourceId: "src_unknown" } })).toEqual(["repost_source_unknown"]);
    expect(reasons(launchId, { lineage: { sourceIds: ["src_note001"] } })).toEqual(["repost_source_not_in_lineage"]);
  });
});

describe("what the person sees (#563)", () => {
  const render = (writing: unknown) => renderToStaticMarkup(createElement(RepostSourceCard, { writing }));

  it("shows whose post it is, its link, the profile, and that the agent read it", async () => {
    const { contentItemId } = await materialize(await save(draft(await launch())));
    const html = render(readContentWriting(getContentItem(contentItemId)!));
    for (const text of [AUTHOR, `“${OPENING}”`, `href="${ADDRESS}"`, "Repost as Sam Sample", "as the agent read them", "an agent does it, once you have approved it and say so"]) {
      expect(html).toContain(text);
    }
  });

  it("stands on the page of the draft and on the page of the approved item", async () => {
    const launchId = await launch();
    const variantId = await save(draft(launchId));
    const { contentItemId } = await materialize(variantId);
    for (const page of [
      await VariantDetailPage({ params: Promise.resolve({ id: launchId, variantId }), searchParams: Promise.resolve({}) }),
      await ContentDetailPage({ params: Promise.resolve({ id: contentItemId }) }),
    ]) {
      const html = renderToStaticMarkup(page);
      for (const text of ["Repost of", AUTHOR, `“${OPENING}”`, `href="${ADDRESS}"`]) expect(html).toContain(text);
    }
  });

  it("says that a post has no text, and shows nothing for another draft", () => {
    expect(render({ surface: "linkedin/quote", repostOf: { ...STORED, opening: "" } })).toContain("This post has no text.");
    for (const writing of [null, { surface: "linkedin/post", repostOf: STORED }, { surface: "linkedin/quote" }]) expect(render(writing)).toBe("");
  });
});

describe("other drafts (#563)", () => {
  it("keep their hash and what they were sent with", () => {
    const writing = { platform: "linkedin", surface: "linkedin/post", units: buildWritingUnits(["Hello"]) };
    expect(computeAuditInputHash("Hello", { ...writing, repostOf: STORED })).toBe(computeAuditInputHash("Hello", writing));
    // Computed with the version before #563.
    expect(computeAuditInputHash("Hello", writing)).toBe("0379e13b539f3b2d978d7d6ada82e8f5a9f78201640158db8beb64cb7c717dd1");
  });
});

describe("a reposted post whose source is private (#563)", () => {
  /** Every answer in which an agent could meet the reposted post. */
  async function answers(launchId: string, contentItemId: string, over: Entry = {}) {
    const context = await invokeAgentTool("get_writing_context", { launchId, ...over }) as { variants: Entry[] };
    const content = await invokeAgentTool("get_content", { contentItemId, ...over }) as {
      contentItem: { writing: Entry; platformData: { writing?: Entry } }; gtm: { variant: { metadata?: { writing: Entry } } };
    };
    const lists = [
      await invokeAgentTool("query_launches", { ...over }),
      await invokeAgentTool("query_content", {}),
    ];
    return { variant: context.variants[0], content, lists };
  }

  it("is hidden with its source, everywhere, and says so", async () => {
    const launchId = await launch({ sources: [post({ sensitivity: PRIVATE }), note] });
    const variantId = await save(draft(launchId));
    const { contentItemId } = await materialize(variantId);
    for (const over of [{}, { includeLocalOnly: true }]) {
      const { variant, content, lists } = await answers(launchId, contentItemId, over);
      expect(variant).toMatchObject(HIDDEN);
      expect(content.contentItem.writing).toMatchObject(HIDDEN);
      expect(content.contentItem.platformData.writing).toMatchObject(HIDDEN);
      expect(content.gtm.variant.metadata!.writing).toMatchObject(HIDDEN);
      for (const word of [AUTHOR, OPENING]) expect(JSON.stringify({ variant, content, lists })).not.toContain(word);
      expect(JSON.stringify({ variant, content })).not.toContain(POST_ID);
    }
    // The person's own pages and the approval keep it.
    expect(stored(variantId).repostOf).toEqual({ ...STORED, wasPrivate: true });
  });

  const approveSource = async (launchId: string) => {
    const { launch: read } = await invokeAgentTool("get_writing_context", { launchId }) as { launch: { writing: { evidenceRevision: string } } };
    return invokeAgentTool("approve_launch_evidence", {
      launchId, evidenceRevision: read.writing.evidenceRevision, context: { sourceIds: ["src_repost1"], approval: YES },
    });
  };

  it("is shown again with its source, once the person approves that", async () => {
    const launchId = await launch({ sources: [post({ sensitivity: PRIVATE }), note] });
    const { contentItemId } = await materialize(await save(draft(launchId)));
    await approveSource(launchId);
    const { variant, content } = await answers(launchId, contentItemId);
    expect(variant.repostOf).toEqual(STORED);
    expect(variant).not.toHaveProperty("repostOfRedacted");
    for (const writing of [content.contentItem.writing, content.contentItem.platformData.writing!, content.gtm.variant.metadata!.writing]) {
      expect(writing.repostOf).toEqual(STORED);
    }
  });

  it("goes together with the texts of the launch", async () => {
    const launchId = await launch({ sources: [post({ sensitivity: PRIVATE }), note] });
    const { contentItemId } = await materialize(await save(draft(launchId)));
    const core = async () => (await invokeAgentTool("get_writing_context", { launchId }) as { launch: { writing: { spine: { message: Entry } } } }).launch.writing.spine.message;
    expect(await core()).toMatchObject({ core: null, coreRedacted: true });
    const closed = await answers(launchId, contentItemId);
    expect(closed.variant).toMatchObject(HIDDEN);
    for (const word of [AUTHOR, OPENING, CORE]) expect(JSON.stringify(closed)).not.toContain(word);

    // A public source and new texts for the launch are no approval of the reposted post.
    const { spine } = JSON.parse(getLaunchById(launchId)!.metadata ?? "{}").writing;
    const sources = [post({ title: undefined, excerpt: "Other words." }), note];
    await invokeAgentTool("upsert_launch", {
      id: launchId, name: "Reposts", metadata: { writing: { sources, spine: { ...spine, sources, message: { ...spine.message, core: "Another core." } } } },
    });
    expect(await core()).toMatchObject({ core: "Another core." });
    const open = await answers(launchId, contentItemId);
    expect(open.variant).toMatchObject(HIDDEN);
    expect(open.content.contentItem.writing).toMatchObject(HIDDEN);
    for (const word of [AUTHOR, OPENING, CORE]) expect(JSON.stringify(open)).not.toContain(word);

    // A new draft says what its writer read.
    await save(draft(launchId));
    expect((await answers(launchId, contentItemId)).variant).toMatchObject({ repostOf: STORED });
  });

  it("stays hidden when its source is gone or is another post now", async () => {
    for (const sources of [[note], [post({ url: ADDRESS.replace(POST_ID, OTHER_ID) }), note]]) {
      const launchId = await launch({ sources: [post({ sensitivity: PRIVATE }), note] });
      const { contentItemId } = await materialize(await save(draft(launchId)));
      const { spine } = JSON.parse(getLaunchById(launchId)!.metadata ?? "{}").writing;
      await invokeAgentTool("upsert_launch", { id: launchId, name: "Reposts", metadata: { writing: { sources, spine: { ...spine, sources } } } });
      const { variant, content } = await answers(launchId, contentItemId);
      expect(variant).toMatchObject(HIDDEN);
      expect(content.contentItem.writing).toMatchObject(HIDDEN);
    }
  });

  it("is hidden from the moment on when a public source turns private, becomes another post or is taken off", async () => {
    for (const sources of [[post({ sensitivity: PRIVATE }), note], [post({ url: ADDRESS.replace(POST_ID, OTHER_ID) }), note], [note]]) {
      const launchId = await launch();
      const { contentItemId } = await materialize(await save(draft(launchId)));
      expect((await answers(launchId, contentItemId)).variant).toMatchObject({ repostOf: STORED });
      const { spine } = JSON.parse(getLaunchById(launchId)!.metadata ?? "{}").writing;
      await invokeAgentTool("upsert_launch", { id: launchId, name: "Reposts", metadata: { writing: { sources, spine: { ...spine, sources } } } });
      const { variant, content } = await answers(launchId, contentItemId);
      expect(variant).toMatchObject(HIDDEN);
      expect(content.contentItem.writing).toMatchObject(HIDDEN);
    }
  });

  describe.each([
    ["the launch's own list", { sources: [post({ sensitivity: PRIVATE }), note] }, {}],
    ["the list of the spine", {}, { sources: [post({ sensitivity: PRIVATE }), note] }],
  ])("private only in %s", (_name, own, inSpine) => {
    const change = (launchId: string, writing: Entry, spineChange: Entry) => {
      const { spine } = JSON.parse(getLaunchById(launchId)!.metadata ?? "{}").writing;
      return invokeAgentTool("upsert_launch", {
        id: launchId, name: "Reposts", metadata: { writing: { ...writing, ...(Object.keys(spineChange).length ? { spine: { ...spine, ...spineChange } } : {}) } },
      });
    };
    const start = async () => {
      const launchId = await launch();
      await change(launchId, own, inSpine);
      const { contentItemId } = await materialize(await save(draft(launchId)));
      await isHidden(launchId, contentItemId);
      return { launchId, contentItemId };
    };
    const isHidden = async (launchId: string, contentItemId: string) => {
      const { variant, content } = await answers(launchId, contentItemId);
      expect(variant).toMatchObject(HIDDEN);
      expect(content.contentItem.writing).toMatchObject(HIDDEN);
      for (const word of [AUTHOR, OPENING]) expect(JSON.stringify({ variant, writing: content.contentItem.writing })).not.toContain(word);
    };

    it("is hidden, and stays so when the source becomes public without the person's approval", async () => {
      const { launchId, contentItemId } = await start();
      const sources = [post({ title: undefined, excerpt: "Other words." }), note];
      await change(launchId, { sources }, { sources, message: { core: "Another core.", supporting: [], proofClaimIds: [] } });
      await isHidden(launchId, contentItemId);
    });

    it("is shown once the person approves the source, also when the draft is stored anew", async () => {
      const { launchId, contentItemId } = await start();
      const approved = await approveSource(launchId);
      expect(approved).toMatchObject({ context: { approved: ["src_repost1"] } });
      const { variant, content } = await answers(launchId, contentItemId);
      expect([variant.repostOf, content.contentItem.writing.repostOf]).toEqual([STORED, STORED]);
      await save(draft(launchId));
      expect((await answers(launchId, contentItemId)).variant.repostOf).toEqual(STORED);
    });
  });

  it("is left out of a published item of a private launch, and the answer says so", async () => {
    const launchId = await launch({ scope: "local_only" });
    const { contentItemId } = await materialize(await save(draft(launchId)));
    updateContentItem(contentItemId, { status: "published" });
    const { content } = await answers(launchId, contentItemId);
    expect(content.contentItem.writing).toMatchObject({ ...HIDDEN, units: { texts: [OWN_WORDS] } });
  });

  it("is hidden in a private launch, and with the item of one", async () => {
    const launchId = await launch({ scope: "local_only" });
    const { contentItemId } = await materialize(await save(draft(launchId)));
    const closed = await answers(launchId, contentItemId);
    expect(closed.variant).toMatchObject(HIDDEN);
    for (const word of [AUTHOR, OPENING, POST_ID]) expect(JSON.stringify([closed.content, closed.lists])).not.toContain(word);
    // The flag opens the launch, but a source of a private launch needs the person's approval.
    const open = await answers(launchId, contentItemId, { includeLocalOnly: true });
    expect(open.variant).toMatchObject(HIDDEN);
    expect(open.content.contentItem.writing).toMatchObject({ ...HIDDEN, units: { texts: [OWN_WORDS] } });
  });

  it("isn't left behind in an item that becomes an ordinary post", async () => {
    const launchId = await launch({ sources: [post({ sensitivity: PRIVATE }), note] });
    const variantId = await save(draft(launchId));
    const { contentItemId } = await materialize(variantId);
    const ordinary = draft(launchId, { surface: "linkedin/post", formulaId: "linkedin/post/anaphora@1", repostOf: undefined });
    await invokeAgentTool("upsert_variant", { ...ordinary, id: variantId });
    expect(await materialize(variantId)).toMatchObject({ contentItemId });
    expect(db.select().from(variants).where(eq(variants.id, variantId)).get()!.metadata).not.toContain(AUTHOR);
    expect(getContentItem(contentItemId)!.platformData).not.toContain(AUTHOR);
  });
});
