import { beforeEach, describe, expect, it, vi } from "vitest";
import { listContactChannels } from "@/lib/db/queries/contact-channels";
import { createContact, listContacts, updateContact } from "@/lib/db/queries/contacts";
import { createIdentity, listIdentitiesByContact } from "@/lib/db/queries/identities";
import { importLinkedInCsv, parseLinkedInCsv } from "@/lib/platforms/linkedin/csv-import";
import { syncContactsFromLinkedIn } from "@/lib/platforms/sync-linkedin-contacts";
import { needsOwnDecision } from "@/lib/workflows/dedupe-template";
import { googleWays, resetGoogleTables } from "@/test/google-cards";
import { buildDedupeReview } from "./review";
import { runDedupeMerge } from "./run-merge";
import { runScheduledDedupeMerge } from "./scheduled-merge";

const google = vi.hoisted(() => ({ people: [] as unknown[] }));
vi.mock("@/lib/platforms/gmail/client", () => ({ getGoogleContacts: vi.fn(async () => ({ connections: google.people })) }));
const linkedin = vi.hoisted(() => ({ connections: [] as unknown[] }));
vi.mock("@/lib/platforms/linkedin/client", () => ({ getConnections: vi.fn(async () => ({ elements: linkedin.connections })) }));

const people = () => listContacts({ pageSize: 50 }).data;
const names = () => people().map(({ name }) => name).sort();
const groups = async (tiers: (1 | 2 | 3)[] = [1, 2, 3]) =>
  (await buildDedupeReview({ tiers })).groups.map(({ members, tier, confidence, reason }) => [members.map(({ name }) => name).sort(), tier, confidence, reason]);
/** What the schedule and "Merge all" of the exact groups do without anybody deciding. */
async function mergeUnattended() {
  await runScheduledDedupeMerge();
  await runDedupeMerge({ groups: (await buildDedupeReview({ tiers: [1] })).groups.filter((group) => !needsOwnDecision(group)) });
}

beforeEach(resetGoogleTables);

describe.each(googleWays(google))("Google handles, $way", ({ bring }) => {
  const alice = { shown: "Alice Hill", given: "Alice", family: "Hill", emails: ["home@example.com"], id: "alice" };
  const bob = { shown: "Bob Hill", given: "Bob", family: "Hill", emails: ["home@example.com"], id: "bob" };

  it("keeps two people with one address and asks about them", async () => {
    await bring(alice, bob);
    await mergeUnattended();
    expect(names()).toEqual(["Alice Hill", "Bob Hill"]);
    expect(await groups()).toEqual([[["Alice Hill", "Bob Hill"], 1, 0.8, "Same email address, but the names differ"]]);
  });

  it("keeps two people with one name and no address, and shows them at tier 2", async () => {
    const anh = { shown: "Nguyễn Văn Anh", given: "Anh", family: "Nguyễn Văn" };
    await bring({ ...anh, phone: "+84901111111", id: "a1" }, { ...anh, phone: "+84902222222", id: "a2" });
    await mergeUnattended();
    expect(names()).toEqual(["Nguyễn Văn Anh", "Nguyễn Văn Anh"]);
    expect(await groups()).toEqual([[names(), 2, 0.85, "Identical normalized name with sparse secondary record"]]);
  });

  it("still merges one person with one address", async () => {
    createContact({ name: "Alice Hill", email: "alice@example.com" });
    await bring({ ...alice, emails: ["home@example.com"] });
    const [first, second] = people();
    for (const { id } of [first!, second!]) updateContact(id, { email: "home@example.com" });
    await mergeUnattended();
    expect(names()).toEqual(["Alice Hill"]);
  });

  it("gives every contact the address that is its handle", async () => {
    await bring(alice, bob, { shown: "Carol Lee", emails: ["Carol@Example.com", "lee@example.com"], id: "carol" });
    const missing = people().filter(({ id }) => {
      const addresses = listContactChannels(id).map(({ value }) => value.toLowerCase());
      return listIdentitiesByContact(id).some(({ platformHandle }) => !addresses.includes(platformHandle!.toLowerCase()));
    });
    expect(people()).toHaveLength(3);
    expect(missing).toEqual([]);
  });
});

