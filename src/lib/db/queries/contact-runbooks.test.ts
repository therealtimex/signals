import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/lib/db/client";
import { createContactEmployment } from "@/lib/db/queries/contact-employments";
import { createContact, getContactById } from "@/lib/db/queries/contacts";
import { createIdentity, updateIdentity } from "@/lib/db/queries/identities";
import { createOrg } from "@/lib/db/queries/orgs";
import { logSeenPost } from "@/lib/db/queries/seen-posts";
import { contactIdentities, contacts, interactions, orgs } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";
import { liveHook, runbookSynthesis } from "@/test/runbook-fixture";
import { getContactRunbookById, getContactRunbookState } from "./contact-runbooks";
import { assembleRunbookEvidence } from "./runbook-evidence";
import { completeRunbookJob, startRunbookJob } from "./runbook-jobs";

const T0 = 1_797_000_000;
const DONE = T0 + 60;

beforeEach(() => resetCoreTables());

/** A contact with an identity and an employer, and a fresh runbook written at DONE. */
function researched(synthesis = runbookSynthesis(), duringResearch: (contactId: string) => void = () => {}) {
  const contactId = createContact({ name: "Ann" }).id;
  const identity = createIdentity({
    contactId,
    platform: "x",
    platformUserId: nanoid(),
    platformHandle: "ann",
    bio: "Reporter",
    isActive: 1,
  });
  const org = createOrg({ name: "Daily Test", domain: "daily.test" });
  createContactEmployment({ contactId, orgId: org.id, title: "Reporter", isCurrent: true, source: "test" });
  const started = startRunbookJob({ contactId, goal: "connect", trigger: "user", promptVersion: 1, now: T0 });
  if (started.outcome !== "started") throw new Error(started.outcome);
  duringResearch(contactId);
  const done = completeRunbookJob({ jobId: started.job.id, synthesis, now: DONE });
  if (done.outcome !== "completed") throw new Error(JSON.stringify(done));
  return { contactId, identityId: identity.id, orgId: org.id, runbookId: done.runbook.id };
}

const read = (contactId: string, now = DONE + 10) => getContactRunbookState(contactId, "connect", { now });

function interaction(contactId: string, values: Partial<typeof interactions.$inferInsert> = {}) {
  db.insert(interactions)
    .values({
      id: nanoid(),
      contactId,
      interactionType: "reply",
      direction: "inbound",
      occurredAt: DONE + 5,
      source: "test",
      createdAt: DONE + 5,
      ...values,
    })
    .run();
}

