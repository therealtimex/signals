import { rmSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { unavatarCooldownPath } from "@/lib/avatars/unavatar-cooldown";
import { AVATAR_CACHE_SWEEP_JOB_TYPE, runAvatarCacheSweep } from "@/lib/db/avatar-cache-sweep";
import { db, sqlite } from "@/lib/db/client";
import { publicIdentity } from "@/lib/db/identity-profile-values";
import { listIdentitiesByContact, updateIdentity } from "@/lib/db/queries/identities";
import { createMediaAsset } from "@/lib/db/queries/media";
import { createMediaAttachment } from "@/lib/db/queries/media-attachments";
import { listScheduledJobs } from "@/lib/db/queries/scheduled-jobs";
import type { XUser } from "@/lib/platforms/x/client";
import { hydrateXProfiles } from "@/lib/workflows/pipeline/handlers/hydrate-x-profiles";
import { resetCoreTables } from "@/test/db";

type Row = Record<string, unknown>;
const X = "https://unavatar.io/x/";
const x = (handle: string, id = handle) => ({ platform: "x", platformUserId: id, platformHandle: handle });

/** Calls a tool and waits for the search that it leaves for after the answer. */
const call = async (tool: string, input: Row) => {
  let work: (() => Promise<void>) | undefined;
  const result = await invokeAgentTool(tool, input, { afterResponse: (start) => { work = start; } }) as Row;
  await work?.();
  return result;
};
const asked: string[] = [];
/** The addresses without a picture. */
const missing = new Set<string>();
/** The address of each stored picture that the contact shows. */
const stored = (id: string) => sqlite.prepare(
  `SELECT a.source_url FROM media_attachments m JOIN media_assets a ON a.id = m.media_asset_id
    WHERE m.parent_type = 'contact' AND m.parent_id = ? AND m.role = 'avatar'`,
).pluck().all(id);

beforeEach(() => {
  resetCoreTables();
  asked.length = 0;
  missing.clear();
  vi.stubGlobal("fetch", vi.fn(async (url: unknown) => {
    asked.push(String(url));
    if (missing.has(String(url))) return new Response(null, { status: 404 });
    return new Response("image", { headers: { "content-type": "image/png" } });
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(unavatarCooldownPath(), { force: true });
});

describe("an account that is corrected after its picture was found (#814)", () => {
  it.each([
    ["another handle", x("wrongperson", "4711"), x("alicehill", "4711")],
    ["another ID and handle", x("wrongperson"), x("alicehill")],
    ["another ID, the same handle", x("wrongperson", "4711"), x("wrongperson", "4712")],
  ])("loses it and gets its own with auto: %s", async (_what, wrong, right) => {
    const contactId = (await call("create_contact", { name: "Alice Probe", ...wrong, avatarUrl: "auto" })).id as string;
    expect(stored(contactId)).toEqual([`${X}wrongperson`]);
    const id = listIdentitiesByContact(contactId)[0]!.id;

    expect((await call("upsert_contact_identity", { id, contactId, ...right, avatarUrl: "auto" })).avatarOutcome).toBe("queued");

    expect(asked).toEqual([`${X}wrongperson`, `${X}${right.platformHandle}`]);
    expect(stored(contactId)).toEqual([`${X}${right.platformHandle}`]);
    expect(listIdentitiesByContact(contactId)[0]!.avatarUrl).toBe(`${X}${right.platformHandle}`);
  });

  it("loses it without auto too, and nothing is asked", async () => {
    const contactId = (await call("create_contact", { name: "Alice Probe", ...x("wrongperson"), avatarUrl: "auto" })).id as string;
    const id = listIdentitiesByContact(contactId)[0]!.id;

    await call("upsert_contact_identity", { id, contactId, ...x("alicehill") });

    expect(asked).toEqual([`${X}wrongperson`]);
    expect(stored(contactId)).toEqual([]);
    expect(listIdentitiesByContact(contactId)[0]!.avatarUrl).toBeNull();
  });
});

/** A contact with a picture that was found for its X account. */
async function known(handle = "wrongperson", id = handle): Promise<{ contactId: string; id: string }> {
  const contactId = (await call("create_contact", { name: "Alice Probe", ...x(handle, id), avatarUrl: "auto" })).id as string;
  expect(stored(contactId)).toEqual([`${X}${handle}`]);
  asked.length = 0;
  return { contactId, id: listIdentitiesByContact(contactId)[0]!.id };
}
function upload(contactId: string, sourceUrl: string): void {
  const { id } = createMediaAsset({ filename: "me.png", storagePath: "me.png", mimeType: "image/png", fileSize: 1, origin: "upload", sourceUrl });
  createMediaAttachment({ mediaAssetId: id, parentType: "contact", parentId: contactId, role: "avatar" });
}
const account = (contactId: string, id: string) => listIdentitiesByContact(contactId).find((one) => one.id === id)!;
const sweeps = () => listScheduledJobs().filter((job) => job.jobType === AVATAR_CACHE_SWEEP_JOB_TYPE && job.status === "pending");
const TWIMG = "https://pbs.twimg.com/profile_images/1/wrong_normal.jpg";
const SENT = "https://pictures.example/alice.png";

/** The X profile step, for the account with this numeric ID or handle. */
async function readFromX(contactId: string, user: Partial<XUser>) {
  const profile = { id: "4711", username: "wrongperson", name: "Alice Probe", profile_image_url: TWIMG, ...user } as XUser;
  await hydrateXProfiles([contactId], {
    workflowRunId: "run", stepId: "hydrate", trigger: "template", forcePersona: false, personaStale: false,
    fetchImpl: fetch, env: process.env, appendThreadMessage: async () => undefined,
  }, undefined, async (requests) => new Map(requests.map(({ userId }) => [userId, { status: "hydrated" as const, user: profile }])));
}

describe("the picture that comes afterwards (#814)", () => {
  it("is asked for by the regular sweep, without a person", async () => {
    const { contactId, id } = await known();
    sqlite.prepare("DELETE FROM scheduled_jobs").run();
    sqlite.prepare("UPDATE contacts SET metadata = json_set(metadata, '$.avatarEnrich.exhaustedAt', unixepoch()) WHERE id = ?").run(contactId);

    await call("upsert_contact_identity", { id, contactId, ...x("alicehill") });

    expect(sweeps()).toHaveLength(1);
    await runAvatarCacheSweep();
    expect(asked).toEqual([`${X}alicehill`]);
    expect(stored(contactId)).toEqual([`${X}alicehill`]);
  });

  it("is asked for once for each name when two sources write them in turns", async () => {
    const { contactId, id } = await known("oldname", "4711");
    for (const name of ["newname", "oldname", "newname", "@OldName", "newname"]) {
      await call("upsert_contact_identity", { contactId, ...x(name, "4711") });
      await runAvatarCacheSweep();
      const url = `${X}${name.replace("@OldName", "oldname")}`;
      if (name !== "@OldName") expect(stored(contactId)).toEqual([url]);
      else expect(stored(contactId)).toHaveLength(1);
    }
    expect(asked.map((url) => url.toLowerCase())).toEqual([`${X}newname`]);
    expect(account(contactId, id).avatarUrl).toBe(`${X}newname`);
  });
});

describe("a name that comes back (#814)", () => {
  const rename = (contactId: string, name: string) => call("upsert_contact_identity", { contactId, ...x(name, "4711") });

  const files = () => sqlite.prepare("SELECT count(*) FROM media_assets").pluck().get();
  const correct = (contactId: string, change: Row) =>
    call("upsert_contact_identity", { id: listIdentitiesByContact(contactId)[0]!.id, contactId, ...change });

  it("brings back a picture that X sent, after another handle and ID", async () => {
    const contactId = (await call("create_contact", { name: "Alice Probe", ...x("wrongperson", "4711") })).id as string;
    await readFromX(contactId, {});
    await runAvatarCacheSweep();
    expect(stored(contactId)).toEqual([TWIMG]);
    asked.length = 0;

    await correct(contactId, x("alicehill", "4712"));
    expect(stored(contactId)).toEqual([]);
    await correct(contactId, x("wrongperson", "4711"));

    expect(stored(contactId)).toEqual([TWIMG]);
    expect(listIdentitiesByContact(contactId)[0]!.avatarUrl).toBe(TWIMG);
    expect([asked, files()]).toEqual([[], 1]);
  });

  it("takes an Instagram picture off with the handle, and brings it back with it", async () => {
    const picture = "https://scontent.cdninstagram.com/alice.jpg";
    const instagram = (platformHandle: string) => ({ platform: "instagram", platformUserId: "99", platformHandle });
    const contactId = (await call("create_contact", { name: "Alice Probe", ...instagram("alice.old") })).id as string;
    updateIdentity(listIdentitiesByContact(contactId)[0]!.id, { avatarUrl: picture }, ["avatarUrl"]);
    await runAvatarCacheSweep();
    expect(stored(contactId)).toEqual([picture]);

    await correct(contactId, instagram("alice.new"));
    expect(stored(contactId)).toEqual([]);
    await runAvatarCacheSweep();
    await correct(contactId, instagram("alice.old"));

    expect(stored(contactId)).toEqual([picture]);
    expect([asked, files()]).toEqual([[picture], 1]);
  });

  it("is downloaded once for each name when both sources send their picture in turns", async () => {
    const send = (contactId: string, name: string) => call("upsert_contact_identity", {
      contactId, ...x(name, "4711"), platformData: { profile_image_url: `https://pbs.twimg.com/${name}.jpg` },
    });
    const contactId = (await call("create_contact", { name: "Alice Probe" })).id as string;
    for (const name of ["oldname", "newname", "oldname", "newname", "oldname", "newname", "oldname"]) {
      await send(contactId, name);
      await runAvatarCacheSweep();
      expect(stored(contactId)).toEqual([`https://pbs.twimg.com/${name}.jpg`]);
    }
    expect([asked, files()]).toEqual([["https://pbs.twimg.com/oldname.jpg", "https://pbs.twimg.com/newname.jpg"], 2]);
  });

  it("is asked for once when the other name has no picture", async () => {
    missing.add(`${X}newname`);
    const { contactId } = await known("oldname", "4711");
    for (const name of ["newname", "oldname", "newname", "oldname", "newname", "oldname"]) {
      await rename(contactId, name);
      await runAvatarCacheSweep();
      expect(stored(contactId)).toEqual(name === "oldname" ? [`${X}oldname`] : []);
    }
    expect([asked, files()]).toEqual([[`${X}newname`], 1]);
  });

  it("is noted for the last five accounts, and no route shows the note", async () => {
    const { contactId, id } = await known("name0", "4711");
    for (const n of [1, 2, 3, 4, 5, 6]) {
      await rename(contactId, `name${n}`);
      await runAvatarCacheSweep();
    }
    const notes = JSON.parse(account(contactId, id).platformData!).signalsProfile.formerAccounts as Row[];
    expect(notes.map((one) => one.platformHandle)).toEqual(["name1", "name2", "name3", "name4", "name5"]);

    const { GET } = await import("@/app/api/contacts/[id]/route");
    const shown = await (await GET(new Request("http://localhost/") as never, { params: Promise.resolve({ id: contactId }) })).text();
    expect(shown).toContain("name6");
    expect(shown).not.toMatch(/name[0-5]|formerAccounts/);
    expect(JSON.stringify(await call("get_contact", { contactId }))).not.toMatch(/name[0-5]|formerAccounts/);
  });

  it.each([["address", "source_url = 'https://pictures.example/other.png'"], ["origin", "origin = 'upload'"]])(
    "isn't taken from a file whose %s changed", async (_what, change) => {
      const { contactId } = await known("oldname", "4711");
      await rename(contactId, "newname");
      sqlite.prepare(`UPDATE media_assets SET ${change}`).run();
      await rename(contactId, "oldname");
      expect(stored(contactId)).toEqual([]);
    });

  it("doesn't bring back a picture that a person removed", async () => {
    const { contactId, id } = await known("oldname", "4711");
    await rename(contactId, "newname");
    expect(account(contactId, id).platformData).toContain("formerAccounts");
    await rename(contactId, "oldname");
    expect(stored(contactId)).toEqual([`${X}oldname`]);
    // The note names former accounts only.
    expect(account(contactId, id).platformData).not.toContain("formerAccounts");
    sqlite.prepare("DELETE FROM media_attachments WHERE parent_id = ?").run(contactId);
    await rename(contactId, "newname");
    await rename(contactId, "oldname");
    expect(stored(contactId)).toEqual([]);
  });

  it("doesn't replace an uploaded picture", async () => {
    const { contactId } = await known("oldname", "4711");
    await rename(contactId, "newname");
    upload(contactId, SENT);
    await rename(contactId, "oldname");
    expect(stored(contactId)).toEqual([SENT]);
  });

  it("brings nothing to an inactive account", async () => {
    const { contactId } = await known("oldname", "4711");
    await rename(contactId, "newname");
    await call("upsert_contact_identity", { contactId, ...x("oldname", "4711"), isActive: false });
    expect(stored(contactId)).toEqual([]);
  });

  it("doesn't bring back a removed picture that was noted while the account was inactive", async () => {
    const { contactId } = await known("oldname", "4711");
    await rename(contactId, "newname");
    await call("upsert_contact_identity", { contactId, ...x("oldname", "4711"), isActive: false });
    await call("upsert_contact_identity", { contactId, ...x("oldname", "4711"), isActive: true });
    await rename(contactId, "newname");
    await rename(contactId, "oldname");
    expect(stored(contactId)).toEqual([]);
  });

  it("leaves metadata alone that can't take the time without a picture", async () => {
    missing.add(`${X}newname`);
    const { contactId } = await known("oldname", "4711");
    await rename(contactId, "newname");
    await runAvatarCacheSweep();
    await rename(contactId, "oldname");
    sqlite.prepare("UPDATE contacts SET metadata = 'from an old import' WHERE id = ?").run(contactId);
    await rename(contactId, "newname");
    expect(sqlite.prepare("SELECT metadata FROM contacts WHERE id = ?").pluck().get(contactId)).toBe("from an old import");
  });

  it("comes back although the note has items that are no account", async () => {
    const { contactId, id } = await known("oldname", "4711");
    await rename(contactId, "newname");
    const data = JSON.parse(account(contactId, id).platformData!);
    const [note] = data.signalsProfile.formerAccounts;
    data.signalsProfile.formerAccounts = [null, 7, "x", { ...note, platformUserId: 4711 }, note, { ...note, platformHandle: 7 }, { ...note, platform: null }];
    sqlite.prepare("UPDATE contact_identities SET platform_data = ? WHERE id = ?").run(JSON.stringify(data), id);
    await rename(contactId, "oldname");
    expect(stored(contactId)).toEqual([`${X}oldname`]);
  });

  it("is asked for again when an agent's request is still open, although there was none before", async () => {
    missing.add(`${X}newname`);
    const { contactId } = await known("oldname", "4711");
    await rename(contactId, "newname");
    await runAvatarCacheSweep();
    await rename(contactId, "third");
    sqlite.prepare("UPDATE contacts SET metadata = json_set(metadata, '$.avatarEnrich.autoRequested', 'open') WHERE id = ?").run(contactId);
    asked.length = 0;
    missing.clear();
    await rename(contactId, "newname");
    await runAvatarCacheSweep();
    expect(asked).toEqual([`${X}newname`]);
    expect(stored(contactId)).toEqual([`${X}newname`]);
  });

  it.each(["[1]", '"text"', "7"])("is looked up without a note in metadata that is %s", async (metadata) => {
    missing.add(`${X}newname`);
    const { contactId } = await known("oldname", "4711");
    sqlite.prepare("UPDATE contacts SET metadata = ? WHERE id = ?").run(metadata, contactId);
    await rename(contactId, "newname");
    await runAvatarCacheSweep();
    expect(asked).toContain(`${X}newname`);
    expect(sqlite.prepare("SELECT metadata FROM contacts WHERE id = ?").pluck().get(contactId)).toBe(metadata);
  });

  it("doesn't bring back a file that was deleted", async () => {
    const { contactId } = await known("oldname", "4711");
    await rename(contactId, "newname");
    sqlite.prepare("DELETE FROM media_assets").run();
    await rename(contactId, "oldname");
    expect(stored(contactId)).toEqual([]);
  });

  it("never takes the file of another contact", async () => {
    const other = await known("alicehill", "1");
    await call("upsert_contact_identity", { id: other.id, contactId: other.contactId, ...x("someoneelse", "1") });
    const { contactId, id } = await known();
    await call("upsert_contact_identity", { id, contactId, ...x("alicehill") });
    expect(stored(contactId)).toEqual([]);
    expect(asked).toEqual([]);
  });
});

it("several corrections in a row plan one sweep (#814)", async () => {
  const people = [await known("wrongone"), await known("wrongtwo"), await known("wrongthree")];
  sqlite.prepare("DELETE FROM scheduled_jobs").run();
  for (const [i, { contactId, id }] of people.entries()) {
    await call("upsert_contact_identity", { id, contactId, ...x(`right${i}`) });
  }
  expect(sweeps()).toHaveLength(1);
});

describe("the same account (#814)", () => {
  it.each([
    ["the letter case and the @ of the handle", x("wrongperson"), [x("WrongPerson"), x("@wrongperson"), x("wrongperson")]],
    ["the numeric ID in place of the handle", x("wrongperson"), [x("wrongperson", "4711"), x("WrongPerson", "4711")]],
    ["the handle in place of the numeric ID", x("wrongperson", "4711"), [x("wrongperson")]],
  ])("keeps its picture, and nothing is asked again: %s", async (_what, before, changes) => {
    const { contactId, id } = await known(before.platformHandle, before.platformUserId);
    for (const change of changes) {
      expect((await call("upsert_contact_identity", { id, contactId, ...change, avatarUrl: "auto" })).avatarOutcome).toBe("cached");
      expect(stored(contactId)).toEqual([`${X}wrongperson`]);
      expect(account(contactId, id).avatarUrl).toBe(`${X}wrongperson`);
    }
    expect(asked).toEqual([]);
  });

  it("keeps it when the X profile step finds the numeric ID", async () => {
    const { contactId, id } = await known();
    await readFromX(contactId, {});
    expect(account(contactId, id)).toMatchObject({ platformUserId: "4711", avatarUrl: TWIMG });
    expect(stored(contactId)).toEqual([`${X}wrongperson`]);
  });
});

describe("a corrected account (#814)", () => {
  const correct = { ...x("alicehill", "4712") };

  it("loses both pictures after the X profile step: the address of X and the stored one", async () => {
    const { contactId, id } = await known();
    await readFromX(contactId, {});

    await call("upsert_contact_identity", { id, contactId, ...correct });

    expect(stored(contactId)).toEqual([]);
    const after = account(contactId, id);
    expect(after.avatarUrl).toBeNull();
    expect(JSON.parse(publicIdentity(after).platformData!)).not.toHaveProperty("profile_image_url");
    expect(JSON.parse(publicIdentity(after).platformData!)).toHaveProperty("profileHydratedAt");
    await runAvatarCacheSweep();
    expect(asked).toEqual([`${X}alicehill`]);
  });

  it("gets no picture from the old account's data, whose long numbers stay as they are", async () => {
    const { contactId, id } = await known();
    const data = '{"rest":{"picture":"kept"},"long":12345678901234567890,"picture":"https://pictures.example/wrong.png"}';
    sqlite.prepare("UPDATE contact_identities SET platform_data = ? WHERE id = ?").run(data, id);

    await call("upsert_contact_identity", { id, contactId, ...correct });

    expect(publicIdentity(account(contactId, id)).platformData).toBe('{"rest":{"picture":"kept"},"long":12345678901234567890}');
    await runAvatarCacheSweep();
    expect(asked).toEqual([`${X}alicehill`]);
  });

  it("takes the picture from data that comes with the correction", async () => {
    const { contactId, id } = await known();
    const profile_image_url = "https://pbs.twimg.com/profile_images/2/alice.jpg";
    await call("upsert_contact_identity", { id, contactId, ...correct, platformData: { profile_image_url } });
    expect(account(contactId, id).avatarUrl).toBe(profile_image_url);
    expect(stored(contactId)).toEqual([]);
  });

  it("isn't brought back by an agent that sends everything it read with another handle", async () => {
    const { contactId, id } = await known();
    await readFromX(contactId, {});
    const { avatarUrl, platformData, platformUserId } = publicIdentity(account(contactId, id));
    const data = JSON.parse(platformData!);
    expect([avatarUrl, data.profile_image_url]).toEqual([TWIMG, TWIMG]);

    await call("upsert_contact_identity", {
      id, contactId, platform: "x", platformUserId, platformHandle: "alicehill", avatarUrl, platformData: { ...data, picture: SENT },
    });

    const after = publicIdentity(account(contactId, id));
    const { profile_image_url: _old, ...rest } = data;
    expect(JSON.parse(after.platformData!)).toEqual({ ...rest, picture: SENT });
    expect(after.avatarUrl).toBeNull();
    expect(stored(contactId)).toEqual([]);
  });

  it("shows the address that comes with the correction", async () => {
    const { contactId, id } = await known();
    await call("upsert_contact_identity", { id, contactId, ...correct, avatarUrl: SENT });
    expect(stored(contactId)).toEqual([]);
    expect(account(contactId, id).avatarUrl).toBe(SENT);
  });

  it("keeps an address that a caller sent, and its stored picture", async () => {
    const contactId = (await call("create_contact", { name: "Alice Probe", ...x("wrongperson"), avatarUrl: SENT })).id as string;
    await runAvatarCacheSweep();
    const { id } = listIdentitiesByContact(contactId)[0]!;
    expect(stored(contactId)).toEqual([SENT]);
    await call("upsert_contact_identity", { id, contactId, ...correct });
    expect(account(contactId, id).avatarUrl).toBe(SENT);
    expect(stored(contactId)).toEqual([SENT]);
  });

  it("keeps an address empty that was cleared here, also for later answers of X", async () => {
    const { contactId, id } = await known();
    updateIdentity(id, { avatarUrl: null });
    await call("upsert_contact_identity", { id, contactId, ...correct });
    expect(account(contactId, id).avatarUrl).toBeNull();
    expect(stored(contactId)).toEqual([]);
    updateIdentity(id, { avatarUrl: TWIMG }, ["avatarUrl"]);
    expect(account(contactId, id).avatarUrl).toBeNull();
    // Back to the first name: its stored picture doesn't come back either.
    await call("upsert_contact_identity", { id, contactId, ...x("wrongperson", "4711") });
    expect(stored(contactId)).toEqual([]);
  });

  it("stays without an address when the correction clears it", async () => {
    const { contactId, id } = await known();
    updateIdentity(id, { platformUserId: "4712", platformHandle: "alicehill", avatarUrl: null });
    updateIdentity(id, { avatarUrl: TWIMG }, ["avatarUrl"]);
    expect(account(contactId, id).avatarUrl).toBeNull();
  });

  it("keeps the picture that an earlier version stored with the contact itself", async () => {
    const contactId = (await call("create_contact", { name: "Alice Probe", ...x("wrongperson") })).id as string;
    const { id } = listIdentitiesByContact(contactId)[0]!;
    sqlite.prepare("UPDATE contacts SET metadata = json_object('legacyAvatarUrl', ?) WHERE id = ?").run(SENT, contactId);
    await runAvatarCacheSweep();
    expect([stored(contactId), account(contactId, id).avatarUrl]).toEqual([[SENT], SENT]);
    await call("upsert_contact_identity", { id, contactId, ...correct });
    expect([stored(contactId), account(contactId, id).avatarUrl]).toEqual([[SENT], SENT]);
  });

  it.each([["null", "null"], ["text that isn't JSON", "from an old import"], ["a list", "[1]"]])(
    "is corrected on a contact whose metadata is %s, which stays", async (_what, metadata) => {
      const { contactId, id } = await known();
      sqlite.prepare("UPDATE contacts SET metadata = ? WHERE id = ?").run(metadata, contactId);
      await call("upsert_contact_identity", { id, contactId, ...correct });
      expect(stored(contactId)).toEqual([]);
      expect(sqlite.prepare("SELECT metadata FROM contacts WHERE id = ?").pluck().get(contactId)).toBe(metadata);
    });

  it("isn't another one when LinkedIn's own ID takes the place of the profile name", async () => {
    const contactId = (await call("create_contact", { name: "Alice Probe", platform: "linkedin", platformUserId: "alice-hill", avatarUrl: "auto" })).id as string;
    const picture = "https://unavatar.io/linkedin/user:alice-hill";
    expect(stored(contactId)).toEqual([picture]);
    const { id } = listIdentitiesByContact(contactId)[0]!;
    await call("upsert_contact_identity", { id, contactId, platform: "linkedin", platformUserId: "ACoAAB1", platformHandle: "alice-hill" });
    expect(stored(contactId)).toEqual([picture]);
    expect(asked).toEqual([picture]);
  });

  it("isn't changed at all when the picture can't be taken off", async () => {
    const { contactId, id } = await known();
    const before = account(contactId, id);
    sqlite.exec("CREATE TRIGGER keep_links BEFORE DELETE ON media_attachments BEGIN SELECT RAISE(ABORT, 'kept'); END");
    try {
      expect(() => updateIdentity(id, { platformUserId: "4712", platformHandle: "alicehill" })).toThrow("kept");
    } finally {
      sqlite.exec("DROP TRIGGER keep_links");
    }
    expect(account(contactId, id)).toEqual(before);
  });

  it("keeps an uploaded picture, also one that came from the same address", async () => {
    const { contactId, id } = await known();
    upload(contactId, `${X}wrongperson`);
    await call("upsert_contact_identity", { id, contactId, ...correct });
    expect(stored(contactId)).toEqual([`${X}wrongperson`]);
  });

  it("keeps the stored picture of another account of the contact", async () => {
    const { contactId, id } = await known();
    await call("upsert_contact_identity", { contactId, platform: "bluesky", platformUserId: "alice.test", platformHandle: "alice.test", avatarUrl: `${X}wrongperson` });
    await call("upsert_contact_identity", { id, contactId, ...correct });
    expect(stored(contactId)).toEqual([`${X}wrongperson`]);
    expect(account(contactId, id).avatarUrl).toBeNull();
  });

  it("clears an address without a note only when Signals built it", async () => {
    for (const [url, after] of [[`${X}wrongperson`, null], [SENT, SENT]] as const) {
      resetCoreTables();
      const { contactId, id } = await known();
      sqlite.prepare("UPDATE contact_identities SET platform_data = NULL, avatar_url = ? WHERE id = ?").run(url, id);
      await call("upsert_contact_identity", { id, contactId, ...correct });
      expect(account(contactId, id).avatarUrl).toBe(after);
    }
  });

  it("leaves the file in the media list, and a rollback brings the picture back", async () => {
    const { contactId, id } = await known();
    const assets = () => sqlite.prepare("SELECT * FROM media_assets").all();
    const before = [assets(), account(contactId, id)];
    expect(() => db.transaction(() => {
      updateIdentity(id, { platformUserId: "4712", platformHandle: "alicehill" });
      expect(stored(contactId)).toEqual([]);
      throw new Error("rolled back");
    })).toThrow("rolled back");
    expect([assets(), account(contactId, id)]).toEqual(before);
    expect(stored(contactId)).toEqual([`${X}wrongperson`]);

    await call("upsert_contact_identity", { id, contactId, ...correct });
    expect(stored(contactId)).toEqual([]);
    expect(assets()).toEqual(before[0]);
  });
});
