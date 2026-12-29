import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { niches } from "@/lib/db/schema";
import { mergeContacts } from "@/lib/contacts/dedupe/merge";
import { archiveContact, createContact, deleteContact, restoreContact } from "@/lib/db/queries/contacts";
import { upsertGraphEdge } from "@/lib/db/queries/graph";
import {
  describeAudience,
  describeLaunchAudience,
  getNewLaunchAudience,
} from "@/lib/db/queries/launch-audience";
import { upsertLaunch } from "@/lib/db/queries/launches";
import { upsertNiche } from "@/lib/db/queries/niches";
import { createSimulationRun } from "@/lib/db/queries/simulations";
import { upsertVariant } from "@/lib/db/queries/variants";
import { resetCoreTables } from "@/test/db";

let people = 0;

function join(contactId: string, nicheId: string, scope: "shared" | "local_only" = "shared") {
  upsertGraphEdge({
    edgeType: "belongs_to_niche",
    srcType: "contact",
    srcId: contactId,
    dstType: "niche",
    dstId: nicheId,
    scope,
    source: "test",
  });
}

function addMembers(nicheId: string, count: number): string[] {
  return Array.from({ length: count }, () => {
    const contact = createContact({ name: `Person ${++people}`, platform: "x", platformUserId: `p-${people}` });
    join(contact.id, nicheId);
    return contact.id;
  });
}

function simulate(launch: { id: string }) {
  const variant = upsertVariant({ launchId: launch.id, label: "A", body: "Copy" });
  return createSimulationRun({ variantId: variant.id });
}

const spec = (value: unknown) => JSON.stringify(value);

