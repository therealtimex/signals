// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { NextRequest } from "next/server";
import { POST as merge } from "@/app/api/contacts/dedupe/merge/route";
import { POST as scan } from "@/app/api/contacts/dedupe/scan/route";
import { mergeContacts } from "@/lib/contacts/dedupe/merge";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { createContactEmployment } from "@/lib/db/queries/contact-employments";
import { createOrg } from "@/lib/db/queries/orgs";
import { archiveContact, createContact, getContactById, updateContact } from "@/lib/db/queries/contacts";
import { resetCoreTables } from "@/test/db";
import { DedupeReviewDialog } from "./dedupe-review-dialog";

const add = (name: string, email?: string) => createContact({ name, email }).id;
const mergedInto = (id: string) => JSON.parse(getContactById(id)!.metadata ?? "{}").mergedIntoContactId ?? null;

const buttons = (label: RegExp) => [...document.querySelectorAll("button")].filter((button) => label.test(button.textContent!.trim()));
const scanButton = () => buttons(/^Scan for duplicates$/)[0]!;
const cards = (name: string) => [...document.querySelectorAll("div.rounded-md.border")].filter((card) => card.textContent!.includes(name));
const mergeButton = (card: Element | undefined) => card!.querySelector("button")!;

/** Clicks, and waits until the dialog takes the next click. */
async function press(button: HTMLButtonElement | undefined) {
  expect(button).toBeDefined();
  await act(async () => button!.click());
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(scanButton().disabled).toBe(false);
  }, 5_000);
}

