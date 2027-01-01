// @vitest-environment happy-dom

import { act, createElement, Fragment, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OrganizationListClient } from "@/app/dashboard/organizations/organization-list-client";
import type { OrgListRow } from "@/lib/db/queries/orgs";
import { parseOrgListFilters, type OrgListParams } from "@/lib/orgs/org-list-filters";

const nav = vi.hoisted(() => ({ push: vi.fn(), address: "" }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: nav.push, refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(nav.address),
}));
// The Radix select can't be driven in happy-dom. In this native one, the placeholder is the entry without a value.
vi.mock("@/components/ui/select", () => {
  const Children = ({ children }: { children?: ReactNode }) => createElement(Fragment, null, children);
  return {
    Select: ({ value, onValueChange, children }: { value: string; onValueChange: (value: string) => void; children: ReactNode }) =>
      createElement("select", { value, onChange: (event: { target: { value: string } }) => onValueChange(event.target.value) }, children),
    SelectTrigger: Children,
    SelectContent: Children,
    SelectValue: ({ placeholder }: { placeholder: string }) => createElement("option", { value: "" }, placeholder),
    SelectItem: ({ value, children }: { value: string; children: ReactNode }) => createElement("option", { value }, children),
  };
});
vi.mock("@/components/add-organization-dialog", () => ({ AddOrganizationDialog: () => null }));

const acme = { id: "o1", name: "Acme", domain: null, contactCount: 0, linkedContactNames: [], updatedAt: 1_700_000_000 } as unknown as OrgListRow;

