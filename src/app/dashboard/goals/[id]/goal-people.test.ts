import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { addGoalContacts, removeGoalContacts } from "@/lib/db/queries/goals";
import { resetCoreTables } from "@/test/db";
import { linkMember, makePrivate, org, person, tender } from "@/test/goal-members";
import { GoalPeople } from "./goal-people";
import GoalDetailPage from "./page";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }), notFound: vi.fn() }));

let goalId: string;
beforeEach(() => {
  resetCoreTables();
  goalId = tender();
});

const markup = () => renderToStaticMarkup(createElement(GoalPeople, { goalId }));
/** The text of the page, with a bar between two pieces. */
const text = (html = markup()) => html.replaceAll("<!-- -->", "").replace(/<[^>]+>/g, "|").replace(/\|+/g, "|");

describe("the companies and people on a goal's page (#628)", () => {
  it("stand on the page of the goal", async () => {
    linkMember(goalId, org("Alder"));
    const page = await GoalDetailPage({ params: Promise.resolve({ id: goalId }) });
    expect(text(renderToStaticMarkup(page))).toContain("|Members (1)|Companies |(1)|Alder|");
  });

  it("shows each member with a link, its role and its status, and counts them", () => {
    const [alder, birch, ada] = [org("Alder"), org("Birch"), person("Ada")];
    linkMember(goalId, alder, { role: "lead partner", status: "confirmed" });
    linkMember(goalId, birch, { proposedRole: "subcontractor" });
    linkMember(goalId, ada, { status: "confirmed" });
    const page = markup();
    expect(page).toContain(`href="/dashboard/organizations/${alder.id}"`);
    expect(page).toContain(`href="/dashboard/contacts/${ada.id}"`);
    const shown = text();
    for (const part of [
      "|Members (3)|", "|By status|confirmed: 2|Not set: 1|", "|By role|lead partner: 1|subcontractor: 1|Not set: 1|",
      "Companies |(2)|Alder|lead partner|confirmed|Birch|subcontractor|", "People |(1)|Ada|confirmed|",
    ]) expect(shown).toContain(part);
    expect(shown).not.toContain("Private");
    expect(shown).not.toContain("this goal is about");
  });

  it("shows private links and companies to the person at the screen, and marks them", () => {
    const [alder, birch] = [org("Alder"), org("Birch")];
    linkMember(goalId, alder, {}, { scope: "local_only" });
    linkMember(goalId, birch);
    makePrivate(birch);
    expect(text()).toContain("|Alder|Private|Birch|Private|");
  });

  it("leaves out the counts that would only say Not set", () => {
    linkMember(goalId, org("Alder"));
    expect(text()).not.toMatch(/By status|By role|Not set/);
  });

  it("lists the people the goal is about apart, and doesn't count them", () => {
    const [zoe, ada] = [person("Zoe"), person("Ada")];
    addGoalContacts(goalId, [ada.id]);
    linkMember(goalId, zoe, {}, { edgeType: "targets", scope: "local_only" });
    expect(text()).toContain("|Members (0)|No members yet. Ask your agent");
    expect(text()).toContain("|People this goal is about (2)|Ada|Zoe|Private|");
    for (const { id } of [ada, zoe]) expect(markup()).toContain(`href="/dashboard/contacts/${id}"`);
    removeGoalContacts(goalId, [ada.id, zoe.id]);
    expect(text()).not.toContain("this goal is about");
  });

  it("shows the first 100 of a long list and says so", () => {
    for (let index = 0; index < 101; index += 1) {
      const name = String(index).padStart(3, "0");
      linkMember(goalId, org(`Firm ${name}`));
      linkMember(goalId, person(`Person ${name}`), {}, { edgeType: "targets" });
    }
    const shown = text();
    expect(shown).toContain("|Companies |(101)|");
    expect(shown).toContain("|People this goal is about (101)|");
    for (const kind of ["Firm", "Person"]) {
      expect(shown).toContain(`|${kind} 099|Showing the first 100 of 101. Ask your agent for the rest.|`);
      expect(shown).not.toContain(`${kind} 100|`);
    }
  });

  it("shows the ten most frequent counts and how many more there are", () => {
    for (let index = 0; index < 12; index += 1) linkMember(goalId, org(`Firm ${index}`), { status: `step ${String(index).padStart(2, "0")}` });
    linkMember(goalId, org("Last"), { status: "step 11" });
    const shown = text();
    expect(shown).toContain("|By status|step 11: 2|step 00: 1|");
    expect(shown).toContain("|step 08: 1|and 2 more|");
    expect(shown).not.toContain("step 09: 1");
  });
});
