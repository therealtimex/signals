// @vitest-environment happy-dom

import { describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { ContactListClient } from "@/app/dashboard/contacts/contact-list-client";
import type { ContactDTO } from "@/lib/db/queries/contact-dto";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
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

vi.mock("@/components/contact-list-filter-chips", () => ({
  ContactListFilterChips: () => null,
}));

vi.mock("@/components/ui/select", () => {
  function passthrough(tag: string) {
    function SelectStub({ children }: { children?: React.ReactNode }) {
      return createElement(tag, null, children);
    }
    return SelectStub;
  }
  return {
    Select: passthrough("div"),
    SelectContent: passthrough("div"),
    SelectItem: passthrough("option"),
    SelectTrigger: passthrough("div"),
    SelectValue: passthrough("span"),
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