describe("LinkedIn handles", () => {
  const sync = async (...connections: { id: string; localizedFirstName?: string; localizedLastName?: string; vanityName?: string }[]) => {
    linkedin.connections = connections;
    await syncContactsFromLinkedIn("google-account");
  };
  const file = (...rows: string[]) =>
    importLinkedInCsv(parseLinkedInCsv(["First Name,Last Name,URL,Email Address,Company,Position,Connected On", ...rows].join("\r\n")));

  it.each([
    ["two words", { localizedFirstName: "Anh", localizedLastName: "Nguyễn" }, { localizedFirstName: "ANH", localizedLastName: "NGUYỄN" }],
    ["one word", { localizedFirstName: "Madonna" }, { localizedLastName: "MADONNA" }],
  ])("isn't proof when the sync has only the name, %s", async (_, one, other) => {
    await sync({ id: "l1", ...one }, { id: "l2", ...other });
    await mergeUnattended();
    expect(people()).toHaveLength(2);
    expect(await groups([1])).toEqual([]);
  });

  it("isn't proof when both contacts were renamed since", async () => {
    await sync({ id: "l1", localizedFirstName: "Madonna" }, { id: "l2", localizedFirstName: "Madonna" });
    people().forEach(({ id }, at) => updateContact(id, { name: ["Madonna Smith", "Madonna Jones"][at] }));
    await mergeUnattended();
    expect(names()).toEqual(["Madonna Jones", "Madonna Smith"]);
  });

  it("isn't proof when every name of both contacts was changed since", async () => {
    await sync({ id: "l1", localizedFirstName: "Madonna" }, { id: "l2", localizedFirstName: "Madonna" });
    people().forEach(({ id }, at) => updateContact(id, [{ name: "Eva Smith", firstName: "Eva", lastName: "Smith" }, { name: "Mia Jones", firstName: "Mia", lastName: "Jones" }][at]!));
    await mergeUnattended();
    expect(names()).toEqual(["Eva Smith", "Mia Jones"]);
  });

  it.each([
    ["the shown name", { name: "Madonna", firstName: "Eva", lastName: "Smith" }, { name: "Madonna", firstName: "Mia", lastName: "Jones" }],
    ["the first and last name", { name: "Eva Smith", firstName: "Madonna", lastName: "" }, { name: "Mia Jones", firstName: "", lastName: "Madonna" }],
  ])("isn't proof when it is only %s", async (_, ...both) => {
    both.forEach((person, at) => {
      const { id } = createContact(person);
      createIdentity({ contactId: id, platform: "linkedin", platformUserId: `l${at}`, platformHandle: "Madonna" });
    });
    await mergeUnattended();
    expect(people()).toHaveLength(2);
    expect(await groups([1])).toEqual([]);
  });

  it("is proof when it is a profile name, whatever the contacts are called", async () => {
    await sync({ id: "l1", localizedFirstName: "Ann", localizedLastName: "Lee", vanityName: "annlee" });
    await sync({ id: "l2", localizedFirstName: "Ann", localizedLastName: "Smith", vanityName: "AnnLee" });
    expect(await groups([1])).toEqual([[["Ann Lee", "Ann Smith"], 1, 1, "Shared platform handle on the same platform"]]);
    await mergeUnattended();
    expect(people()).toHaveLength(1);
  });

  it("is proof for a profile name from the file", async () => {
    file('"Ann","Lee","https://www.linkedin.com/in/ann-lee","","One","Dev","01 Dec 2026"');
    const other = createContact({ name: "Annie Lee" });
    createIdentity({ contactId: other.id, platform: "linkedin", platformUserId: "l1", platformHandle: "ann-lee" });
    expect(await groups([1])).toEqual([[["Ann Lee", "Annie Lee"], 1, 1, "Shared platform handle on the same platform"]]);
  });

  it("the file keeps two people of one name without a link", async () => {
    file('"Anh","Nguyễn","","a@one.example","One","Dev","01 Dec 2026"', '"Anh","Nguyễn","","b@two.example","Two","Dev","01 Dec 2026"');
    await mergeUnattended();
    expect(people()).toHaveLength(2);
  });
});

describe("handles of other platforms", () => {
  const two = (platform: "x" | "substack", handle: string, name = "Ann Lee") => {
    for (const id of ["1", "2"]) {
      createIdentity({ contactId: createContact({ name: `${name}${id === "1" ? "" : " Smith"}` }).id, platform, platformUserId: id, platformHandle: handle });
    }
  };

  it("a handle with a space is a name", async () => {
    two("substack", "Ann Lee");
    await mergeUnattended();
    expect(people()).toHaveLength(2);
  });

  it("an X handle is proof, also for somebody who is called like it", async () => {
    two("x", "@Madonna", "Madonna");
    await mergeUnattended();
    expect(people()).toHaveLength(1);
  });
});
