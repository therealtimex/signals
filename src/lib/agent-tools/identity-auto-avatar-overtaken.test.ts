import { rmSync } from "node:fs";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { unavatarCooldownPath } from "@/lib/avatars/unavatar-cooldown";
import { mergeContacts } from "@/lib/contacts/dedupe/merge";
import { planAvatarCacheSweep, runAvatarCacheSweep } from "@/lib/db/avatar-cache-sweep";
import { db, sqlite } from "@/lib/db/client";
import { listIdentitiesByContact } from "@/lib/db/queries/identities";
import { createMediaAsset } from "@/lib/db/queries/media";
import { createMediaAttachment } from "@/lib/db/queries/media-attachments";
import { AVATAR_THROTTLE_COOLDOWN_SECONDS } from "@/lib/db/queries/profile-pipeline-backlog";
import { listScheduledJobs } from "@/lib/db/queries/scheduled-jobs";
import { contacts } from "@/lib/db/schema";
import { enrichContactAvatars, excludeSnowballViewerPhoto } from "@/lib/workflows/pipeline/handlers/enrich-contact-avatars";
import { resetCoreTables } from "@/test/db";

const START = 1_800_000_000;
let now = START;

const image = () => new Response("image", { headers: { "content-type": "image/png" } });
const none = () => new Response(null, { status: 404 });
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve)); };

const x = (handle: string, id = handle) => ({ platform: "x", platformUserId: id, platformHandle: handle });
const linkedIn = (slug: string) => ({ platform: "linkedin", platformUserId: slug, platformHandle: slug });
const X = "https://unavatar.io/x/";
const LINKEDIN = "https://unavatar.io/linkedin/user:";

const create = async (name: string, more: object = {}) =>
  (await invokeAgentTool("create_contact", { name, ...more }) as { id: string }).id;
const save = async (contactId: string, more: object) =>
  (await invokeAgentTool("upsert_contact_identity", { contactId, ...more }) as { avatarOutcome?: string }).avatarOutcome;
const notes = (id: string) =>
  JSON.parse(db.select().from(contacts).where(eq(contacts.id, id)).get()!.metadata ?? "{}").avatarEnrich ?? {};
/** Where the picture that the contact shows came from. */
const stored = (id: string) => sqlite.prepare(
  `SELECT a.source_url AS url FROM media_attachments m JOIN media_assets a ON a.id = m.media_asset_id
    WHERE m.parent_type = 'contact' AND m.parent_id = ? AND m.role = 'avatar'`,
).all(id).map((row) => (row as { url: string }).url);

function attachByHand(contactId: string) {
  const asset = createMediaAsset({
    filename: "own.png", storagePath: "own.png", mimeType: "image/png", fileSize: 3, origin: "upload",
    sourceUrl: "by hand", sha256: "own", scope: "local_only",
  } as Parameters<typeof createMediaAsset>[0]);
  createMediaAttachment({ mediaAssetId: asset.id, parentType: "contact", parentId: contactId, role: "avatar" });
}

/** Answers at once, except for the addresses that are held until they are let go. */
function serve(answer: (url: string) => Response, ...held: string[]) {
  const asked: string[] = [];
  const waiting = new Map<string, () => void>();
  vi.stubGlobal("fetch", async (url: string) => {
    asked.push(String(url));
    if (held.includes(String(url))) await new Promise<void>((resolve) => waiting.set(String(url), resolve));
    return answer(String(url));
  });
  return { asked, letGo: async (url: string) => { waiting.get(url)!(); await flush(); } };
}

const pipeline = (contactId: string) => enrichContactAvatars([contactId], {
  workflowRunId: "run", stepId: "avatar", trigger: "template", forcePersona: false, personaStale: false,
  fetchImpl: fetch, env: {}, appendThreadMessage: async () => undefined,
});

beforeEach(() => {
  resetCoreTables();
  now = START;
  vi.spyOn(Date, "now").mockImplementation(() => now * 1_000);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(unavatarCooldownPath(), { force: true });
});

