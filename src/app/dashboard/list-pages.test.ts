// @vitest-environment happy-dom

import * as navigation from "next/navigation";
import { act, createElement, startTransition, Suspense, use, useLayoutEffect, useState, type Context, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ContactListClient } from "@/app/dashboard/contacts/contact-list-client";
import { OrganizationListClient } from "@/app/dashboard/organizations/organization-list-client";
import { parseContactListFilterState } from "@/lib/contacts/list-filter-state";
import { ENRICHMENT_TIER_LABELS } from "@/lib/contacts/list-filters";
import type { ContactDTO } from "@/lib/db/queries/contact-dto";
import type { OrgListRow } from "@/lib/db/queries/orgs";
import { parseOrgListFilters } from "@/lib/orgs/org-list-filters";

const nav = vi.hoisted(() => ({ push: vi.fn((_address: string) => {}) }));
vi.mock("next/navigation", async () => {
  const { createContext, useContext } = await import("react");
  const Address = createContext(new URLSearchParams());
  return { Address, useRouter: () => ({ push: nav.push, refresh: vi.fn() }), useSearchParams: () => useContext(Address) };
});
const { Address } = navigation as unknown as { Address: Context<URLSearchParams> };
vi.mock("@/components/add-organization-dialog", () => ({ AddOrganizationDialog: () => null }));
vi.mock("@/components/add-contact-dialog", () => ({ AddContactDialog: () => null }));

const company = { id: "o1", name: "Acme", domain: null, contactCount: 0, linkedContactNames: [], updatedAt: 1_700_000_000 } as unknown as OrgListRow;
const contact = { id: "c1", name: "Ann Example", metadata: "{}", identities: [], funnelStage: "prospect" } as unknown as ContactDTO;
const nicheOptions = [{ id: "n1", name: "Tea fair" }];

type Page = { name: string; label: string; other: string; show: (params: URLSearchParams, isEmpty: boolean) => ReactElement };
const pages: Page[] = [
  {
    name: "Companies", label: "Search companies", other: "source=import",
    show: (params, isEmpty) => createElement(OrganizationListClient, {
      orgs: isEmpty ? [] : [company], total: isEmpty ? 0 : 1, page: 1, pageSize: 25, filters: parseOrgListFilters(Object.fromEntries([...new Set(params.keys())].map((key) => [key, params.getAll(key)]))),
      nicheName: params.get("niche") ? "Tea fair" : undefined, tagOptions: ["a", "b", "c"], nicheOptions,
    }),
  },
  {
    name: "Contacts", label: "Search contacts", other: "platform=x",
    // Of a filter that is there twice, the first one counts.
    show: (params, isEmpty) => createElement(ContactListClient, {
      contacts: isEmpty ? [] : [contact], total: isEmpty ? 0 : 1, page: 1, pageSize: 25, filters: parseContactListFilterState(Object.fromEntries([...params].reverse())),
      nicheName: params.get("niche") ? "Tea fair" : undefined, nicheOptions,
      provenanceTemplates: [{ id: "t1", name: "Find people", contactCount: 2 }] as never,
      provenanceWorkflowRuns: [{ id: "run-1", templateName: "Find people", contactCount: 2 }] as never,
    }),
  },
];

type Shown = { address: string; isEmpty: boolean };
const router: { goTo?: (next: Promise<Shown>) => void } = {};
/** As the router of Next does it: the page before stays until the answer is there, and a later address overtakes an earlier one. */
function Router({ show, first }: { show: Page["show"]; first: Promise<Shown> }) {
  const [next, setNext] = useState(first);
  useLayoutEffect(() => {
    router.goTo = setNext;
  }, []);
  const { address, isEmpty } = use(next);
  const params = new URLSearchParams(address);
  return createElement(Address.Provider, { value: params }, show(params, isEmpty));
}

