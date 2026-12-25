import { existsSync, rmSync } from "node:fs";
import { eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { unavatarCooldownPath } from "@/lib/avatars/unavatar-cooldown";
import { AVATAR_CACHE_SWEEP_JOB_TYPE, runAvatarCacheSweep } from "@/lib/db/avatar-cache-sweep";
import { db, sqlite } from "@/lib/db/client";
import { AVATAR_THROTTLE_COOLDOWN_SECONDS } from "@/lib/db/queries/profile-pipeline-backlog";
import { getScheduledJob } from "@/lib/db/queries/scheduled-jobs";
import { contacts, scheduledJobs } from "@/lib/db/schema";
import { executeScheduledJob } from "@/lib/scheduler/runner";
import { enrichContactAvatars } from "@/lib/workflows/pipeline/handlers/enrich-contact-avatars";
import { resetCoreTables } from "@/test/db";

const START = 1_800_000_000;
const PAUSE = AVATAR_THROTTLE_COOLDOWN_SECONDS;

let now = START;

const image = () => new Response("image", { headers: { "content-type": "image/png" } });
const refused = () => new Response(null, { status: 503 });

const waitingSweeps = () =>
  db.select().from(scheduledJobs).all()
    .filter((job) => job.jobType === AVATAR_CACHE_SWEEP_JOB_TYPE && job.status === "pending");

function storeSweep(status: "pending" | "running"): string {
  const id = nanoid();
  db.insert(scheduledJobs)
    .values({ id, jobType: AVATAR_CACHE_SWEEP_JOB_TYPE, status, runAt: now, enabled: 1, payload: "{}" })
    .run();
  return id;
}

const account = (name: string) => ({ platform: "x", platformUserId: name, platformHandle: name });

async function addContact(name: string, avatarUrl?: string): Promise<string> {
  const { id } = await invokeAgentTool("create_contact", { name, ...account(name), avatarUrl }) as { id: string };
  return id;
}

async function askForPicture(contactId: string, name: string): Promise<unknown> {
  const { avatarOutcome } = await invokeAgentTool("upsert_contact_identity", {
    contactId, ...account(name), avatarUrl: "auto",
  }) as { avatarOutcome: unknown };
  await new Promise((resolve) => setImmediate(resolve));
  return avatarOutcome;
}

const avatarState = (id: string) =>
  JSON.parse(db.select().from(contacts).where(eq(contacts.id, id)).get()!.metadata ?? "{}").avatarEnrich ?? {};

/** A picture source that answers only when it is told to. */
function heldSource() {
  const asked: string[] = [];
  const answers: ((response: Response) => void)[] = [];
  vi.stubGlobal("fetch", (url: string) => {
    asked.push(String(url));
    return new Promise<Response>((resolve) => answers.push(resolve));
  });
  return {
    asked,
    answer: async (response: Response) => {
      await vi.waitFor(() => expect(answers.length).toBeGreaterThan(0));
      answers.shift()!(response);
    },
  };
}

describe("a request for a picture and the sweep", () => {
  beforeEach(() => {
    resetCoreTables();
    now = START;
    vi.spyOn(Date, "now").mockImplementation(() => now * 1_000);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    sqlite.exec("DROP TRIGGER IF EXISTS refuse_contact_update");
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    rmSync(unavatarCooldownPath(), { force: true });
  });

  it("leaves the time of the next sweep to the one that is running", async () => {
    for (const name of ["one", "two", "three"]) await addContact(name, `https://pbs.twimg.com/${name}.png`);
    const source = heldSource();
    const running = storeSweep("pending");
    executeScheduledJob(running);
    await vi.waitFor(() => expect(source.asked).toHaveLength(1));

    const late = await addContact("late", "https://pbs.twimg.com/late.png");
    expect(await askForPicture(late, "late")).toBe("queued");
    expect(waitingSweeps()).toEqual([]);

    // Three refusals in a row: the sweep gives up, and its pause holds for the new contact too.
    for (let i = 0; i < 3; i++) await source.answer(refused());
    await vi.waitFor(() => expect(getScheduledJob(running)?.status).toBe("completed"));
    expect(waitingSweeps().map((job) => job.runAt)).toEqual([START + PAUSE]);
    expect(source.asked).not.toContain("https://pbs.twimg.com/late.png");
  });

  it.each([
    ["finds a picture", image, 0],
    ["is refused", refused, 1],
  ])("isn't repeated by a sweep that comes to the contact while the lookup runs and %s", async (_how, answer, sweeps) => {
    const contact = await addContact("both");
    const source = heldSource();
    expect(await askForPicture(contact, "both")).toBe("queued");
    expect(source.asked).toEqual(["https://unavatar.io/x/both"]);

    const sweep = runAvatarCacheSweep();
    await new Promise((resolve) => setImmediate(resolve));
    await source.answer(answer());
    expect(await sweep).toMatchObject({ selected: 1, cached: 0, transient: 0 });
    expect(source.asked).toHaveLength(1);
    expect(waitingSweeps()).toHaveLength(sweeps);
    expect(sqlite.prepare("SELECT count(*) AS n FROM media_attachments").get()).toEqual({ n: 1 - sweeps });
  });

  it("stands back for a sweep that is at the contact, and then looks only if the request is still open", async () => {
    const contact = await addContact("shared");
    const source = heldSource();
    const ask = async () => {
      let start!: () => Promise<void>;
      expect(await invokeAgentTool("upsert_contact_identity", { contactId: contact, ...account("shared"), avatarUrl: "auto" },
        { afterResponse: (work) => { start = work; } })).toMatchObject({ avatarOutcome: "queued" });
      return start;
    };
    // The sweep began before the request, so it doesn't end it. The lookup doesn't ask the same again.
    const before = runAvatarCacheSweep();
    const first = (await ask())();
    await new Promise((resolve) => setImmediate(resolve));
    expect(source.asked).toHaveLength(1);
    await source.answer(new Response(null, { status: 404 }));
    await before;
    await first;
    expect(source.asked).toHaveLength(1);
    expect(avatarState(contact)).toEqual({ exhaustedAt: START });

    // These begin after the request, so their answer is the answer: no picture, then a picture.
    for (const [asked, cached, answer] of [[2, 0, new Response(null, { status: 404 })], [3, 1, image()]] as const) {
      const start = await ask();
      const after = runAvatarCacheSweep();
      const lookup = start();
      await source.answer(answer);
      await Promise.all([after, lookup]);
      expect(source.asked).toHaveLength(asked);
      expect((await after).cached).toBe(cached);
    }
  });

  it("still gets a sweep when the running one fails", async () => {
    await addContact("first", "https://pbs.twimg.com/first.png");
    const source = heldSource();
    const running = storeSweep("pending");
    executeScheduledJob(running);
    await vi.waitFor(() => expect(source.asked).toHaveLength(1));
    const late = await addContact("late", "https://pbs.twimg.com/late.png");
    expect(await askForPicture(late, "late")).toBe("queued");

    // The sweep can't note the refusal, so it ends with an error and plans nothing.
    sqlite.exec(`CREATE TRIGGER refuse_contact_update BEFORE UPDATE ON contacts
                 BEGIN SELECT RAISE(ABORT, 'no write'); END`);
    await source.answer(refused());
    await vi.waitFor(() => expect(getScheduledJob(running)?.status).toBe("failed"));
    expect(waitingSweeps().map((job) => job.runAt)).toEqual([START]);
  });

  it("isn't held up by a sweep that a crash has left as running", async () => {
    storeSweep("running");
    const contact = await addContact("after", "https://pbs.twimg.com/after.png");
    expect(await askForPicture(contact, "after")).toBe("queued");
    expect(waitingSweeps().map((job) => job.runAt)).toEqual([START]);
  });

  it("is asked for by the sweep, also right after unavatar.io refused somebody else", async () => {
    const asked: string[] = [];
    let answer = refused;
    vi.stubGlobal("fetch", async (url: string) => {
      asked.push(String(url));
      return answer();
    });
    const names = ["first", "second", "third", "fourth"];
    const ids: string[] = [];
    for (const name of names) {
      ids.push(await addContact(name));
      expect(await askForPicture(ids.at(-1)!, name)).toBe("queued");
    }
    // The first was refused; the others were not asked and wait as long as it does.
    expect(asked).toEqual(["https://unavatar.io/x/first"]);
    expect(waitingSweeps().map((job) => job.runAt)).toEqual([START + PAUSE + 1]);

    // Just before their wait ends, somebody else is refused.
    now = START + PAUSE;
    rmSync(unavatarCooldownPath());
    await askForPicture(await addContact("other"), "other");
    expect(existsSync(unavatarCooldownPath())).toBe(true);
    asked.length = 0;

    now = START + PAUSE + 1;
    let report = await runAvatarCacheSweep();
    // Three real refusals end the sweep, and not three contacts that it left out.
    expect(report).toMatchObject({ stoppedEarly: true, transient: 3 });
    expect(asked).toHaveLength(3);

    // The fourth didn't get a new wait, so the next sweep begins with it.
    const [left] = names.filter((name) => !asked.includes(`https://unavatar.io/x/${name}`));
    expect(avatarState(ids[names.indexOf(left!)]!).throttledAt).toBe(START);
    asked.length = 0;
    answer = image;
    report = await runAvatarCacheSweep();
    expect(asked).toEqual([`https://unavatar.io/x/${left}`]);
    expect(report.cached).toBe(1);
  });

  it("keeps a verified Gravatar when the lookup is refused, and stores the picture later", async () => {
    const { id } = await invokeAgentTool("create_contact", {
      name: "Verified", email: "verified@example.test", platform: "gmail", platformUserId: "verified",
    }) as { id: string };
    db.update(contacts)
      .set({ metadata: JSON.stringify({ avatarEnrich: { gravatarVerifiedAt: START - 60 } }) })
      .where(eq(contacts.id, id)).run();
    const shown = async () =>
      (await invokeAgentTool("get_contact", { contactId: id }) as { resolvedAvatarUrl: string }).resolvedAvatarUrl;
    const gravatar = await shown();
    expect(gravatar).toMatch(/^https:\/\/www\.gravatar\.com\/avatar\//);

    vi.stubGlobal("fetch", async () => refused());
    expect(await invokeAgentTool("upsert_contact_identity", {
      contactId: id, platform: "gmail", platformUserId: "verified", avatarUrl: "auto",
    })).toMatchObject({ avatarOutcome: "queued" });
    await vi.waitFor(() => expect(waitingSweeps().map((job) => job.runAt)).toEqual([START + PAUSE + 1]));
    expect(await shown()).toBe(gravatar);

    now = START + PAUSE + 1;
    const methods: unknown[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      methods.push(init.method);
      return image();
    });
    expect((await runAvatarCacheSweep()).cached).toBe(1);
    expect(methods).toEqual(["GET"]);
    expect(await shown()).toMatch(/^\/api\/media\//);
  });

  it("ends with the answer that there is no picture", async () => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      asked.push(String(url));
      return new Response(null, { status: 404 });
    });
    const contact = await addContact("nobody");
    await askForPicture(contact, "nobody");
    expect(asked).toEqual(["https://unavatar.io/x/nobody"]);
    expect(avatarState(contact)).toEqual({ exhaustedAt: START });
    expect(waitingSweeps()).toEqual([]);
  });

  it("asks no service in a pipeline run that has said its limit is reached", async () => {
    vi.stubGlobal("fetch", async () => refused());
    const contact = await addContact("limited");
    await askForPicture(contact, "limited");
    const fetchImpl = vi.fn();
    const report = await enrichContactAvatars([contact], {
      workflowRunId: "run", stepId: "avatar", trigger: "template", forcePersona: false, personaStale: false,
      fetchImpl, env: {}, appendThreadMessage: async () => undefined, isExplicitSelection: true,
      runScope: {
        contactIds: [contact], resources: new Map(), deferCleanup: () => undefined,
        limitedPictureHosts: new Set(["unavatar.io"]),
      },
    });
    expect(report.outcomes).toMatchObject([{ status: "skipped", reason: "picture_host_limited" }]);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(avatarState(contact).autoRequested).toEqual(expect.any(String));
  });

  it("loads a platform picture that came in after the request", async () => {
    vi.stubGlobal("fetch", async () => refused());
    const contact = await addContact("later");
    await askForPicture(contact, "later");
    const avatarUrl = "https://pbs.twimg.com/later.png";
    await invokeAgentTool("upsert_contact_identity", { contactId: contact, ...account("later"), avatarUrl });
    now = START + PAUSE + 1;
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      asked.push(String(url));
      return image();
    });
    expect((await runAvatarCacheSweep()).cached).toBe(1);
    expect(asked).toEqual([avatarUrl]);
    expect(avatarState(contact).autoRequested).toBeUndefined();
  });
});