/** Each starts a search that asks for the X account right away. */
const searches = [
  ["a lookup", (id: string, account: object) => save(id, { ...account, avatarUrl: "auto" })],
  ["a sweep", async () => void runAvatarCacheSweep()],
  ["a pipeline run", async (id: string) => void pipeline(id)],
] as const;

describe.each(searches)("while %s runs", (_kind, begin) => {
  const wrong = x("wrongperson", "4711");

  it("a corrected account doesn't get the picture of the wrong person", async () => {
    const source = serve(image, `${X}wrongperson`);
    const id = await create("Alice Hill", wrong);
    await begin(id, wrong);
    await flush();
    expect(source.asked).toEqual([`${X}wrongperson`]);
    expect(await save(id, { ...x("alicehill", "4711"), avatarUrl: "auto" })).toBe("queued");
    await source.letGo(`${X}wrongperson`);
    expect(stored(id)).toEqual([`${X}alicehill`]);
    expect(source.asked).toEqual([`${X}wrongperson`, `${X}alicehill`]);
  });

  it("the answer about the wrong person is none about the corrected account", async () => {
    const source = serve(none, `${X}wrongperson`);
    const id = await create("Alice Hill", wrong);
    await begin(id, wrong);
    await flush();
    await save(id, x("alicehill", "4711"));
    await source.letGo(`${X}wrongperson`);
    expect(source.asked).toEqual([`${X}wrongperson`]);
    expect(notes(id).exhaustedAt).toBeUndefined();
    expect(planAvatarCacheSweep().contactIds).toEqual([id]);
  });

  it("a removed account leaves no picture behind", async () => {
    const source = serve(image, `${X}wrongperson`);
    const id = await create("Alice Hill", wrong);
    await begin(id, wrong);
    await flush();
    await invokeAgentTool("remove_contact_identity", { contactId: id, identityId: listIdentitiesByContact(id)[0]!.id });
    await source.letGo(`${X}wrongperson`);
    expect(stored(id)).toEqual([]);
    expect(source.asked).toHaveLength(1);
  });

  it("a picture set by hand stays", async () => {
    const source = serve(image, `${X}wrongperson`);
    const id = await create("Alice Hill", wrong);
    await begin(id, wrong);
    await flush();
    attachByHand(id);
    await source.letGo(`${X}wrongperson`);
    expect(stored(id)).toEqual(["by hand"]);
    expect(notes(id).autoRequested).toBeUndefined();
  });

  it("a photo address that an agent saves goes before the one that is found", async () => {
    const photo = "https://pbs.twimg.com/alice.png";
    const source = serve(image, `${X}wrongperson`);
    const id = await create("Alice Hill", wrong);
    await begin(id, wrong);
    await flush();
    await save(id, { ...wrong, avatarUrl: photo });
    await source.letGo(`${X}wrongperson`);
    await runAvatarCacheSweep();
    expect(stored(id)).toEqual([photo]);
  });

  it("a request for a new account isn't lost, and nothing is asked twice", async () => {
    const source = serve((url) => (url.startsWith(X) ? none() : image()), `${X}wrongperson`);
    const id = await create("Alice Hill", wrong);
    await begin(id, wrong);
    await flush();
    expect(await save(id, { ...linkedIn("alice-hill"), avatarUrl: "auto" })).toBe("queued");
    await source.letGo(`${X}wrongperson`);
    expect(source.asked).toEqual([`${X}wrongperson`, `${LINKEDIN}alice-hill`]);
    expect(stored(id)).toEqual([`${LINKEDIN}alice-hill`]);
    expect(notes(id).autoRequested).toBeUndefined();
  });

  it("a second request for the same account is answered too, without asking again", async () => {
    const source = serve(none, `${X}wrongperson`);
    const id = await create("Alice Hill", wrong);
    await begin(id, wrong);
    await flush();
    expect(await save(id, { ...wrong, avatarUrl: "auto" })).toBe("queued");
    await source.letGo(`${X}wrongperson`);
    expect(source.asked).toHaveLength(1);
    expect(notes(id)).toEqual({ exhaustedAt: START });
  });
});