describe("runbook freshness", () => {
  it("is fresh when nothing changed, and missing when there is none", () => {
    const { contactId, runbookId } = researched();
    expect(read(contactId)).toMatchObject({
      freshness: "fresh",
      reasons: [],
      newSeenPosts: 0,
      runbookId,
      scope: "shared",
      runbook: { id: runbookId, headline: "Lead with the local-first piece" },
    });
    expect(getContactRunbookState(contactId, "partnership")).toEqual({
      freshness: "missing",
      reasons: [],
      newSeenPosts: 0,
      runbookId: null,
      scope: null,
      runbook: null,
    });
  });

  it("expired: from expires_at on, and it outranks the other reasons", () => {
    const { contactId } = researched();
    const expiresAt = DONE + 72 * 3600;
    expect(read(contactId, expiresAt - 1).freshness).toBe("fresh");
    expect(read(contactId, expiresAt)).toMatchObject({ freshness: "expired", reasons: ["expired"] });
    interaction(contactId);
    expect(read(contactId, expiresAt)).toMatchObject({ freshness: "expired", reasons: ["expired", "new_interaction"] });
  });

  it.each<[string, (ids: ReturnType<typeof researched>) => void]>([
    ["the name", ({ contactId }) => db.update(contacts).set({ name: "Ann B" }).where(eq(contacts.id, contactId)).run()],
    ["a bio", ({ identityId }) => db.update(contactIdentities).set({ bio: "Editor" }).where(eq(contactIdentities.id, identityId)).run()],
    ["a handle", ({ identityId }) => db.update(contactIdentities).set({ platformHandle: "annb" }).where(eq(contactIdentities.id, identityId)).run()],
    ["a location", ({ identityId }) => db.update(contactIdentities).set({ location: "Hanoi" }).where(eq(contactIdentities.id, identityId)).run()],
    ["an identity switched off", ({ identityId }) => db.update(contactIdentities).set({ isActive: 0 }).where(eq(contactIdentities.id, identityId)).run()],
    ["the employer's domain", ({ orgId }) => db.update(orgs).set({ domain: "new.test" }).where(eq(orgs.id, orgId)).run()],
    ["a new job", ({ contactId }) => {
      const org = createOrg({ name: "Weekly Test" });
      createContactEmployment({ contactId, orgId: org.id, title: "Editor", isCurrent: true, startedAt: T0, source: "test" });
    }],
  ])("evidence_changed: %s", (_name, change) => {
    const ids = researched();
    change(ids);
    expect(read(ids.contactId)).toMatchObject({ freshness: "stale", reasons: ["evidence_changed"] });
  });

  it("a CRM edit during the research makes the result stale", () => {
    const { contactId } = researched(undefined, (id) => {
      db.update(contacts).set({ name: "Renamed" }).where(eq(contacts.id, id)).run();
    });
    expect(read(contactId).reasons).toEqual(["evidence_changed"]);
  });

  it("follower counts and sync times aren't evidence", () => {
    const { contactId, identityId } = researched();
    db.update(contactIdentities).set({ followersCount: 99, postsCount: 9, lastSyncedAt: DONE }).where(eq(contactIdentities.id, identityId)).run();
    db.update(contacts).set({ enrichmentScore: 80, tags: '["x"]' }).where(eq(contacts.id, contactId)).run();
    expect(read(contactId).freshness).toBe("fresh");
  });

  it("an empty bio or location, stored as null, as no text or as spaces, is the same fact", () => {
    const { contactId, identityId } = researched();
    const store = (values: { bio?: string | null; location?: string | null }) =>
      db.update(contactIdentities).set(values).where(eq(contactIdentities.id, identityId)).run();
    for (const location of ["", "  ", " \n", null]) {
      store({ location });
      expect(read(contactId).freshness).toBe("fresh");
    }
    store({ bio: "  " });
    expect(read(contactId).reasons).toEqual(["evidence_changed"]);
    const { evidence, evidenceHash } = assembleRunbookEvidence(contactId, "connect")!;
    expect(evidence).toMatchObject({ bio: null, location: null, identities: [{ bio: null, location: null }] });
    expect(getContactById(contactId)).toMatchObject({ bio: null, location: null });
    store({ bio: null });
    expect(assembleRunbookEvidence(contactId, "connect")!.evidenceHash).toBe(evidenceHash);
  });

  it("a sync that only changes which identity supplies the bio and location doesn't make it stale", () => {
    const contactId = createContact({ name: "Ann" }).id;
    const [first, second] = (["linkedin", "gmail"] as const).map((platform) => {
      const { id } = createIdentity({ contactId, platform, platformUserId: nanoid(), bio: `${platform} bio`, location: platform, isActive: 1 });
      db.update(contactIdentities).set({ isPrimary: 0, lastSyncedAt: T0 }).where(eq(contactIdentities.id, id)).run();
      return id;
    });
    const sync = (id: string, lastSyncedAt: number) =>
      db.update(contactIdentities).set({ lastSyncedAt }).where(eq(contactIdentities.id, id)).run();
    sync(first, T0 + 1);
    const started = startRunbookJob({ contactId, goal: "connect", trigger: "user", promptVersion: 1, now: T0 });
    if (started.outcome !== "started") throw new Error(started.outcome);
    expect(started.job.evidence).toMatchObject({ bio: "linkedin bio", location: "linkedin" });
    completeRunbookJob({ jobId: started.job.id, synthesis: runbookSynthesis(), now: DONE });
    sync(second, T0 + 2);
    expect(assembleRunbookEvidence(contactId, "connect")?.evidence.bio).toBe("gmail bio");
    expect(read(contactId).freshness).toBe("fresh");
    db.update(contactIdentities).set({ location: "Hanoi" }).where(eq(contactIdentities.id, first)).run();
    expect(read(contactId).reasons).toEqual(["evidence_changed"]);
  });

  it.each(["inbound", "mutual"] as const)("new_interaction: an %s one recorded since, whenever it happened", (direction) => {
    const { contactId } = researched();
    interaction(contactId, { direction, occurredAt: T0 - 86_400 });
    expect(read(contactId)).toMatchObject({ freshness: "stale", reasons: ["new_interaction"] });
  });

  it.each([["in the second the research started", T0], ["during the research", T0 + 30], ["in the second it ended", DONE]])(
    "new_interaction: one recorded %s, which the agent never saw",
    (_when, createdAt) => {
      const { contactId } = researched(undefined, (id) => interaction(id, { createdAt }));
      expect(read(contactId)).toMatchObject({ freshness: "stale", reasons: ["new_interaction"] });
    },
  );

  it("an outbound, undirected or earlier interaction doesn't make it stale", () => {
    const { contactId } = researched();
    interaction(contactId, { direction: "outbound" });
    interaction(contactId, { direction: null, interactionType: "note" });
    interaction(contactId, { createdAt: T0 - 1 });
    expect(read(contactId)).toMatchObject({ freshness: "fresh", newSeenPosts: 0 });
  });

  it("the job's own seen posts don't make it stale; later ones are counted, not a reason", () => {
    const { contactId } = researched(undefined, (id) => {
      const { seenPost } = logSeenPost({ contactId: id, url: "https://x.com/ann/1", excerpt: "One" });
      db.update(interactions).set({ createdAt: T0 + 30 }).where(eq(interactions.id, seenPost.id)).run();
    });
    expect(read(contactId)).toMatchObject({ freshness: "fresh", newSeenPosts: 0 });
    interaction(contactId, { interactionType: "post_seen", direction: "inbound", metadata: '{"url":"https://x.com/ann/2"}' });
    expect(read(contactId)).toMatchObject({ freshness: "fresh", newSeenPosts: 1 });
  });
});

