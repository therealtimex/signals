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
  const openMenu = (text: string) => act(async () => {
    button(text).dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
  });
  const boxes = () => [...document.body.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')];
  const nicheField = () => [...container.querySelectorAll("select")].find((one) => one.textContent!.includes("Any niche"));
  const nicheShown = () => nicheField()!.options[nicheField()!.selectedIndex]!.textContent;
  const closeMenu = () => act(async () => {
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });

  it("applies several tags once, when the menu closes, from the first page", async () => {
    await show("search=x&tags=a&page=3");
    await openMenu("Tags (1)");
    expect(boxes().map((box) => [box.textContent, box.ariaChecked ?? box.getAttribute("aria-checked")])).toEqual([["a", "true"], ["b", "false"], ["c, d", "false"]]);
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
    expect(boxes().map((box) => box.textContent)).toEqual(["a", "b", "c, d"]);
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
    expect(boxes().filter((box) => box.getAttribute("aria-disabled") !== "true")).toHaveLength(20);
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