it("one request looks once, however often the contact is changed, and leaves the rest to the sweep", async () => {
  const asked: string[] = [];
  let id = "";
  vi.stubGlobal("fetch", async (url: string) => {
    asked.push(String(url));
    // Somebody corrects the account during the first two requests.
    if (asked.length <= 2) await save(id, x(`version${asked.length}`, "4711"));
    return image();
  });
  id = await create("Alice Hill");
  expect(await save(id, { ...x("version0", "4711"), avatarUrl: "auto" })).toBe("queued");
  await flush();
  expect(asked).toEqual([`${X}version0`]);
  expect(stored(id)).toEqual([]);
  expect(notes(id)).toEqual({ autoRequested: expect.any(String) });
  expect(listScheduledJobs({ enabled: true })).toMatchObject([{ status: "pending", runAt: START }]);
  await runAvatarCacheSweep();
  expect(stored(id)).toEqual([]);
  await runAvatarCacheSweep();
  expect(asked).toEqual([`${X}version0`, `${X}version1`, `${X}version2`]);
  expect(stored(id)).toEqual([`${X}version2`]);
  expect(notes(id).autoRequested).toBeUndefined();
});

it("a stored picture isn't kept for an account that was corrected during the download", async () => {
  const photo = "https://pbs.twimg.com/wrong.png";
  const source = serve(image, photo);
  const id = await create("Alice Hill", { ...x("wrongperson", "4711"), avatarUrl: photo });
  const sweep = runAvatarCacheSweep();
  await flush();
  await save(id, x("alicehill", "4711"));
  await source.letGo(photo);
  expect(await sweep).toMatchObject({ cached: 0, transient: 0 });
  expect(stored(id)).toEqual([]);
});

describe("while a sweep asks whether Gravatar has a picture", () => {
  const begin = async (answer: () => Response) => {
    let letGo!: () => void;
    const methods: unknown[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      methods.push(init.method);
      if (methods.length === 1) await new Promise<void>((resolve) => { letGo = resolve; });
      return answer();
    });
    const id = await create("Alice Hill", { email: "wrong@example.test", platform: "gmail", platformUserId: "alice" });
    void runAvatarCacheSweep();
    await flush();
    return { id, methods, letGo: async () => { letGo(); await flush(); } };
  };

  it.each([["has one", image], ["has none", none]])("nothing is noted for another address when it %s", async (_what, answer) => {
    const { id, letGo } = await begin(answer);
    sqlite.prepare("UPDATE contact_channels SET value = 'alice@example.test', value_normalized = 'alice@example.test' WHERE contact_id = ?").run(id);
    await letGo();
    expect(notes(id)).toEqual({});
  });

  it("a request doesn't ask again when it has none", async () => {
    const { id, methods, letGo } = await begin(none);
    expect(await save(id, { platform: "gmail", platformUserId: "alice", avatarUrl: "auto" })).toBe("queued");
    await letGo();
    expect(methods).toEqual(["HEAD"]);
    expect(notes(id)).toEqual({ gravatarMissAt: START, exhaustedAt: START });
  });

  it("a request loads the picture when it has one", async () => {
    const { id, methods, letGo } = await begin(image);
    expect(await save(id, { platform: "gmail", platformUserId: "alice", avatarUrl: "auto" })).toBe("queued");
    await letGo();
    expect(methods).toEqual(["HEAD", "GET"]);
    expect(stored(id)).toHaveLength(1);
  });
});