describe("a private runbook", () => {
  it("keeps its freshness and id but not its content, unless asked for", () => {
    const { contactId, runbookId } = researched(
      runbookSynthesis({ liveHooks: [liveHook({ url: "https://x.com/ann/1" })] }),
      (id) => logSeenPost({ contactId: id, url: "https://x.com/ann/1", excerpt: "One" }),
    );
    const withheld = read(contactId);
    expect(withheld).toMatchObject({ freshness: "fresh", runbookId, scope: "local_only", runbook: null });
    expect(JSON.stringify(withheld)).not.toContain("local-first");
    expect(getContactRunbookState(contactId, "connect", { includeLocalOnly: true, now: DONE + 10 }).runbook?.id).toBe(runbookId);
  });
});

describe("a runbook read by its id", () => {
  it("is content-free when it is private", () => {
    const read = (scope: "shared" | "local_only") => {
      const contactId = createContact({ name: scope }).id;
      const started = startRunbookJob({
        contactId,
        goal: "connect",
        trigger: "user",
        promptVersion: 1,
        evidence: {},
        provenance: { scope },
        now: T0,
      });
      if (started.outcome !== "started") throw new Error(started.outcome);
      const done = completeRunbookJob({ jobId: started.job.id, synthesis: runbookSynthesis(), now: DONE });
      if (done.outcome !== "completed") throw new Error(done.outcome);
      return getContactRunbookById(done.runbook.id);
    };
    expect(read("shared")).toMatchObject({ private: false, runbook: { headline: runbookSynthesis().headline } });
    expect(read("local_only")).toEqual({ private: true, runbook: null });
    expect(getContactRunbookById("nothing")).toBeNull();
  });
});