describe("the audience of a launch", () => {
  beforeEach(() => resetCoreTables());

  it("counts the people that a simulation takes, each once, and only shared members", () => {
    const robotics = upsertNiche({ name: "Robotics" });
    const climate = upsertNiche({ name: "Climate tech" });
    const [both, one] = addMembers(robotics.id, 2);
    join(both, climate.id);
    const other = addMembers(climate.id, 1)[0];
    const hidden = createContact({ name: "Hidden member", platform: "x", platformUserId: "hidden" });
    join(hidden.id, robotics.id, "local_only");

    const audienceSpec = { nicheIds: [robotics.id, climate.id] };
    const audience = describeLaunchAudience(spec(audienceSpec))!;
    expect(audience.niches.map((niche) => niche.name)).toEqual(["Robotics", "Climate tech"]);
    expect(audience).toMatchObject({ peopleCount: 3, sampleLimit: 100, sampleSize: null });

    const { agents } = simulate(upsertLaunch({ name: "Launch", audienceSpec }));
    expect(agents.map((agent) => agent.contactId).sort()).toEqual([both, one, other].sort());
  });

  it("follows the niche: a person who joins or leaves later counts at once", () => {
    const niche = upsertNiche({ name: "Robotics" });
    const [first] = addMembers(niche.id, 2);
    const launch = upsertLaunch({ name: "Launch", audienceSpec: { nicheIds: [niche.id] } });
    addMembers(niche.id, 2);
    expect(describeLaunchAudience(launch.audienceSpec)?.peopleCount).toBe(4);
    join(first, niche.id, "local_only");
    expect(describeLaunchAudience(launch.audienceSpec)?.peopleCount).toBe(3);
    expect(simulate(launch).run.agentCount).toBe(3);
  });

  it("counts everyone where a simulation takes only a sample", () => {
    const niche = upsertNiche({ name: "Robotics" });
    addMembers(niche.id, 101);
    const launch = upsertLaunch({ name: "Launch", audienceSpec: { nicheIds: [niche.id] } });
    expect(describeLaunchAudience(launch.audienceSpec)).toMatchObject({ peopleCount: 101, sampleLimit: 100 });
    expect(simulate(launch).run.agentCount).toBe(100);

    const small = upsertLaunch({ name: "Small", audienceSpec: { nicheIds: [niche.id], sampleSize: 5 } });
    expect(describeLaunchAudience(small.audienceSpec)).toMatchObject({ peopleCount: 101, sampleLimit: 5 });
    expect(simulate(small).run.agentCount).toBe(5);
  });

  it("says what has become of a niche", () => {
    const niche = upsertNiche({ name: "Robotics" });
    const stored = spec({ nicheIds: [niche.id] });
    const now = () => describeAudience(stored)!.niches[0];
    upsertNiche({ id: niche.id, name: "Robot makers" });
    expect(now()).toEqual({ id: niche.id, name: "Robot makers", isPrivate: false, closed: null });
    upsertNiche({ id: niche.id, name: "Robot makers", scope: "local_only", status: "archived" });
    expect(now()).toMatchObject({ isPrivate: true, closed: "archived" });
    upsertNiche({ id: niche.id, name: "Robot makers", status: "merged" });
    expect(now()).toMatchObject({ closed: "merged" });
    db.delete(niches).where(eq(niches.id, niche.id)).run();
    expect(now()).toEqual({ id: niche.id, name: null, isPrivate: false, closed: null });
  });

  it.each([
    ["nothing", {}],
    ["no niche", { nicheIds: [] }],
    ["single contacts too", { nicheIds: ["n"], contactIds: ["c"] }],
    ["an unknown field", { nicheIds: ["n"], region: "EU" }],
    ["a contact that isn't text", { contactIds: ["c", 7] }],
    ["contacts and an unknown field", { contactIds: ["c"], seed: 7 }],
    ["a niche that isn't text", { nicheIds: ["n", 7] }],
    ["niches that aren't a list", { nicheIds: "n" }],
    ["a sample size that isn't a number", { nicheIds: ["n"], sampleSize: "10" }],
    ["a sample size of zero", { nicheIds: ["n"], sampleSize: 0 }],
  ])("leaves an audience with %s as it is stored", (_name, stored) => {
    expect(describeLaunchAudience(spec(stored))).toBeNull();
    expect(describeAudience(spec(stored))).toBeNull();
  });

  describe("that names contacts one by one", () => {
    const add = (...names: string[]) =>
      names.map((name) => createContact({ name, platform: "x", platformUserId: name }).id);
    const merge = (primaryContactId: string, ...secondaryContactIds: string[]) =>
      mergeContacts({ primaryContactId, secondaryContactIds });

    it("is these people and no others, and the page and a run agree on it", () => {
      const niche = upsertNiche({ name: "Robotics" });
      addMembers(niche.id, 2);
      const [ana, bo, cy, di, ed, flo, gus] = add("Ana", "Bo", "Cy", "Di", "Ed", "Flo", "Gus");
      const contactIds = [ana, bo, cy, di, ed, flo];
      const launch = upsertLaunch({ name: "Launch", audienceSpec: { contactIds } });
      merge(bo, ana);
      merge(gus, bo, cy);
      archiveContact(di, "test");
      deleteContact(ed);

      const audience = describeLaunchAudience(launch.audienceSpec)!;
      expect(audience.named).toEqual({
        contacts: [
          { id: gus, name: "Gus", isArchived: false },
          { id: di, name: "Di", isArchived: true },
          { id: flo, name: "Flo", isArchived: false },
        ],
        missing: 1,
      });
      expect(audience).toMatchObject({ niches: [], namedCount: 6, peopleCount: 2, sampleLimit: 100 });
      const { run, agents } = simulate(launch);
      expect(agents.map((agent) => agent.contactId)).toEqual([gus, flo]);
      expect(describeAudience(run.populationSpec)?.namedCount).toBe(2);

      restoreContact(di);
      expect(describeLaunchAudience(launch.audienceSpec)?.peopleCount).toBe(3);
      expect(simulate(launch).run.agentCount).toBe(3);
    });

    it("finds the person at the end of a long row of merges", () => {
      const row = add(...Array.from({ length: 13 }, (_, index) => `Kim ${index}`));
      const launch = upsertLaunch({ name: "Launch", audienceSpec: { contactIds: [row[0]] } });
      row.slice(1).forEach((id, index) => merge(id, row[index]));
      expect(describeLaunchAudience(launch.audienceSpec)).toMatchObject({ peopleCount: 1, named: { contacts: [{ id: row[12] }], missing: 0 } });
      expect(simulate(launch).agents.map((agent) => agent.contactId)).toEqual([row[12]]);
    });

    it("has a run without people when nobody is left, like a niche without members", () => {
      const [ana, bo] = add("Ana", "Bo");
      archiveContact(ana, "test");
      deleteContact(bo);
      const named = simulate(upsertLaunch({ name: "Named", audienceSpec: { contactIds: [ana, bo] } }));
      const empty = simulate(upsertLaunch({ name: "Niche", audienceSpec: { nicheIds: [upsertNiche({ name: "Empty" }).id] } }));
      for (const { run, agents } of [named, empty]) expect([run.status, run.agentCount, agents]).toEqual(["pending", 0, []]);
      expect(describeAudience(named.run.populationSpec)?.namedCount).toBe(0);
      expect(describeLaunchAudience(spec({ contactIds: [] }))).toBeNull();
    });

    it("runs with a stored list as it is when something in it is no ID", () => {
      const launch = upsertLaunch({ name: "Launch", audienceSpec: { contactIds: [add("Ana")[0], 7] } });
      expect(() => simulate(launch)).toThrow("Contact not found: 7");
    });

    it("leaves IDs that a caller sends for a run as they are", () => {
      const [ana, bo, cy] = add("Ana", "Bo", "Cy");
      const launch = upsertLaunch({ name: "Launch", audienceSpec: { contactIds: [cy] } });
      const variant = upsertVariant({ launchId: launch.id, label: "A", body: "Copy" });
      const run = (contactIds: string[]) => createSimulationRun({ variantId: variant.id, populationSpec: { contactIds } });
      merge(bo, ana);
      archiveContact(cy, "test");
      expect(run([ana, cy]).agents.map((agent) => agent.contactId)).toEqual([ana, cy]);
      deleteContact(cy);
      expect(() => run([cy])).toThrow(/Contact not found/);
    });
  });

  it("offers a new launch only for a niche that the map shows", () => {
    const niche = upsertNiche({ name: "Robotics" });
    addMembers(niche.id, 2);
    expect(getNewLaunchAudience(niche.id)).toEqual({ nicheId: niche.id, name: "Robotics", peopleCount: 2 });
    upsertNiche({ id: niche.id, name: "Robotics", scope: "local_only" });
    expect(getNewLaunchAudience(niche.id)).toBeNull();
    for (const status of ["merged", "archived"] as const) {
      upsertNiche({ id: niche.id, name: "Robotics", scope: "shared", status });
      expect(getNewLaunchAudience(niche.id)).toBeNull();
    }
    expect(getNewLaunchAudience("no-such-niche")).toBeNull();
  });
});