describe("a contact that is gone", () => {
  it.each([
    ["archived", (id: string) => invokeAgentTool("archive_contact", { contactId: id, reason: "fixture" })],
    ["merged", async (id: string, other: string) => mergeContacts({ primaryContactId: other, secondaryContactIds: [id] })],
    ["deleted", async (id: string) => void sqlite.prepare("DELETE FROM contacts WHERE id = ?").run(id)],
  ] as const)("isn't asked for by a sweep that began before it was %s", async (_how, leave) => {
    const source = serve(none, `${X}first`, `${X}second`);
    const other = await create("Other person", { platform: "gmail", platformUserId: "other" });
    attachByHand(other);
    const ids = { first: await create("First", x("first")), second: await create("Second", x("second")) };
    const sweep = runAvatarCacheSweep();
    await flush();
    const [begun] = source.asked;
    const next = begun === `${X}first` ? ids.second : ids.first;
    await leave(next, other);
    await source.letGo(begun!);
    await sweep;
    expect(source.asked).toEqual([begun]);
  });

  it.each(searches)("isn't asked for at the next service while %s runs", async (_kind, begin) => {
    const source = serve(none, `${X}first`);
    const id = await create("First", { email: "first@example.test", ...x("first") });
    await begin(id, x("first"));
    await flush();
    await invokeAgentTool("archive_contact", { contactId: id, reason: "fixture" });
    await source.letGo(`${X}first`);
    expect(source.asked).toEqual([`${X}first`]);
    expect(notes(id).exhaustedAt).toBeUndefined();
  });

  it.each(searches)("isn't asked for at the next address of the same service while %s runs", async (_kind, begin) => {
    const source = serve(none, `${LINKEDIN}first`);
    const id = await create("First", linkedIn("first"));
    await begin(id, linkedIn("first"));
    await flush();
    await invokeAgentTool("archive_contact", { contactId: id, reason: "fixture" });
    await source.letGo(`${LINKEDIN}first`);
    expect(source.asked).toEqual([`${LINKEDIN}first`]);
  });

  it.each(searches)("gets no picture that was on its way while %s runs", async (_kind, begin) => {
    const source = serve(image, `${X}first`);
    const id = await create("First", x("first"));
    await begin(id, x("first"));
    await flush();
    await invokeAgentTool("archive_contact", { contactId: id, reason: "fixture" });
    await source.letGo(`${X}first`);
    expect(stored(id)).toEqual([]);
  });
});

it.each([
  ["on a Gmail account", { platform: "gmail", platformUserId: "alice" }, "avatarUrl", "https://lh3.googleusercontent.com/photo.jpg"],
  ["in the data of a Gmail account", { platform: "gmail", platformUserId: "alice" }, "platformData", "https://lh3.googleusercontent.com/photo.jpg"],
  ["on an X account", x("alice"), "avatarUrl", "https://lh3.googleusercontent.com/photo.jpg"],
  ["with another port", x("alice"), "avatarUrl", "https://unavatar.io:8443/x/alice"],
  ["with a name before the host", x("alice"), "avatarUrl", `https://${["someone", "unavatar.io"].join("@")}/x/alice`],
])("a stored picture address %s is loaded by the sweep, and \"auto\" asks nobody else before", async (_where, account, at, photo) => {
  const source = serve((url) => (url === photo ? image() : none()));
  const id = await create("Alice Hill", { email: "alice@example.test" });
  await save(id, { ...account, ...(at === "avatarUrl" ? { avatarUrl: photo } : { platformData: { photoUrl: photo } }) });
  expect(await save(id, { ...account, avatarUrl: "auto" })).toBe("queued");
  await flush();
  expect(source.asked).toEqual([]);
  expect(listScheduledJobs({ enabled: true })).toMatchObject([{ status: "pending", runAt: START }]);
  expect((await runAvatarCacheSweep()).cached).toBe(1);
  expect(source.asked).toEqual([photo]);
  expect(notes(id).autoRequested).toBeUndefined();
});