describe("runbook evidence", () => {
  it("covers the shared CRM facts and nothing private", () => {
    const contactId = createContact({ name: "Ann" }).id;
    const org = createOrg({ name: "Secret Startup" });
    createContactEmployment({ contactId, orgId: org.id, title: "Founder", isCurrent: true, scope: "local_only", source: "test" });
    expect(assembleRunbookEvidence(contactId, "connect")).toMatchObject({
      evidence: { contactId, goal: "connect", name: "Ann", company: null, title: null, org: null, identities: [] },
      orgIds: [],
    });
    expect(assembleRunbookEvidence("nobody", "connect")).toBeNull();
  });

  it("reads a bio and location given when the contact was created, as the contact page does", () => {
    const metadata = (contactProfile: Record<string, string>) => JSON.stringify({ contactProfile });
    const contactId = createContact({ name: "Ann", metadata: metadata({ bio: "Writes about farms", location: "Hue" }) }).id;
    const before = assembleRunbookEvidence(contactId, "connect")!;
    expect(getContactById(contactId)).toMatchObject({ bio: "Writes about farms", location: "Hue" });
    expect(before.evidence).toMatchObject({ bio: "Writes about farms", location: "Hue" });

    const hashWith = (contactProfile: Record<string, string>) => {
      db.update(contacts).set({ metadata: metadata(contactProfile) }).where(eq(contacts.id, contactId)).run();
      return assembleRunbookEvidence(contactId, "connect")!.evidenceHash;
    };
    expect(hashWith({ bio: "Writes about farms", location: "Hue", headline: "Writer" })).toBe(before.evidenceHash);
    expect(hashWith({ bio: "Writes about boats", location: "Hue" })).not.toBe(before.evidenceHash);
    expect(hashWith({ bio: "  " })).toBe(hashWith({}));
  });

  it("gives no email address or phone number as a name or handle", () => {
    const contactId = createContact({ name: "+1 555 0100 222" }).id;
    const add = (platform: "gmail" | "whatsapp" | "x", platformHandle: string) =>
      createIdentity({ contactId, platform, platformUserId: platformHandle, platformHandle, isActive: 1, isPrimary: platform === "gmail" ? 1 : 0 });
    add("gmail", "ann@example.com");
    add("whatsapp", "15550100222");
    add("x", "ann");
    const { evidence } = assembleRunbookEvidence(contactId, "connect")!;
    expect(evidence).toMatchObject({
      name: "(name not known)",
      primaryChannel: { channel: "gmail", marked: true },
      identities: [
        { platform: "gmail", handle: null },
        { platform: "whatsapp", handle: null },
        { platform: "x", handle: "ann" },
      ],
    });
  });

  it("keeps the primary account in the evidence and out of the hash", () => {
    const contactId = createContact({ name: "Ann" }).id;
    const add = (platform: "x" | "linkedin", isPrimary: number) =>
      createIdentity({ contactId, platform, platformUserId: platform, platformHandle: "ann", isActive: 1, isPrimary });
    const x = add("x", 1);
    const linkedin = add("linkedin", 0);
    const before = assembleRunbookEvidence(contactId, "connect")!;
    expect(before.evidence.primaryChannel).toEqual({ channel: "x", marked: true });

    // The hash as it was before the evidence had this key.
    const { bio: _bio, location: _location, primaryChannel: _primaryChannel, ...hashed } = before.evidence;
    expect(Object.keys(hashed)).toEqual(["contactId", "goal", "name", "title", "company", "identities", "org"]);
    expect(before.evidenceHash).toBe(createHash("sha256").update(JSON.stringify(hashed)).digest("hex"));

    updateIdentity(x.id, { isPrimary: 0 });
    updateIdentity(linkedin.id, { isPrimary: 1 });
    const after = assembleRunbookEvidence(contactId, "connect")!;
    expect(after.evidence.primaryChannel).toEqual({ channel: "linkedin", marked: true });
    expect(after.evidenceHash).toBe(before.evidenceHash);
  });

  it("hashes by goal and contact, and not by the order identities were added", () => {
    const contactId = createContact({ name: "Ann" }).id;
    const add = (platform: "x" | "linkedin", id: string, owner = contactId) =>
      createIdentity({ contactId: owner, platform, platformUserId: id, platformHandle: platform, isActive: 1, isPrimary: platform === "x" ? 1 : 0 });
    const hash = (goal: "connect" | "partnership" = "connect") => assembleRunbookEvidence(contactId, goal)!.evidenceHash;
    add("x", "i1");
    add("linkedin", "i2");
    const forward = hash();
    expect(hash("partnership")).not.toBe(forward);
    db.delete(contactIdentities).where(eq(contactIdentities.contactId, contactId)).run();
    add("linkedin", "i3");
    add("x", "i4");
    expect(hash()).toBe(forward);

    const namesake = createContact({ name: "Ann" }).id;
    add("x", "i5", namesake);
    add("linkedin", "i6", namesake);
    const other = assembleRunbookEvidence(namesake, "connect")!;
    expect({ ...other.evidence, contactId }).toEqual(assembleRunbookEvidence(contactId, "connect")!.evidence);
    expect(other.evidenceHash).not.toBe(forward);
  });
});
