// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { NextRequest } from "next/server";
import { PATCH } from "@/app/api/orgs/[id]/route";
import { POST } from "@/app/api/orgs/[id]/contacts/route";
import { TooltipProvider } from "@/components/ui/tooltip";
import { createContact } from "@/lib/db/queries/contacts";
import { createOrg, updateOrg } from "@/lib/db/queries/orgs";
import { setOrgArchived } from "@/lib/orgs/archive";
import { resetCoreTables } from "@/test/db";

const nav = vi.hoisted(() => ({ refresh: vi.fn(), tab: "overview" }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: nav.refresh, push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams({ tab: nav.tab }),
  usePathname: () => "/",
  notFound: () => { throw new Error("not found"); },
}));
const { default: OrganizationDetailPage } = await import("./page");

describe("the page of a company that is archived and restored (#747)", () => {
  let container: HTMLDivElement;
  let root: Root;
  let orgId: string;
  let contactId: string;
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  /** Like a first load, and like the new data after a refresh. */
  const load = async () => {
    const page = (await OrganizationDetailPage({ params: Promise.resolve({ id: orgId }) })) as ReactElement;
    await act(async () => { root.render(createElement(TooltipProvider, null, page)); await settle(); });
  };
  const button = (label: string) => [...document.querySelectorAll("button")].filter((one) => one.textContent?.trim() === label).at(-1);
  const press = (label: string) => act(async () => { button(label)!.focus(); button(label)!.click(); await settle(); });
  const type = (field: Element, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const isNoticeShown = () => container.textContent!.includes("This company is archived");
  const setArchived = (archived: boolean) => setOrgArchived(orgId, { archived, showPrivate: true }, { source: "agent:test" });
  const said = () => container.querySelector("[role=status]")!.textContent;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    resetCoreTables();
    nav.refresh.mockReset();
    nav.tab = "overview";
    orgId = createOrg({ name: "Acme" }).id;
    contactId = createContact({ name: "Ida Reed" }).id;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const request = () => new NextRequest(`http://localhost${url}`, init as never);
      if (url === `/api/orgs/${orgId}` && init?.method === "PATCH") return PATCH(request(), { params: Promise.resolve({ id: orgId }) });
      if (url.startsWith(`/api/orgs/${orgId}/contacts`)) return POST(request(), { params: Promise.resolve({ id: orgId }) });
      return Response.json({ data: url.startsWith("/api/contacts?") ? [{ id: contactId, name: "Ida Reed" }] : [] });
    }));
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("says what was done, and the focus goes to the button that takes the place", async () => {
    await load();
    expect([said(), document.activeElement]).toEqual(["", document.body]);
    await press("Archive");
    await press("Archive");
    expect([isNoticeShown(), said(), document.activeElement === button("Restore")]).toEqual([true, "Company archived.", true]);
    await load();
    expect([isNoticeShown(), said()]).toEqual([true, "Company archived."]);
    await press("Restore");
    expect([isNoticeShown(), said(), document.activeElement === button("Archive")]).toEqual([false, "Company restored.", true]);
  });

  it("gives the focus back to Archive after Escape", async () => {
    await load();
    await press("Archive");
    expect(document.querySelector('[role="dialog"]')!.contains(document.activeElement)).toBe(true);
    await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    // The dialog gives the focus back just after it closed.
    await act(settle);
    expect([document.querySelector('[role="dialog"]'), document.activeElement === button("Archive")]).toEqual([null, true]);
  });

  it("loses the notice when somebody is linked on the People tab", async () => {
    setArchived(true);
    nav.tab = "people";
    await load();
    expect([isNoticeShown(), said()]).toEqual([true, ""]);
    await type(document.querySelector('[aria-label="Search contacts"]')!, "Ida");
    await press("Find");
    await press("Ida Reed");
    nav.refresh.mockReset();
    await press("Link person");
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    await load();
    expect([isNoticeShown(), said(), button("Archive") !== undefined]).toEqual([false, "", true]);
    expect(document.activeElement).not.toBe(button("Archive"));
  });

  it("keeps what is typed in Edit when new data comes, and takes it over afterwards", async () => {
    setArchived(true);
    await load();
    await press("Edit");
    const field = () => document.querySelector<HTMLInputElement>('[role="dialog"] input')!;
    await type(field(), "Acme Tea");
    setArchived(false);
    updateOrg(orgId, { industry: "Tea" }, { source: "agent", tag: "agent:update_org" });
    await load();
    expect([field().value, isNoticeShown()]).toEqual(["Acme Tea", true]);
    await press("Cancel");
    expect(isNoticeShown()).toBe(false);
  });
});
