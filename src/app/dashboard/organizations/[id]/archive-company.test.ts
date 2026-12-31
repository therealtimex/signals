// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { OrgDTO } from "@/lib/serializers/org";
import { ArchiveCompanyButton, ArchivedCompanyNotice } from "./archive-company";

const org = { id: "org-1", name: "Acme" } as OrgDTO;

describe("archiving a company on its page (#747)", () => {
  let container: HTMLDivElement;
  let root: Root;
  const onSaved = vi.fn();
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const press = (label: string) => act(async () => {
    [...document.querySelectorAll("button")].filter((button) => button.textContent?.trim() === label).at(-1)!.click();
    await settle();
  });
  const answer = (status: number, body: object) => {
    const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => new Response(JSON.stringify(body), { status }));
    vi.stubGlobal("fetch", fetch);
    return () => fetch.mock.calls.map(([url, init]) => [url, init.method, JSON.parse(init.body as string)]);
  };
  const alert = () => document.querySelector("[role=alert]")!.textContent;
  const render = (element: React.ReactElement) => act(async () => { root.render(element); await settle(); });

  beforeEach(() => {
    onSaved.mockReset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("sends the reason, and gives the page the saved company", async () => {
    const sent = answer(200, { ...org, metadata: "{}", archived: true, linkedPeople: [] });
    await render(createElement(ArchiveCompanyButton, { org, onSaved }));
    await press("Archive");
    const field = document.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, " Wrong ");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await press("Archive");
    expect(sent()).toEqual([["/api/orgs/org-1", "PATCH", { archived: true, archiveReason: "Wrong", updatedVia: "manual" }]]);
    expect(onSaved.mock.calls).toEqual([[{ ...org, metadata: "{}" }]]);
  });

  it.each([
    [[{ contactId: "c1", name: "Ann" }], "Not archived: 1 person is linked to this company. Remove them first.Ann"],
    [[{ contactId: "c1", name: "Ann" }, { contactId: "c2", name: "Zoe" }], "Not archived: 2 people are linked to this company. Remove them first.AnnZoe"],
  ])("names who is still linked, with a link to each: %#", async (linkedPeople, text) => {
    answer(200, { ...org, archived: false, linkedPeople });
    await render(createElement(ArchiveCompanyButton, { org, onSaved }));
    await press("Archive");
    await press("Archive");
    expect(alert()).toBe(text);
    expect(document.querySelector("[role=alert] a")?.getAttribute("href")).toBe("/dashboard/contacts/c1");
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("doesn't show the last answer when it is opened again", async () => {
    await render(createElement(ArchiveCompanyButton, { org, onSaved }));
    for (const [status, body] of [[200, { ...org, archived: false, linkedPeople: [{ contactId: "c1", name: "Ann" }] }], [500, {}]] as const) {
      answer(status, body);
      await press("Archive");
      await press("Archive");
      expect(alert()).not.toBe("");
      await press("Cancel");
      await press("Archive");
      expect(alert()).toBe("");
      await press("Cancel");
    }
  });

  it("gives the page the company that was merged meanwhile", async () => {
    const saved = { ...org, metadata: '{"archived":1,"mergedIntoOrgId":"org-2"}' };
    answer(200, { ...saved, archived: true, linkedPeople: [] });
    await render(createElement(ArchivedCompanyNotice, { org, archive: { reason: "", at: null }, onSaved }));
    await press("Restore");
    expect(onSaved.mock.calls).toEqual([[saved]]);
  });

  it("restores from the notice, which has the reason and the day", async () => {
    const sent = answer(200, { ...org, archived: false, linkedPeople: [] });
    await render(createElement(ArchivedCompanyNotice, { org, archive: { reason: "Wrong", at: 1_700_000_000 }, onSaved }));
    expect(container.textContent).toContain("This company is archivedWrongArchived ");
    await press("Restore");
    expect(sent()).toEqual([["/api/orgs/org-1", "PATCH", { archived: false, updatedVia: "manual" }]]);
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it("says when it didn't work, and can be pressed again", async () => {
    answer(500, {});
    await render(createElement(ArchivedCompanyNotice, { org, archive: { reason: "", at: null }, onSaved }));
    await press("Restore");
    expect(alert()).toBe("Could not restore this company. Try again.");
    answer(200, { ...org, archived: false });
    await press("Restore");
    expect([alert(), onSaved.mock.calls.length]).toEqual(["", 1]);
  });
});