it.each([
  ["the lookup can't be started", { pictures: "" }],
  ["the sweep can't be stored", { pictures: "https://pbs.twimg.com/alice.png" }],
])("answers queued once the request is noted, also when %s", async (_what, { pictures }) => {
  const source = serve(image);
  const id = await create("Alice Hill", { ...x("alice"), ...(pictures ? { avatarUrl: pictures } : {}) });
  sqlite.exec("CREATE TRIGGER refuse_job BEFORE INSERT ON scheduled_jobs BEGIN SELECT RAISE(ABORT, 'no job'); END");
  try {
    expect(await invokeAgentTool("upsert_contact_identity", { contactId: id, ...x("alice"), avatarUrl: "auto" }, {
      afterResponse: () => { throw new Error("no callback"); },
    })).toMatchObject({ avatarOutcome: "queued" });
  } finally {
    sqlite.exec("DROP TRIGGER refuse_job");
  }
  expect((await runAvatarCacheSweep()).cached).toBe(1);
  expect(source.asked).toHaveLength(1);
});

it.each([["now", {}, START], ["when a refused contact's wait is over", { throttledAt: START - 100 }, START - 100 + AVATAR_THROTTLE_COOLDOWN_SECONDS + 1]])(
  "plans a sweep for %s when the lookup or the first try to plan one fails", async (_when, avatarEnrich, runAt) => {
    serve(image);
    const id = await create("Alice Hill", x("alice"));
    db.update(contacts).set({ metadata: JSON.stringify({ avatarEnrich }) }).where(eq(contacts.id, id)).run();
    // Only the first try to store a job fails.
    sqlite.exec("CREATE TABLE tries (n); CREATE TRIGGER refuse_first BEFORE INSERT ON scheduled_jobs WHEN (SELECT count(*) FROM tries) = 0 BEGIN SELECT RAISE(FAIL, 'no job'); END");
    const errors = vi.mocked(console.error).mockImplementation(() => { sqlite.exec("INSERT INTO tries VALUES (1)"); });
    try {
      expect(await invokeAgentTool("upsert_contact_identity", { contactId: id, ...x("alice"), avatarUrl: "auto" }, {
        afterResponse: () => { throw new Error("no callback"); },
      })).toMatchObject({ avatarOutcome: "queued" });
    } finally {
      sqlite.exec("DROP TRIGGER refuse_first; DROP TABLE tries");
    }
    expect(errors).toHaveBeenCalledOnce();
    expect(listScheduledJobs({ enabled: true })).toMatchObject([{ status: "pending", runAt }]);
  },
);

it("a timeout or no network lets only this contact wait", async () => {
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    asked.push(String(url));
    if (asked.length === 1) throw new TypeError("fetch failed");
    return image();
  });
  const first = await create("First", { ...x("first"), avatarUrl: "auto" });
  await flush();
  const second = await create("Second", { ...x("second"), avatarUrl: "auto" });
  await flush();
  expect(asked).toEqual([`${X}first`, `${X}second`]);
  expect(stored(second)).toEqual([`${X}second`]);
  expect(notes(first)).toMatchObject({ autoRequested: expect.anything(), throttledAt: START });
});