describe("the filters above the companies (#864)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    nav.push.mockClear();
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  async function show(address: string, orgs = [acme], nicheName?: string) {
    nav.address = address;
    const query = new URLSearchParams(address);
    const params: OrgListParams = Object.fromEntries([...new Set(query.keys())].map((key) => [key, query.getAll(key)]));
    await act(async () => root.render(createElement(OrganizationListClient, {
      orgs, total: orgs.length, page: 1, pageSize: 25, filters: parseOrgListFilters(params), nicheName,
      tagOptions: ["a", "b", "c, d"], nicheOptions: [{ id: "n1", name: "Tea fair" }],
    })));
  }
  const button = (text: string) => [...container.querySelectorAll("button")].find((one) => (one.getAttribute("aria-label") ?? one.textContent) === text)!;
  const click = (element: HTMLElement) => act(async () => element.click());
  const openMenu = (text: string) => click(button(text));
  const boxes = () => [...document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] [role="checkbox"]')];
  const tagOf = (box: HTMLElement) => box.closest("label")!.textContent;
  const nicheField = () => [...container.querySelectorAll("select")].find((one) => one.textContent!.includes("Any niche"));
  const nicheShown = () => nicheField()!.options[nicheField()!.selectedIndex]!.textContent;
  const closeMenu = () => act(async () => {
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });

  it("applies several tags once, when the menu closes, from the first page", async () => {
    await show("search=x&tags=a&page=3");
    await openMenu("Tags (1)");
    expect(boxes().map((box) => [tagOf(box), box.getAttribute("aria-checked")])).toEqual([["a", "true"], ["b", "false"], ["c, d", "false"]]);
    await click(boxes()[0]!);
    await click(boxes()[1]!);
    await click(boxes()[2]!);
    expect(nav.push).not.toHaveBeenCalled();
    await closeMenu();
    expect(nav.push.mock.calls).toEqual([["/dashboard/organizations?search=x&tags=b&tags=c%2C+d"]]);
  });

  it("goes nowhere when nothing was changed, and offers the same tags to leave out", async () => {
    await show("");
    await openMenu("Without tags");
    expect(boxes().map(tagOf)).toEqual(["a", "b", "c, d"]);
    await click(boxes()[0]!);
    await click(boxes()[0]!);
    await closeMenu();
    expect(nav.push).not.toHaveBeenCalled();
  });

  it("applies one tag instead of another", async () => {
    await show("tags=a");
    await openMenu("Tags (1)");
    await click(boxes()[0]!);
    await click(boxes()[1]!);
    await closeMenu();
    expect(nav.push.mock.calls).toEqual([["/dashboard/organizations?tags=b"]]);
  });

  it("takes at most 20 tags", async () => {
    await show(Array.from({ length: 22 }, (_, index) => `excludeTags=t${index}`).join("&"));
    await openMenu("Without tags (20)");
    expect(boxes().filter((box) => !box.disabled)).toHaveLength(20);
  });

  describe("the tag menu (#935)", () => {
    const many = Array.from({ length: 24 }, (_, index) => `t${String(index).padStart(2, "0")}`);
    const showMany = (address: string, tags = many) => act(async () => {
      nav.address = address;
      const query = new URLSearchParams(address);
      root.render(createElement(OrganizationListClient, {
        orgs: [acme], total: 1, page: 1, pageSize: 25, tagOptions: tags, nicheOptions: [],
        filters: parseOrgListFilters({ tags: query.getAll("tags"), excludeTags: query.getAll("excludeTags") }),
      }));
    });
    const menu = () => document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    const field = () => menu().querySelector("input");
    const find = (text: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field()!, text);
      field()!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    /** Whether the browser may still do what it does with this key, such as scrolling. */
    const press = async (key: string) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      await act(async () => void document.activeElement!.dispatchEvent(event));
      return !event.defaultPrevented;
    };
    const clear = () => [...menu().querySelectorAll("button")].find((one) => one.textContent === "Clear");
    const said = () => [...menu().querySelectorAll('[role="status"] > p')].map((one) => one.textContent);

    it("has a search from ten tags on, which doesn't care about upper and lower case or accents, and keeps what is ticked", async () => {
      await showMany("", many.slice(0, 9));
      await openMenu("Tags");
      expect([field(), document.activeElement === boxes()[0]]).toEqual([null, true]);
      await closeMenu();
      await showMany("", [...many.slice(0, 8), "Crème", "row"]);
      await openMenu("Tags");
      expect([document.activeElement === field(), field()!.getAttribute("aria-label")]).toEqual([true, "Search in Tags"]);
      for (const text of [" CRÈ ", "creme", "crème"]) {
        await find(text);
        expect([boxes().map(tagOf), said()]).toEqual([["Crème"], ["None chosen", "1 of 10 tags match"]]);
      }
      await find("´");
      expect([boxes(), said()]).toEqual([[], ["None chosen", "No tag matches."]]);
      await find("crème");
      await click(boxes()[0]!);
      await find("nothing like it");
      expect([boxes(), said()]).toEqual([[], ["1 chosen", "No tag matches."]]);
      await find("t03");
      await click(boxes()[0]!);
      await closeMenu();
      expect(nav.push.mock.calls).toEqual([["/dashboard/organizations?tags=Cr%C3%A8me&tags=t03"]]);
      await openMenu("Tags");
      expect([field()!.value, boxes().length]).toEqual(["", 10]);
    });

    it("keeps its search and a made tick when the page has fewer tags while it is open, or none", async () => {
      await showMany("", [...many.slice(0, 9), "old one"]);
      await openMenu("Tags");
      await find("one");
      await click(boxes()[0]!);
      await showMany("", many.slice(0, 9));
      expect([field()?.value, boxes().map(tagOf), said()]).toEqual(["one", ["old one"], ["1 chosen", "1 of 10 tags match"]]);
      await find("t0");
      await showMany("", many.slice(0, 5));
      expect([field()?.value, boxes().length]).toEqual(["t0", 5]);
      await find("");
      expect(field()).toBeNull();
      await showMany("", []);
      expect([boxes().map(tagOf), boxes().map((box) => box.getAttribute("aria-checked"))]).toEqual([["old one"], ["true"]]);
      await closeMenu();
      expect(nav.push.mock.calls).toEqual([["/dashboard/organizations?tags=old+one"]]);
      await showMany("", []);
      expect(button("Tags")).toBeUndefined();
    });

    it("goes to the first and the last tag with Home, End, Page Up and Page Down, but not from the search", async () => {
      await showMany("");
      await openMenu("Tags");
      expect(menu().getAttribute("aria-label")).toBe("Tags");
      expect([await press("End"), document.activeElement === field()]).toEqual([true, true]);
      expect(await press("ArrowDown")).toBe(false);
      for (const [key, at] of [["End", 23], ["Home", 0], ["PageDown", 23], ["PageUp", 0]] as const) {
        expect(await press(key)).toBe(false);
        expect([key, boxes().indexOf(document.activeElement as HTMLButtonElement)]).toEqual([key, at]);
      }
    });

    it("shows every tag while the search holds only spaces", async () => {
      await showMany("");
      await openMenu("Tags");
      await find("   ");
      expect([boxes().length, said()]).toEqual([24, ["None chosen"]]);
    });

    it("keeps clicks and screen readers off the page behind it while it is open", async () => {
      await showMany("");
      const behind = () => [document.body.style.pointerEvents, container.getAttribute("aria-hidden")];
      expect(behind()).toEqual(["", null]);
      await openMenu("Tags");
      expect(behind()).toEqual(["none", "true"]);
      await closeMenu();
      expect(behind()).toEqual(["", null]);
    });

    it("leaves each tag in its row, whatever is ticked, taken off or cleared", async () => {
      await showMany("", many.slice(0, 6));
      await openMenu("Tags");
      for (const act of [() => click(boxes()[3]!), () => click(boxes()[3]!), () => click(boxes()[4]!), () => click(clear()!)]) {
        await act();
        expect(boxes().map(tagOf)).toEqual(many.slice(0, 6));
      }
      // Also a tag that no company has any more.
      await click(boxes()[5]!);
      await showMany("", many.slice(0, 5));
      await click(boxes()[5]!);
      expect(boxes().map(tagOf)).toEqual(many.slice(0, 6));
    });

    it("applies the choice on a click outside, too, and gives the focus back to its button", async () => {
      await showMany("");
      await openMenu("Tags");
      await click(boxes()[2]!);
      await closeMenu();
      await act(async () => { await new Promise((done) => setTimeout(done)); });
      expect(document.activeElement).toBe(button("Tags"));
      await openMenu("Tags");
      await click(boxes()[3]!);
      await act(async () => { await new Promise((done) => setTimeout(done)); });
      await act(async () => {
        for (const type of ["pointerdown", "click"]) document.body.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, pointerType: "mouse" }));
      });
      expect(nav.push.mock.calls).toEqual([["/dashboard/organizations?tags=t02"], ["/dashboard/organizations?tags=t03"]]);
    });

    it("cuts a long name that is in both menus only for the eye", async () => {
      const long = "long ".repeat(20).trim();
      await showMany(`tags=${long}&excludeTags=${long}`);
      await openMenu("Tags (1)");
      expect(said()[1]).toBe(`“${long}” is in both Tags and Without tags, so no company matches.`);
      expect(menu().querySelector('[role="status"] .line-clamp-2')!.textContent).toBe(`“${long}”`);
      await closeMenu();
      await showMany("tags=t01&excludeTags=t01");
      await openMenu("Tags (1)");
      expect(menu().querySelector('[role="status"] .line-clamp-2')).toBeNull();
    });

    it("goes through the search and the tags with the arrow keys", async () => {
      await showMany("");
      await openMenu("Tags");
      await press("ArrowUp");
      expect(document.activeElement).toBe(field());
      await press("ArrowDown");
      await press("ArrowDown");
      expect(document.activeElement).toBe(boxes()[1]);
      await press("ArrowUp");
      await press("ArrowUp");
      expect(document.activeElement).toBe(field());
      await find("t23");
      await press("ArrowDown");
      await press("ArrowDown");
      expect(document.activeElement).toBe(boxes()[0]);
    });

    it("leaves the arrow keys and Escape to an input method while it composes a word", async () => {
      await showMany("");
      await openMenu("Tags");
      const compose = async (key: string, how: KeyboardEventInit = { isComposing: true }) => {
        const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...how });
        await act(async () => { document.activeElement!.dispatchEvent(event); });
      };
      await compose("ArrowDown");
      await compose("Escape");
      // Safari's last key of a composed word.
      await compose("ArrowDown", { keyCode: 229 });
      await compose("Escape", { keyCode: 229 });
      expect([document.activeElement === field(), Boolean(menu())]).toEqual([true, true]);
    });

    it("goes on with the arrow keys from the menu itself and from Clear", async () => {
      await showMany("tags=t01");
      await openMenu("Tags (1)");
      for (const place of [menu(), clear()!]) {
        await act(async () => place.focus());
        await press("ArrowDown");
        expect(document.activeElement).toBe(boxes()[0]);
        await act(async () => place.focus());
        await press("ArrowUp");
        expect(document.activeElement).toBe(field());
      }
    });

    it("keeps the focus out of the search on a touch screen, also after Clear", async () => {
      vi.stubGlobal("matchMedia", () => ({ matches: true }));
      await showMany("tags=t01");
      await openMenu("Tags (1)");
      expect(document.activeElement).toBe(menu());
      await act(async () => clear()!.focus());
      await click(clear()!);
      expect(document.activeElement).toBe(menu());
    });

    it("takes off all tags at once with Clear, keeps the focus in the menu, and applies that when it closes", async () => {
      await showMany("tags=t01&tags=t05");
      await openMenu("Tags (2)");
      expect(said()).toEqual(["2 chosen"]);
      // As a real click does; the button is gone afterwards.
      clear()!.focus();
      await click(clear()!);
      expect([clear(), document.activeElement === field(), said(), nav.push.mock.calls]).toEqual([undefined, true, ["None chosen"], []]);
      await closeMenu();
      expect(nav.push.mock.calls).toEqual([["/dashboard/organizations?"]]);
    });

    it("says why no more tags can be ticked", async () => {
      await showMany(many.slice(0, 19).map((tag) => `excludeTags=${tag}`).join("&"));
      await openMenu("Without tags (19)");
      expect([said(), boxes().filter((box) => box.disabled).length]).toEqual([["19 chosen"], 0]);
      await click(boxes()[19]!);
      expect([said(), boxes().filter((box) => box.disabled).length]).toEqual([["20 tags are the most. Take one off to choose another."], 4]);
      await click(boxes()[0]!);
      expect([said(), boxes().filter((box) => box.disabled).length]).toEqual([["19 chosen"], 0]);
    });

    it("says that nothing can match a tag that is in both menus, in each menu and in the empty list", async () => {
      await showMany("tags=t01&tags=t02");
      await openMenu("Without tags");
      await click(boxes()[1]!);
      expect(said()).toEqual(["1 chosen", "“t01” is in both Tags and Without tags, so no company matches."]);
      await click(boxes()[2]!);
      expect(said()[1]).toBe("“t01” and 1 more are in both Tags and Without tags, so no company matches.");
      await click(clear()!);
      expect(said()).toEqual(["None chosen"]);
      await closeMenu();
      await showMany("tags=t01&excludeTags=t01");
      await openMenu("Tags (1)");
      expect(said()[1]).toContain("“t01” is in both");
      await closeMenu();
      await show("tags=a&excludeTags=a", []);
      expect(container.textContent).toContain("No companies match your filters. “a” is in both Tags and Without tags, so no company matches.");
      await show("tags=a&excludeTags=b", []);
      expect(container.textContent).not.toContain("in both");
    });
  });

  it("links the page of the chosen niche, unless the niche isn't shown", async () => {
    const link = () => container.querySelector('a[href^="/dashboard/niches/"]');
    await show("niche=n1", [acme], "Tea fair");
    expect([link()?.textContent, link()?.getAttribute("href")]).toEqual(["About this niche", "/dashboard/niches/n1"]);
    await show("niche=gone");
    expect(link()).toBeNull();
    await show("");
    expect(link()).toBeNull();
  });

  it("shows a chip for each tag and the niche, and takes off one or all", async () => {
    await show("tags=a&tags=b&excludeTags=c&niche=n1&sort=name&people=multiple", [acme], "Tea fair");
    expect(container.textContent).toMatch(/Tag: aTag: bWithout tag: cNiche: Tea fair/);
    expect(button("Remove Search: x")).toBeUndefined();
    await click(button("Remove Tag: a"));
    await click(button("Remove Without tag: c"));
    await click(button("Remove Niche: Tea fair"));
    await click(button("Clear filters"));
    expect(nav.push.mock.calls.map(([address]) => address.split("?")[1])).toEqual([
      "excludeTags=c&niche=n1&sort=name&people=multiple&tags=b",
      "tags=a&tags=b&niche=n1&sort=name&people=multiple",
      "tags=a&tags=b&excludeTags=c&sort=name&people=multiple",
      "sort=name",
    ]);
  });

  it("asks for the kind of link only with a niche, and for a missing domain always (#748)", async () => {
    const field = (unchosen: string) => [...container.querySelectorAll("select")].find((one) => one.textContent!.includes(unchosen));
    const choose = (unchosen: string, value: string) => act(async () => {
      field(unchosen)!.value = value;
      field(unchosen)!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await show("page=2");
    expect(field("Members and employers")).toBeUndefined();
    await choose("Any domain", "domain");
    await show("niche=n1&link=member&missing=domain&page=2", [acme], "Tea fair");
    expect([field("Members and employers")!.value, field("Any domain")!.value]).toEqual(["member", "domain"]);
    await choose("Members and employers", "employer");
    await choose("Any domain", "any");
    expect(nav.push.mock.calls).toEqual([
      ["/dashboard/organizations?missing=domain"],
      ["/dashboard/organizations?niche=n1&missing=domain&link=employer"],
      ["/dashboard/organizations?niche=n1&link=member"],
    ]);
  });

  it("doesn't ask for the link to a niche that it doesn't know (#935)", async () => {
    const link = () => [...container.querySelectorAll("select")].some((one) => one.textContent!.includes("Members and employers"));
    await show("niche=gone&link=member", []);
    expect([link(), container.textContent!.includes("Niche: not found")]).toEqual([false, true]);
    await show("niche=n1&link=member", [acme], "Tea fair");
    expect(link()).toBe(true);
  });

  it("offers no filters to clear when all companies are archived (#935)", async () => {
    await act(async () => root.render(createElement(OrganizationListClient, {
      orgs: [], total: 0, page: 1, pageSize: 25, filters: parseOrgListFilters({}), isAllArchived: true, tagOptions: [], nicheOptions: [],
    })));
    expect([container.textContent!.includes("All companies are archived."), button("Clear filters")]).toEqual([true, undefined]);
  });

  it("says that nothing matches with any filter, and that there are no companies without one", async () => {
    for (const address of ["tags=a", "excludeTags=a", "niche=gone", "people=unlinked", "source=import", "search=x"]) {
      await show(address, []);
      expect(container.textContent, address).toContain("No companies match your filters.");
    }
    await show("niche=gone", []);
    expect(container.textContent).toContain("Niche: not found");
    await show("sort=name&people=nonsense&tags=+", []);
    expect(container.textContent).toContain("No companies yet");
  });

  it("shows and hides the archived companies from the first page, marks them, and keeps them when the filters are cleared (#747)", async () => {
    await show("tags=a&page=2");
    expect(container.textContent).not.toContain("Archived");
    await click(button("Show archived"));
    const put = { ...acme, id: "o2", name: "Put", metadata: JSON.stringify({ archived: 1 }) };
    await show("tags=a&archived=true&page=2", [acme, put]);
    const [first, second] = [...container.querySelectorAll("tbody tr")];
    expect([first!.textContent!.includes("Archived"), second!.textContent!.includes("Archived")]).toEqual([false, true]);
    expect(second!.querySelector("a")!.getAttribute("href")).toBe("/dashboard/organizations/o2");
    expect([...second!.querySelectorAll("button")]).toEqual([]);
    await click(button("Hide archived"));
    await click(button("Clear filters"));
    expect(nav.push.mock.calls.map(([address]) => address.split("?")[1])).toEqual(["tags=a&archived=true", "tags=a", "archived=true"]);
  });

  it("offers the archived companies when there are no others (#747)", async () => {
    await act(async () => root.render(createElement(OrganizationListClient, {
      orgs: [], total: 0, page: 1, pageSize: 25, filters: parseOrgListFilters({}), isAllArchived: true, tagOptions: [], nicheOptions: [],
    })));
    expect(container.textContent).toContain("All companies are archived.");
    expect(button("Show archived")).toBeDefined();
  });

  it("applies the tags to leave out, clears from the first page, and keeps the filters in the page links", async () => {
    await show("tags=a&page=2&search=x");
    const field = container.querySelector("input")!;
    expect(field.value).toBe("x");
    await openMenu("Without tags");
    await click(boxes()[1]!);
    await closeMenu();
    await click(button("Clear filters"));
    expect(nav.push.mock.calls).toEqual([["/dashboard/organizations?tags=a&search=x&excludeTags=b"], ["/dashboard/organizations?"]]);
    await show("tags=a");
    expect(field.value).toBe("");
    await act(async () => root.render(createElement(OrganizationListClient, {
      orgs: [acme], total: 60, page: 1, pageSize: 25, filters: parseOrgListFilters({ tags: "a" }), tagOptions: [], nicheOptions: [],
    })));
    expect([...container.querySelectorAll("a")].find((one) => one.textContent === "Next")!.getAttribute("href")).toContain("tags=a&page=2");
    expect(button("Without tags")).toBeUndefined();
    expect(nicheField()).toBeUndefined();
  });

  it("chooses a niche and takes it off, and names one that isn't offered", async () => {
    const choose = (value: string) => act(async () => {
      nicheField()!.value = value;
      nicheField()!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await show("niche=gone");
    expect(nicheShown()).toBe("Another niche");
    await show("tags=a&page=2");
    await choose("n1");
    await show("tags=a&niche=n1");
    expect(nicheShown()).toBe("Tea fair");
    await choose("any");
    expect(nav.push.mock.calls).toEqual([["/dashboard/organizations?tags=a&niche=n1"], ["/dashboard/organizations?tags=a"]]);
  });
});