/** The dialog with the real routes, when a contact changes somewhere else between the scan and the merge. */
describe("DedupeReviewDialog", () => {
  let root: Root;
  let container: HTMLDivElement;
  let merges: { groups: unknown[] }[];

  beforeEach(async () => {
    resetCoreTables();
    merges = [];
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("fetch", async (url: string, { body }: { body: string }) => {
      const request = { json: async () => JSON.parse(body) } as NextRequest;
      if (url.endsWith("/scan")) return scan(request);
      merges.push(JSON.parse(body));
      return merge(request);
    });
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    await act(async () => root.render(createElement(DedupeReviewDialog, { open: true, onClose: () => {}, templateId: "none", templateName: "Deduplicate" })));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("keeps a refused group off until the next scan, also for Merge all", async () => {
    const [alices, brunos, carlas] = ["Alice Hill", "Bruno Berg", "Carla Novak"].map((name) => [1, 2].map(() => add(name, `${name[0]}@example.com`))) as [string[], string[], string[]];
    await press(scanButton());
    expect(buttons(/^Merge all 3$/)).toHaveLength(1);

    mergeContacts({ primaryContactId: add("Zed Moe"), secondaryContactIds: [alices[0]!] });
    await press(mergeButton(cards("Alice Hill")[0]));
    expect(mergedInto(alices[1]!)).toBeNull();
    expect(cards("Alice Hill")[0]!.textContent).toContain("Scan again to decide.");
    expect(mergeButton(cards("Alice Hill")[0]).disabled).toBe(true);

    archiveContact(brunos[1]!, "test");
    await press(buttons(/^Merge all 2$/)[0]);
    expect(merges.map(({ groups }) => groups.length)).toEqual([1, 2]);
    expect(brunos.map(mergedInto)).toEqual([null, null]);
    expect(mergeButton(cards("Bruno Berg")[0]).disabled).toBe(true);
    expect(carlas.filter(mergedInto)).toHaveLength(1);
    expect(buttons(/^Merge all/)).toHaveLength(0);

    await press(scanButton());
    expect(cards("Bruno Berg")).toHaveLength(0);
    // The other Alice has the address of Zed now, who took over the first one.
    expect(cards("Alice Hill").map((card) => [card.textContent!.includes("Zed Moe"), mergeButton(card).disabled])).toEqual([[true, false]]);
  });

  it.each(["one card", "Merge all"])("%s merges nobody who was named or got another person since the scan", async (from) => {
    const [alices, claras] = ["Alice Hill", "Clara Moss"].map((name) => [name, "Unknown"].map((who) => add(who, `${name[0]}@example.com`))) as [string[], string[]];
    await press(scanButton());
    updateContact(alices[1]!, { name: "Bob Hill", firstName: "Bob", lastName: "Hill" });
    mergeContacts({ primaryContactId: claras[1]!, secondaryContactIds: [add("Dora Lang")] });
    if (from === "Merge all") await press(buttons(/^Merge all 2$/)[0]);
    else for (const name of ["Alice Hill", "Clara Moss"]) await press(mergeButton(cards(name)[0]));
    expect([...alices, ...claras].map(mergedInto)).toEqual([null, null, null, null]);
    for (const name of ["Alice Hill", "Clara Moss"]) {
      expect(cards(name)[0]!.textContent).toContain("Scan again to decide.");
      expect(mergeButton(cards(name)[0]).disabled).toBe(true);
    }
  });

  it.each(["one card", "Merge all"])("%s merges nobody when somebody else came to the address since the scan", async (from) => {
    const [alices, claras] = ["Alice Hill", "Clara Moss"].map((name) => [name, "Unknown"].map((who) => add(who, `${name[0]}@example.com`))) as [string[], string[]];
    await press(scanButton());
    add("Bob Hill", "A@example.com");
    add("Dora Lang", "C@example.com");
    if (from === "Merge all") await press(buttons(/^Merge all 2$/)[0]);
    else for (const name of ["Alice Hill", "Clara Moss"]) await press(mergeButton(cards(name)[0]));
    expect([...alices, ...claras].map(mergedInto)).toEqual([null, null, null, null]);
    expect(["Alice Hill", "Clara Moss"].map((name) => mergeButton(cards(name)[0]).disabled)).toEqual([true, true]);
  });

  it("merges nobody who got another name since somebody was asked to decide about them", async () => {
    const ids = ["Alice Hill", "Bob Hill"].map((name) => add(name, "home@example.com"));
    await press(scanButton());
    updateContact(ids[1]!, { name: "Carl Hill", firstName: "Carl", lastName: "Hill" });
    await press(mergeButton(cards("Bob Hill")[0]));
    expect(ids.map(mergedInto)).toEqual([null, null]);
    expect(cards("Bob Hill")[0]!.textContent).toContain("Scan again to decide.");
  });

  /** Two of one name and address. The company is rejected for the first; the second has the jobs. */
  async function addRejected(name: string, jobs: object[], more = {}) {
    const [first, second] = [1, 2].map(() => add(name, `${name[0]}@example.com`)) as [string, string];
    const orgId = createOrg({ name: `${name[0]} Works` }).id;
    await invokeAgentTool("unlink_contact_from_org", { contactId: first, orgId, reason: "Another person", ...more });
    for (const job of jobs) createContactEmployment({ contactId: second, orgId, title: "CEO", startedAt: 1_583_020_800, source: "agent", ...job });
    return [first, second];
  }
  const LEFT = "Not kept, because the company was rejected for this person:";
  const result = (card: Element | undefined) => card!.querySelector<HTMLElement>('[id^="dedupe-result-"]:not([id$="-left-out"])');

  it("names the job that a merge left out, and links to the contact", async () => {
    const ids = await addRejected("Alice Hill", [{}, { title: null, startedAt: null, isCurrent: false }]);
    await press(scanButton());
    await press(mergeButton(cards("Alice Hill")[0]));
    const card = cards("Alice Hill")[0]!;
    expect(card.textContent).toContain(LEFT);
    expect([...card.querySelectorAll("li")].map((line) => line.textContent)).toEqual([
      "CEO at A Works · Mar 2020 – Present. Reason: Another person", "A Works · Dates not recorded. Reason: Another person",
    ]);
    const kept = ids.find((id) => !mergedInto(id));
    expect(card.querySelector("a")!.getAttribute("href")).toBe(`/dashboard/contacts/${kept}`);
    expect(result(card)!.getAttribute("aria-describedby")).toBe(card.querySelector("li")!.closest("div")!.id);
    expect(card.querySelector(".opacity-60")!.textContent).not.toContain(LEFT);
  });

  it("names those of each group after Merge all, with the reason, without what is only shown with includeLocalOnly", async () => {
    await addRejected("Alice Hill", [{}]);
    await addRejected("Bruno Berg", [{ title: "Cook" }], { scope: "local_only" });
    await addRejected("Carla Novak", [{ title: "Hidden", scope: "local_only" }]);
    for (let i = 0; i < 2; i++) add("Dora Lang", "D@example.com");
    await press(scanButton());
    await press(buttons(/^Merge all 4$/)[0]);
    const lines = (name: string) => [...cards(name)[0]!.querySelectorAll("li")].map((line) => line.textContent);
    expect(lines("Alice Hill")).toEqual(["CEO at A Works · Mar 2020 – Present. Reason: Another person"]);
    expect(lines("Bruno Berg")).toEqual(["Cook at B Works · Mar 2020 – Present. The reason is private."]);
    for (const name of ["Carla Novak", "Dora Lang"]) {
      expect(cards(name)[0]!.textContent).toContain("merged");
      expect(cards(name)[0]!.textContent).not.toContain(LEFT);
    }
    expect([...document.querySelectorAll("li")].filter((line) => line.textContent!.includes("Hidden"))).toEqual([]);
  });

  it("moves the focus from the pressed button to its result, and to nothing else", async () => {
    const [alices] = ["Alice Hill", "Bruno Berg", "Carla Novak"].map((name) => [1, 2].map(() => add(name, `${name[0]}@example.com`))) as [string[]];
    await press(scanButton());
    mergeButton(cards("Bruno Berg")[0]).focus();
    await press(mergeButton(cards("Bruno Berg")[0]));
    expect(document.activeElement).toBe(result(cards("Bruno Berg")[0]));
    expect(result(cards("Bruno Berg")[0])!.textContent).toContain("merged");

    archiveContact(alices[1]!, "test");
    mergeButton(cards("Alice Hill")[0]).focus();
    await press(mergeButton(cards("Alice Hill")[0]));
    expect(document.activeElement).toBe(result(cards("Alice Hill")[0]));
    expect(document.activeElement!.textContent).toContain("Scan again to decide.");

    let goOn = () => {};
    const real = fetch;
    vi.stubGlobal("fetch", async (...sent: Parameters<typeof fetch>) => { await new Promise<void>((resolve) => { goOn = resolve; }); return real(...sent); });
    const close = buttons(/^Close$/)[0]!;
    await act(async () => mergeButton(cards("Carla Novak")[0]).click());
    close.focus();
    await act(async () => goOn());
    await vi.waitFor(async () => { await act(async () => {}); expect(result(cards("Carla Novak")[0])).not.toBeNull(); });
    expect(document.activeElement).toBe(close);
  });

  it("moves the focus to the message when the merge fails", async () => {
    for (let i = 0; i < 2; i++) add("Alice Hill", "A@example.com");
    await press(scanButton());
    vi.stubGlobal("fetch", async () => Response.json({ error: "Merge is down" }, { status: 500 }));
    mergeButton(cards("Alice Hill")[0]).focus();
    await press(mergeButton(cards("Alice Hill")[0]));
    expect(document.activeElement!.textContent).toBe("Merge is down");
    expect(document.activeElement!.getAttribute("role")).toBe("alert");
  });

  it("turns the other groups with one of its contacts off too", async () => {
    add("Alice Hill", "home@example.com");
    const nameless = add("Unknown", "home@example.com");
    add("Bob Hill", "home@example.com");
    for (let i = 0; i < 2; i++) add("Dora Lang", "dora@example.com");
    await press(scanButton());
    expect(cards("Unknown").length).toBeGreaterThan(1);

    archiveContact(nameless, "test");
    await press(mergeButton(cards("Unknown")[0]));
    expect(cards("Unknown").filter((card) => !mergeButton(card).disabled)).toEqual([]);
    expect(mergeButton(cards("Dora Lang")[0]).disabled).toBe(false);
  });
});