describe("a merge", () => {
  const photoOf = (asset: string) =>
    `https://media.licdn.com/dms/image/v2/${asset}/profile-displayphoto-shrink_800_800/0/1?e=2147483647&v=beta&t=x`;

  it("takes along whose photo can't be the contact's", async () => {
    const [own, others] = ["D4E03AQVIEWERFIRST", "D4E03AQVIEWERSECOND"].map(photoOf) as [string, string];
    const source = serve(image);
    const kept = await create("Jane Doe");
    excludeSnowballViewerPhoto(kept, own);
    const gone = await create("Jane Doe", linkedIn("jane-doe"));
    await save(gone, { ...linkedIn("jane-doe"), platformData: { photoUrl: others } });
    excludeSnowballViewerPhoto(gone, others);
    mergeContacts({ primaryContactId: kept, secondaryContactIds: [gone] });
    expect(notes(kept).excludedLinkedInAssetIds).toHaveLength(2);
    await runAvatarCacheSweep();
    expect(source.asked).toEqual([`${LINKEDIN}jane-doe`]);
  });

  it("takes along an open request, and the wait after a refusal", async () => {
    const source = serve(() => new Response(null, { status: 503 }));
    const kept = await create("Jane Doe");
    db.update(contacts).set({ metadata: JSON.stringify({ avatarEnrich: { exhaustedAt: START - 5 }, own: 1 }) })
      .where(eq(contacts.id, kept)).run();
    const gone = await create("Jane Doe", { ...x("jane"), avatarUrl: "auto" });
    await flush();
    mergeContacts({ primaryContactId: kept, secondaryContactIds: [gone] });
    expect(notes(kept)).toEqual({ autoRequested: expect.anything(), throttledAt: START });
    expect(JSON.parse(db.select().from(contacts).where(eq(contacts.id, kept)).get()!.metadata!).own).toBe(1);
    expect(planAvatarCacheSweep().contactIds).toEqual([]);
    now = START + AVATAR_THROTTLE_COOLDOWN_SECONDS + 1;
    expect(planAvatarCacheSweep().contactIds).toEqual([kept]);
    expect(source.asked).toHaveLength(1);
  });

  it.each([["the kept contact", 0], ["the merged one", 1]])("ends an open request of %s when there is a picture now", async (_whose, asks) => {
    serve(() => new Response(null, { status: 503 }));
    const ids = [await create("Jane Doe", x("janekept")), await create("Jane Doe", x("janegone"))];
    await save(ids[asks]!, { ...x(["janekept", "janegone"][asks]!), avatarUrl: "auto" });
    await flush();
    attachByHand(ids[1 - asks]!);
    mergeContacts({ primaryContactId: ids[0]!, secondaryContactIds: [ids[1]!] });
    expect(stored(ids[0]!)).toEqual(["by hand"]);
    expect(notes(ids[0]!).autoRequested).toBeUndefined();
  });

  it.each([
    ["finds a picture", image, 0],
    ["finds none", none, 0],
    ["is refused", () => new Response(null, { status: 503 }), AVATAR_THROTTLE_COOLDOWN_SECONDS + 1],
    ["has no network", () => { throw new TypeError("fetch failed"); }, AVATAR_THROTTLE_COOLDOWN_SECONDS + 1],
  ])("while the lookup runs: the sweep gets the kept contact's picture when it %s", async (_how, answer, wait) => {
    let isFirst = true;
    const source = serve(() => { const first = isFirst; isFirst = false; return first ? answer() : image(); }, `${X}jane`);
    const kept = await create("Jane Doe");
    const gone = await create("Jane Doe", { ...x("jane"), avatarUrl: "auto" });
    await flush();
    mergeContacts({ primaryContactId: kept, secondaryContactIds: [gone] });
    await source.letGo(`${X}jane`);
    expect(source.asked).toEqual([`${X}jane`]);
    expect([stored(kept), stored(gone)]).toEqual([[], []]);
    expect(notes(kept).exhaustedAt).toBeUndefined();
    expect(listScheduledJobs({ enabled: true })).toMatchObject([{ status: "pending", runAt: START + wait }]);
    if (wait > 0) expect(planAvatarCacheSweep().contactIds).toEqual([]);
    now = START + wait;
    const sweep = runAvatarCacheSweep();
    await flush();
    await source.letGo(`${X}jane`);
    await sweep;
    expect(stored(kept)).toEqual([`${X}jane`]);
    expect(notes(kept).autoRequested).toBeUndefined();
  });

  it("before the lookup: the kept contact is looked up", async () => {
    const source = serve(image);
    const kept = await create("Jane Doe");
    let start!: () => Promise<void>;
    const { id: gone } = await invokeAgentTool("create_contact", { name: "Jane Doe", ...x("jane"), avatarUrl: "auto" },
      { afterResponse: (work) => { start = work; } }) as { id: string };
    mergeContacts({ primaryContactId: kept, secondaryContactIds: [gone] });
    await start();
    expect(stored(kept)).toEqual([`${X}jane`]);
    expect(source.asked).toHaveLength(1);
  });
});