describe.each(pages)("the filters of the $name page (#935)", ({ label, other, show }) => {
  let container: HTMLDivElement;
  let root: Root;
  let isOpen: boolean;
  let answerLast: () => void;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers();
    nav.push.mockReset();
    nav.push.mockImplementation((address) => {
      const { promise, resolve } = Promise.withResolvers<Shown>();
      answerLast = () => resolve({ address: address.split("?")[1]!, isEmpty: false });
      startTransition(() => router.goTo!(promise));
    });
    isOpen = false;
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** The page at this address, however somebody came there: Back, Forward, a link or by opening it. */
  const arrive = (address: string, isEmpty = false) => act(async () => {
    const next = Promise.resolve({ address, isEmpty });
    if (isOpen) startTransition(() => router.goTo!(next));
    else root.render(createElement(Suspense, null, createElement(Router, { show, first: next })));
    isOpen = true;
  });
  /** The page that was asked for last is there. */
  const answer = () => act(async () => answerLast());
  const box = () => container.querySelector<HTMLInputElement>("input")!;
  const type = (text: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box(), text);
    box().dispatchEvent(new Event("input", { bubbles: true }));
  });
  const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const buttons = (text: string) => [...container.querySelectorAll("button")].filter((one) => (one.getAttribute("aria-label") ?? one.textContent) === text);
  const click = (element: HTMLElement) => act(async () => element.click());
  /** The addresses that were asked for, without the path. */
  const asked = () => nav.push.mock.calls.map(([address]) => address.split("?")[1]);

  it("shows the search of the address, also after Back and Forward", async () => {
    await arrive("");
    expect(box().getAttribute("aria-label")).toBe(label);
    await arrive("search=tea");
    expect(box().value).toBe("tea");
    await arrive("");
    expect(box().value).toBe("");
    await arrive("search=tea&page=2");
    expect(box().value).toBe("tea");
    await wait(1000);
    expect(asked()).toEqual([]);
  });

  it("searches once somebody stops typing, from the first page and with the other filters", async () => {
    await arrive(`${other}&page=3`);
    await type("te");
    await wait(200);
    await type(" tea ");
    await wait(299);
    expect(asked()).toEqual([]);
    await wait(1);
    expect(asked()).toEqual([`${other}&search=tea`]);
    await answer();
    await type("  tea");
    await wait(1000);
    expect([box().value, asked().length]).toEqual(["  tea", 1]);
    await arrive(`${other}&page=3`);
    await type("  ");
    await wait(1000);
    expect([box().value, asked().length]).toEqual(["  ", 1]);
    await type("   ");
    await click(buttons("Show archived")[0]!);
    expect(asked().at(-1)).toBe(`${other}&archived=true`);
  });

  it("searches for a word that means any choice in another field", async () => {
    await arrive("search=al");
    await type("all");
    await wait(300);
    await answer();
    expect([box().value, asked()]).toEqual(["all", ["search=all"]]);
  });

  it("puts a search with spaces around it in order", async () => {
    await arrive("search=+tea");
    await wait(1000);
    expect(asked()).toEqual([]);
    await type("tea");
    await wait(300);
    expect(asked()).toEqual(["search=tea"]);
  });

  it("keeps what is typed while the page loads and when the answer to an earlier search arrives", async () => {
    await arrive("");
    await type("a");
    await wait(300);
    expect(box().value).toBe("a");
    await type("ab");
    await answer();
    expect(box().value).toBe("ab");
    await wait(300);
    await type("abc");
    await wait(300);
    expect(box().value).toBe("abc");
    await answer();
    expect([box().value, asked()]).toEqual(["abc", ["search=a", "search=ab", "search=abc"]]);
    await arrive("search=a");
    expect(box().value).toBe("a");
  });

  it("takes back a search that is on its way", async () => {
    await arrive("");
    await type("a");
    await wait(300);
    await type("");
    await wait(300);
    await answer();
    expect([box().value, asked()]).toEqual(["", ["search=a", ""]]);
  });

  it("keeps what is typed and not yet searched on Back, and searches for it there", async () => {
    await arrive("search=x");
    await type("xy");
    await arrive(other);
    expect(box().value).toBe("xy");
    await wait(300);
    expect(asked()).toEqual([`${other}&search=xy`]);
  });

  it("asks for a filter and a search together when one is on its way, whichever came first", async () => {
    await arrive("search=tea");
    await type("teas");
    await wait(300);
    await click(buttons("Show archived")[0]!);
    expect(box().value).toBe("teas");
    await answer();
    expect(box().value).toBe("teas");
    await click(buttons("Hide archived")[0]!);
    await type("milk");
    await wait(300);
    await answer();
    await type("milky");
    // At once, before the search for it.
    await click(buttons("Show archived")[0]!);
    await answer();
    await wait(1000);
    expect([box().value, asked()]).toEqual(["milky", ["search=teas", "search=teas&archived=true", "search=teas", "search=milk", expect.stringMatching(/^(search=milky&archived=true|archived=true&search=milky)$/)]]);
  });

  it("shows what the page shows when a link overtakes a search, also a link to the same address", async () => {
    for (const start of ["", "search=tea"]) {
      await arrive(start);
      await type("");
      await wait(300);
      await type("milk");
      await wait(300);
      expect(box().value).toBe("milk");
      await arrive("");
      await wait(1000);
      expect([box().value, asked().at(-1)], start).toEqual(["", "search=milk"]);
    }
  });

  it("asks for the search before the click on a link or a row does its work, not after it", async () => {
    await arrive("");
    const before: unknown[] = [];
    for (const [text, place] of [["milk", "tbody a"], ["tea", "tbody td"]]) {
      await type(text!);
      const target = container.querySelector<HTMLElement>(place!)!;
      target.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        before.push(asked().at(-1));
      }, { once: true });
      await click(target);
      await wait(1000);
    }
    expect([before, asked()]).toEqual([["search=milk", "search=tea"], ["search=milk", "search=tea"]]);
    // Any other click waits as usual, and a link without anything typed searches nothing.
    await type("cup");
    await click(container.querySelector("form")!);
    expect(asked()).toHaveLength(2);
    await wait(300);
    container.querySelector("tbody a")!.addEventListener("click", (event) => event.preventDefault(), { once: true });
    await click(container.querySelector("tbody a")!);
    expect(asked()).toHaveLength(3);
  });

  it("keeps what is typed when a link to the same list is clicked, and searches for it there", async () => {
    await arrive(other);
    window.history.replaceState(null, "", "/dashboard/list");
    const link = container.querySelector("tbody a")!.cloneNode() as HTMLAnchorElement;
    link.href = "/dashboard/list?page=2";
    link.addEventListener("click", (event) => event.preventDefault());
    container.querySelector("form")!.parentElement!.append(link);
    await type("milk");
    await click(link);
    expect(asked()).toEqual([]);
    await arrive("page=2");
    expect(box().value).toBe("milk");
    await wait(300);
    link.remove();
    expect(asked()).toEqual(["search=milk"]);
  });

  it("doesn't search when Back has already left the list for a page that isn't there yet", async () => {
    window.history.replaceState(null, "", "/dashboard/list");
    await arrive("");
    await type("milk");
    window.history.replaceState(null, "", "/dashboard/goals");
    await wait(1000);
    expect([box().value, asked()]).toEqual(["milk", []]);
  });

  it("leaves the page number alone when Enter or the clear button change nothing about the search", async () => {
    await arrive("search=tea&page=3");
    expect(container.querySelector("form")!.getAttribute("role")).toBe("search");
    await act(async () => container.querySelector("form")!.requestSubmit());
    await arrive("page=3");
    await type("n");
    await click(buttons("Clear search")[0]!);
    await wait(1000);
    expect([box().value, document.activeElement === box(), asked()]).toEqual(["", true, []]);
  });

  it("leaves the page number alone when only the spaces around the search go", async () => {
    await arrive("search=+tea&page=3");
    await act(async () => container.querySelector("form")!.requestSubmit());
    await arrive("search=+&page=3");
    await click(buttons("Clear search")[0]!);
    await wait(1000);
    const left = asked().map((address) => new URLSearchParams(address));
    expect(left.map((address) => [address.get("search"), address.get("page")])).toEqual([["tea", "3"], [null, "3"]]);
  });

  it("isn't confused by a search that is asked for twice", async () => {
    await arrive("");
    await type("tea");
    await wait(300);
    await act(async () => container.querySelector("form")!.requestSubmit());
    await answer();
    await type("teas");
    await wait(300);
    await arrive("search=tea&archived=true");
    expect(box().value).toBe("tea");
  });

  it("searches at once on Enter, and not a second time", async () => {
    await arrive("");
    await type("tea");
    const submit = new Event("submit", { bubbles: true, cancelable: true });
    await act(async () => container.querySelector("form")!.dispatchEvent(submit));
    expect([submit.defaultPrevented, asked()]).toEqual([true, ["search=tea"]]);
    await wait(1000);
    expect(asked()).toEqual(["search=tea"]);
  });

  it("has a button that clears the search, only with something in the box", async () => {
    await arrive(other);
    expect(buttons("Clear search")).toEqual([]);
    await arrive(`${other}&search=tea&page=2`);
    await click(buttons("Clear search")[0]!);
    expect([box().value, document.activeElement === box(), buttons("Clear search").length]).toEqual(["", true, 0]);
    await wait(1000);
    expect(asked()).toEqual([other]);
    await answer();
    await type("n");
    await click(buttons("Clear search")[0]!);
    await wait(1000);
    expect([box().value, asked()]).toEqual(["", [other]]);
  });

  it("forgets what is typed when all filters are cleared, also when the answer takes long", async () => {
    await arrive(`${other}&search=tea&archived=true`);
    await type("tea f");
    await click(buttons("Clear filters")[0]!);
    await click(buttons("Clear filters")[0]!);
    expect(box().value).toBe("");
    await wait(1000);
    await answer();
    expect([box().value, asked()]).toEqual(["", ["archived=true", "archived=true"]]);
    await arrive(`${other}&search=tea`);
    await click(buttons("Clear filters")[0]!);
    expect([box().value, asked().at(-1)]).toEqual(["", ""]);
  });

  it("takes off two chips one after the other, before the page has answered", async () => {
    await arrive("niche=n1&missing=" + (label.endsWith("companies") ? "domain" : "email") + "&search=tea");
    const chips = () => [...container.querySelectorAll<HTMLElement>('[aria-label^="Remove "]')].filter((one) => !one.getAttribute("aria-label")!.includes("Search"));
    expect(chips()).toHaveLength(2);
    await click(chips()[0]!);
    await click(chips()[1]!);
    expect(asked().at(-1)).toBe("search=tea");
  });

  it.runIf(label === "Search contacts")("empties the box when the chip of the search is taken off, also when the answer takes long", async () => {
    await arrive("platform=x&platform=y&search=tea");
    await click(container.querySelector<HTMLElement>('[aria-label="Remove Search: tea"]')!);
    await wait(1000);
    expect([box().value, asked()]).toEqual(["", ["platform=x"]]);
  });

  it.runIf(label === "Search contacts")("drops the range of a tier's points with another tier, and sorts with a direction", async () => {
    await arrive("minEnrichmentScore=1&maxEnrichmentScore=9&page=2");
    const choose = async (field: string, option: string) => {
      const trigger = container.querySelector<HTMLElement>(`[role="combobox"][aria-label="${field}"]`) ?? [...container.querySelectorAll<HTMLElement>('[role="combobox"]')].find((one) => one.textContent === field)!;
      await act(async () => { trigger.focus(); trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
      await act(async () => { const one = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find(({ textContent }) => textContent === option)!; one.focus(); one.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    };
    await choose(container.querySelector('[aria-label="Enrichment"]') ? "Enrichment" : "All enrichment", ENRICHMENT_TIER_LABELS.rich);
    expect(asked()).toEqual(["enrichmentTier=rich"]);
    await choose(container.querySelector('[aria-label="Sort by"]') ? "Sort by" : "Recently added", "Enrichment (low first)");
    expect(asked()[1]).toBe("enrichmentTier=rich&sort=enrichmentScore&order=asc");
  });

  describe.runIf(label === "Search companies").each([["tags", "Tags", "Tag"], ["excludeTags", "Without tags", "Without tag"]])("the menu for %s", (key, name, chip) => {
    const query = (...tags: string[]) => tags.map((tag) => `${key}=${tag}`).join("&");
    const takeOff = (tag: string) => click(container.querySelector<HTMLElement>(`[aria-label="Remove ${chip}: ${tag}"]`)!);
    const open = async () => {
      const trigger = [...container.querySelectorAll("button")].find((one) => one.textContent.replace(/ \(\d+\)$/, "") === name)!;
      await act(async () => void trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" })));
      await click(trigger);
    };
    const tick = (tag: string) => click([...document.body.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"], [role="checkbox"]')].find((one) => (one.closest("label") ?? one).textContent === tag)!);
    const close = () => act(async () => void document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    const choose = async (tag: string) => { await open(); await tick(tag); await close(); };

    it("takes off two tags one after the other, before the page has answered", async () => {
      await arrive(query("a", "b", "c"));
      await takeOff("a");
      await takeOff("c");
      expect(asked()).toEqual([query("b", "c"), query("b")]);
    });

    it("keeps a tag that is on its way when another one is chosen, and one that was taken off away", async () => {
      await arrive("");
      await choose("a");
      await choose("b");
      // The menu shows it ticked by now, so this takes it off again.
      await choose("b");
      expect(asked()).toEqual([query("a"), query("a", "b"), query("a")]);
      await arrive(query("a", "b"));
      await takeOff("a");
      await choose("c");
      expect(asked().slice(3)).toEqual([query("b"), query("b", "c")]);
    });

    it("shows what was asked for last, so that Clear takes off a tag that the page doesn't show yet", async () => {
      await arrive(query("a"));
      await choose("b");
      expect(container.textContent).toContain(`${name} (2)`);
      await open();
      await click([...document.body.querySelectorAll<HTMLElement>('[role="dialog"] button')].find((one) => one.textContent === "Clear")!);
      await close();
      expect(asked()).toEqual([query("a", "b"), ""]);
    });

    /** What the open menu says and shows as ticked. */
    const menu = () => {
      const dialog = document.body.querySelector('[role="dialog"]')!;
      return [
        [...dialog.querySelectorAll('[role="status"] > p')].map((one) => one.textContent),
        [...dialog.querySelectorAll('[role="checkbox"][aria-checked="true"]')].map((one) => one.closest("label")!.textContent),
        [...dialog.querySelectorAll("button")].some((one) => one.textContent === "Clear"),
      ];
    };

    it("follows Back while the menu is open, and keeps what was ticked and taken off", async () => {
      await arrive(query("a", "b"));
      await open();
      expect(menu()).toEqual([["2 chosen"], ["a", "b"], true]);
      await arrive("");
      expect(menu()).toEqual([["None chosen"], [], false]);
      await tick("c");
      expect(menu()).toEqual([["1 chosen"], ["c"], true]);
      await arrive(query("b"));
      expect(menu()).toEqual([["2 chosen"], ["b", "c"], true]);
      await tick("b");
      await arrive(query("a", "b"));
      expect(menu()).toEqual([["2 chosen"], ["a", "c"], true]);
      expect(asked()).toEqual([]);
      await close();
      expect(asked()).toEqual([query("a", "c")]);
    });

    it("counts a tag once that is ticked and also comes with Back, and it can be taken off", async () => {
      await arrive("");
      await open();
      await tick("a");
      await arrive(query("a"));
      expect(menu()).toEqual([["1 chosen"], ["a"], true]);
      await close();
      expect(asked()).toEqual([]);
      await arrive("");
      await open();
      await tick("a");
      await arrive(query("a"));
      await tick("a");
      expect(menu()).toEqual([["None chosen"], [], false]);
      await close();
      expect(asked()).toEqual([""]);
    });

    it("doesn't lose a tag of the address that was taken off and ticked again, when Back brings 20", async () => {
      const twenty = [...Array.from({ length: 19 }, (_, index) => `s${index}`), "a"];
      await arrive(query("a"));
      await open();
      await tick("a");
      await tick("c");
      await tick("a");
      await arrive(query(...twenty));
      expect(menu()[1]).toEqual(twenty);
      await close();
      expect(asked()).toEqual([]);
    });

    it("says in the empty card what holds for the page that is shown, not for the last choice", async () => {
      await arrive(`${key === "tags" ? "excludeTags" : "tags"}=a`, true);
      await choose("a");
      expect(container.textContent).toContain("No companies match your filters.");
      expect(container.textContent).not.toContain("is in both");
    });

    it("takes nobody back when it closes after Back to another page, before that page is there", async () => {
      window.history.replaceState(null, "", "/dashboard/list");
      await arrive("");
      await open();
      await tick("a");
      window.history.replaceState(null, "", "/dashboard/goals");
      await close();
      expect([asked(), document.body.querySelector('[role="dialog"]')]).toEqual([[], null]);
    });

    it("remembers with Clear, too, what was ticked and taken off, when Back brings it", async () => {
      await arrive(query("b"));
      await open();
      await tick("a");
      await tick("b");
      await arrive("");
      await click([...document.body.querySelectorAll<HTMLElement>('[role="dialog"] button')].find((one) => one.textContent === "Clear")!);
      await arrive(query("a", "b", "c"));
      expect(menu()[1]).toEqual(["c"]);
      await close();
      expect(asked()).toEqual([query("c")]);
    });

    it("compares with what was chosen last in the other menu, not with the page", async () => {
      const other = key === "tags" ? "excludeTags" : "tags";
      await arrive(`${other}=a`);
      await click(container.querySelector<HTMLElement>(`[aria-label="Remove ${chip === "Tag" ? "Without tag" : "Tag"}: a"]`)!);
      await open();
      await tick("a");
      expect(menu()[0]).toEqual(["1 chosen"]);
    });

    it("keeps the keys working when Back brings 20 tags and the one with the focus has no room", async () => {
      await arrive("");
      await open();
      await tick("c");
      const last = [...document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] [role="checkbox"]')].find((one) => one.closest("label")!.textContent === "c")!;
      last.focus();
      await arrive(query(...Array.from({ length: 20 }, (_, index) => `s${index}`)));
      expect([last.disabled, document.activeElement?.getAttribute("role")]).toEqual([true, "dialog"]);
    });

    it("counts several tags that have no room", async () => {
      await arrive("");
      await open();
      await tick("a");
      await tick("c");
      await arrive(query(...Array.from({ length: 20 }, (_, index) => `s${index}`)));
      expect(menu()[0]).toEqual(["20 tags are the most. Take one off to choose another.", "No room for 2 tags: a, c"]);
    });

    it("has at most 20 tags after Back, and names the one that has no room", async () => {
      const nineteen = Array.from({ length: 19 }, (_, index) => `s${index}`);
      await arrive("");
      await open();
      await tick("c");
      await tick("a");
      await arrive(query(...nineteen));
      const most = "20 tags are the most. Take one off to choose another.";
      expect(menu()).toEqual([[most, "No room for a"], [...nineteen, "c"], true]);
      await tick("s0");
      expect(menu()).toEqual([["19 chosen"], [...nineteen.slice(1), "c"], true]);
      await tick("s0");
      await close();
      expect(asked()).toEqual([query(...nineteen, "c")]);
    });

    it("keeps a tag that arrives while the menu is open, with and without another choice", async () => {
      await arrive("");
      await choose("a");
      await open();
      await answer();
      await close();
      expect(asked()).toEqual([query("a")]);
      await choose("b");
      await open();
      await answer();
      await tick("c");
      await close();
      expect(asked()).toEqual([query("a"), query("a", "b"), query("a", "b", "c")]);
    });
  });

  it("offers to clear the filters where nothing matches, and only then", async () => {
    await arrive(other);
    expect(buttons("Clear filters")).toHaveLength(1);
    await arrive("archived=true", true);
    expect(buttons("Clear filters")).toEqual([]);
    await arrive(other, true);
    const [, inCard] = buttons("Clear filters");
    expect(inCard!.closest('[data-slot="card"]')!.textContent).toMatch(/^No (companies|contacts) match your filters\./);
    await click(inCard!);
    expect(asked()).toEqual([""]);
  });

  it("names every field, and each still says what is chosen", async () => {
    await arrive("niche=n1");
    const names = [...container.querySelectorAll('[role="combobox"], input')].map((one) => one.getAttribute("aria-label"));
    expect(names.length).toBeGreaterThan(5);
    expect(names).not.toContain(null);
    expect(new Set(names).size).toBe(names.length);
    const niche = container.querySelector('[role="combobox"][aria-label="Niche"]')!;
    expect(niche.textContent).toBe("Tea fair");
  });
});

it("names the fields of each page after what they choose (#935)", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const said: Record<string, (string | null)[][]> = {};
  for (const [page, address] of [
    [pages[0]!, "people=multiple&source=agent&niche=n1&link=member&missing=domain&sort=name"],
    [pages[1]!, "funnelStage=engaged&platform=x&relationshipGoalStatus=paused&hasRelationshipGoal=true&niche=n1&missing=email&fitTier=A&sort=enrichmentScore&order=asc&createdSource=agent&createdTemplateId=t1&createdWorkflowRunId=run-1"],
  ] as const) {
    const params = new URLSearchParams(address);
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    await act(async () => root.render(createElement(Address.Provider, { value: params }, page.show(params, false))));
    said[page.name] = [...container.querySelectorAll('[role="combobox"]')].map((one) => [one.getAttribute("aria-label"), one.textContent]);
    if (page.name === "Contacts") {
      const more = [...container.querySelectorAll("button")].find((one) => one.textContent!.startsWith("Advanced filters"))!;
      expect(more.getAttribute("aria-expanded")).toBe("true");
      await act(async () => more.click());
      expect(more.getAttribute("aria-expanded")).toBe("false");
    }
    act(() => root.unmount());
    container.remove();
  }
  vi.unstubAllGlobals();
  expect(said).toEqual({
    Companies: [
      ["People", "2+ people"], ["Source", "Agent-created"], ["Niche", "Tea fair"], ["Link to the niche", "Only members"],
      ["Domain", "Missing: Domain"], ["Sort by", "Name (A–Z)"],
    ],
    Contacts: [
      ["Saved view", expect.any(String)], ["Funnel stage", "Engaged"], ["Platform", "X / Twitter"], ["Relationship goal", "All goals"], ["Goal status", "Paused"],
      ["Goal assigned", "Has goal assigned"], ["Enrichment", "All enrichment"], ["Niche", "Tea fair"], ["What is missing", "Missing: Email address"],
      ["Fit tier", "Fit: A"], ["Sort by", "Enrichment (low first)"], ["Created via", "Agent / workflow"], ["Source detail", "All provenance tags"],
      ["Workflow template", "Find people (2)"], ["Workflow run", "Find people · run-1 (2)"],
    ],
  });
});
