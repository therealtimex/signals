import { beforeEach, describe, expect, it } from "vitest";
import { createContact, getContactById } from "@/lib/db/queries/contacts";
import { CONNECTION_NOTE_MAX, generateGoalTactic, type ContactGoalContext } from "@/lib/personas/goal-tactics";
import { RELATIONSHIP_GOAL_LABELS, type RelationshipGoal } from "@/lib/relationship-goals";
import { resetCoreTables } from "@/test/db";

const persona = { interests: ["Developer tools"], conversionTriggers: ["Early access"], confidence: 0.9 };
const goals = Object.keys(RELATIONSHIP_GOAL_LABELS) as RelationshipGoal[];

const tacticFor = (contact: Partial<ContactGoalContext>, goal: RelationshipGoal = "warm_conversation") =>
  generateGoalTactic({ id: "c1", name: "", platform: "linkedin", ...contact }, persona, goal)!;

/** Who a suggested message greets. */
const greeted = (contact: Partial<ContactGoalContext>) =>
  /^Hey (.*), I’d like to compare notes on Developer tools\./.exec(tacticFor(contact).suggestedDraft)?.[1];

describe("the name in suggested messages (#846)", () => {
  beforeEach(() => resetCoreTables());

  it.each([
    ["typed as one name", { name: "Nguyễn Văn Đức" }, "Nguyễn Văn Đức"],
    ["entered separately", { name: "Văn Đức Nguyễn", firstName: "Văn Đức", lastName: "Nguyễn" }, "Văn Đức"],
    ["with the given name first", { name: "John Smith" }, "John"],
    ["with one name only", { name: "Nguyễn" }, "Nguyễn"],
  ])("greets a stored contact %s", (_case, stored, expected) => {
    const { id } = createContact(stored);
    const contact = getContactById(id)!;
    expect(greeted(contact)).toBe(expected);
    expect(getContactById(id)).toEqual(contact);
  });

  it.each<[string, Partial<ContactGoalContext>, string]>([
    ["a family name without accents, in capitals", { name: "NGUYEN Van Duc", firstName: "NGUYEN", lastName: "Van Duc" }, "NGUYEN Van Duc"],
    ["a family name with a middle name", { name: "Nguyễn Văn Đức", firstName: "Nguyễn Văn", lastName: "Đức" }, "Nguyễn Văn Đức"],
    ["a first name that is a family name too", { name: "Kim Hill", firstName: "Kim", lastName: "Hill" }, "Kim Hill"],
    ["a family name before a comma", { name: "Hill, Bob", firstName: "Hill,", lastName: "Bob" }, "Hill, Bob"],
    ["a Korean name with a space", { name: "김 민준", firstName: "김", lastName: "민준" }, "김 민준"],
    ["a Japanese name with a space", { name: "田中 太郎", firstName: "田中", lastName: "太郎" }, "田中 太郎"],
    ["a Korean first name behind the family name", { name: "김민준", firstName: "민준", lastName: "김" }, "민준"],
    ["a shown name that is only the family name", { name: "Nguyễn", firstName: "Nguyễn", lastName: "Văn Đức" }, "Nguyễn Văn Đức"],
    ["a shown name that says more than the parts", { name: "Nguyễn Văn Đức", firstName: "Nguyễn", lastName: "Đức" }, "Nguyễn Văn Đức"],
    ["an address in place of the shown name", { name: "duc@example.com", firstName: "Nguyễn", lastName: "Văn Đức" }, "Nguyễn Văn Đức"],
    ["a first name with a family name inside", { name: "Anh Kim Hill", firstName: "Anh Kim", lastName: "Hill" }, "Anh Kim"],
    ["a name with credentials", { name: "Kim Hill, MBA, PMP", firstName: "Kim", lastName: "Hill, MBA, PMP" }, "Kim Hill"],
    ["a family name of two words before a comma", { name: "La Torre, Ana", firstName: "La", lastName: "Torre, Ana" }, "La Torre, Ana"],
    ["a name with a comma and credentials", { name: "Hill, Bob, MBA", firstName: "Hill,", lastName: "Bob, MBA" }, "Hill, Bob"],
    ["a Korean name with credentials", { name: "김 민준, PhD", firstName: "김", lastName: "민준, PhD" }, "김 민준"],
    ["a Chinese name without a space and with credentials", { name: "王伟, MBA", firstName: "王伟,", lastName: "MBA" }, "王伟"],
    ["a name with another text behind the comma", { name: "Kim Hill, Realtor", firstName: "Kim", lastName: "Hill, Realtor" }, "Kim Hill, Realtor"],
    ["a name with another text behind a line", { name: "Lee Harper | Growth", firstName: "Lee", lastName: "Harper | Growth" }, "Lee Harper | Growth"],
    ["a first name with credentials in place of the shown name", { name: ", MBA", firstName: "Kim" }, "Kim"],
    ["only credentials", { name: ", MBA", firstName: ",", lastName: "MBA" }, "this contact"],
    ["no first name", { name: "Nguyễn Văn Đức", firstName: null }, "Nguyễn Văn Đức"],
    ["no name", { name: "", firstName: "" }, "this contact"],
  ])("greets %s", (_case, contact, expected) => {
    expect(greeted(contact)).toBe(expected);
  });

  it.each(goals)("never has the family name alone in the tactic for %s", (goal) => {
    const name = "Nguyễn Văn Đức";
    const text = JSON.stringify(tacticFor({ name, firstName: "Nguyễn", lastName: "Văn Đức" }, goal));
    expect(text).toContain(name);
    expect(text.replaceAll(name, "")).not.toContain("Nguyễn");
  });

  it("keeps the note of a connection request within its limit", () => {
    const noteFor = (name: string) => tacticFor({ name, firstName: "Nguyễn", lastName: name.slice(7) }, "connect").suggestedDraft;
    expect(noteFor("Nguyễn Văn Đức")).toBe("Hi Nguyễn Văn Đức, I'd like to connect about Developer tools.");

    const long = noteFor(`Nguyễn${" Văn".repeat(30)}`);
    expect(long).toBe(`Hi Nguyễn${" Văn".repeat(30)}, I'd like to connect about Developer tools.`);
    expect(long.length).toBeLessThanOrEqual(CONNECTION_NOTE_MAX);
    // No room for the name: the note leaves it out.
    expect(noteFor(`Nguyễn${" Văn".repeat(60)}`)).toBe("Hi, I'd like to connect about Developer tools.");
  });
});
