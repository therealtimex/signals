// @vitest-environment happy-dom

import { describe, expect, it, vi } from "vitest";
import { act, createElement, Fragment } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { ContactListClient } from "@/app/dashboard/contacts/contact-list-client";
import type { ContactDTO } from "@/lib/db/queries/contact-dto";

const nav = vi.hoisted(() => ({ push: vi.fn(), address: "" }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: nav.push }),
  useSearchParams: () => new URLSearchParams(nav.address),
}));

vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) =>
    createElement("a", { href }, children),
}));

vi.mock("@/components/add-contact-dialog", () => ({
  AddContactDialog: ({ onOpenChange }: { onOpenChange?: (open: boolean) => void }) =>
    createElement("form", { onReset: () => onOpenChange?.(true), onSubmit: () => onOpenChange?.(false) }, "Add Contact"),
}));

vi.mock("@/components/pagination-controls", () => ({
  PaginationControls: () => null,
}));

vi.mock("@/components/contact-list-saved-views-toolbar", () => ({
  ContactListSavedViewsToolbar: () => null,
}));

// The Radix select can't be driven in happy-dom. In this native one, the placeholder is the entry without a value.
vi.mock("@/components/ui/select", () => {
  const Children = ({ children }: { children?: React.ReactNode }) => createElement(Fragment, null, children);
  return {
    Select: ({ value, onValueChange, children }: { value: string; onValueChange: (value: string) => void; children: React.ReactNode }) =>
      createElement("select", { value, onChange: (event: { target: { value: string } }) => onValueChange(event.target.value) }, children),
    SelectTrigger: Children,
    SelectContent: Children,
    SelectValue: ({ placeholder }: { placeholder: string }) => createElement("option", { value: "" }, placeholder),
    SelectItem: ({ value, children }: { value: string; children: React.ReactNode }) => createElement("option", { value }, children),
  };
});

const listContact = {
  id: "c1",
  name: "Trung Le",
  firstName: "Trung",
  lastName: "Le",
  headline: "Founder @ RealTimeX.ai",
  company: "RealTimeX.ai",
  title: "Founder",
  isSelf: true,
  enrichmentScore: 56,
  funnelStage: "prospect",
  metadata: "{}",
  identities: [
    { id: "li-1", platform: "linkedin" },
    { id: "fb-1", platform: "facebook" },
  ],
  resolvedAvatarUrl: null,
} as unknown as ContactDTO;

describe("ContactListClient", () => {
  it("keeps the form of the empty list while it is open, also when a contact arrives", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    const root = createRoot(container);
    const show = (contacts: ContactDTO[]) => act(async () => root.render(createElement(ContactListClient, {
      contacts, total: contacts.length, page: 1, pageSize: 25, filters: {}, nicheOptions: [],
        provenanceTemplates: [], provenanceWorkflowRuns: [],
    })));
    await show([]);
    const form = container.querySelector("form")!;
    await act(async () => form.dispatchEvent(new Event("reset", { bubbles: true })));
    await show([listContact]);
    expect([container.contains(form), container.textContent!.includes("Trung Le")]).toEqual([true, false]);
    await act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect([container.contains(form), container.textContent!.includes("Trung Le")]).toEqual([false, true]);
    act(() => root.unmount());
    vi.unstubAllGlobals();
  });

  it("shows the niche, what is missing and the fit tier, and puts each choice in the address (#748)", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    nav.address = "niche=n1&missing=email&fitTier=A&page=3";
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    await act(async () => root.render(createElement(ContactListClient, {
      contacts: [listContact], total: 1, page: 1, pageSize: 25, filters: { niche: "n1", missing: "email", fitTier: "A" },
      nicheName: "Tea fair", nicheOptions: [{ id: "n1", name: "Tea fair" }, { id: "n2", name: "Coffee week" }],
      provenanceTemplates: [], provenanceWorkflowRuns: [],
    })));
    const field = (unchosen: string) => [...container.querySelectorAll("select")].find((one) => one.textContent!.includes(unchosen))!;
    const shown = (unchosen: string) => field(unchosen).options[field(unchosen).selectedIndex]!.textContent;
    const choose = (unchosen: string, value: string) => act(async () => {
      const select = field(unchosen);
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(["Any niche", "Missing or not", "Any fit"].map(shown)).toEqual(["Tea fair", "Missing: Email address", "Fit: A"]);
    expect([...container.querySelectorAll("button")].flatMap((one) => one.getAttribute("aria-label") ?? []).filter((label) => label.startsWith("Remove")))
      .toEqual(["Remove Niche: Tea fair", "Remove Missing: Email address", "Remove Fit: A"]);
    await choose("Any niche", "n2");
    await choose("Missing or not", "current_job");
    await choose("Any fit", "unknown");
    await choose("Any niche", "all");
    expect(nav.push.mock.calls).toEqual([
      ["/dashboard/contacts?niche=n2&missing=email&fitTier=A"],
      ["/dashboard/contacts?niche=n1&missing=current_job&fitTier=A"],
      ["/dashboard/contacts?niche=n1&missing=email&fitTier=unknown"],
      ["/dashboard/contacts?missing=email&fitTier=A"],
    ]);
    act(() => root.unmount());
    container.remove();
    nav.address = "";
    vi.unstubAllGlobals();
  });

  it("renders platform marks instead of raw slugs and drops empty company dashes", () => {
    const html = renderToStaticMarkup(
      createElement(ContactListClient, {
        contacts: [listContact],
        total: 1,
        page: 1,
        pageSize: 25,
        filters: {},
        nicheOptions: [],
        provenanceTemplates: [],
        provenanceWorkflowRuns: [],
      }),
    );
    expect(html).toContain("Trung Le");
    expect(html).toContain("Founder · RealTimeX.ai");
    expect(html).toContain("Facebook");
    expect(html).toContain("LinkedIn");
    expect(html).toContain("Prospect");
    expect(html).toContain("Identities");
    expect(html).toContain("Stage");
    expect(html).toContain("min-w-[7.5rem]");
    expect(html).not.toContain("table-fixed");
    expect(html).not.toContain("Your profile");
    expect(html).not.toContain(">facebook<");
    expect(html).not.toContain(">LI<");
    expect(html).not.toContain(">Company<");
    expect(html).not.toContain("—");
  });
});
