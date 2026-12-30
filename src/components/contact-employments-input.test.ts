// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ContactEmploymentsInput } from "@/components/contact-employments-input";
import type { DraftContactEmployment } from "@/lib/contact-employment-draft";
import type { ContactEmploymentDTO } from "@/lib/db/queries/contact-dto";

const ASKS = "Choose a company for role 1 from its list, or remove that role.";
const ORGS = [{ id: "org-alder", name: "Alder" }, { id: "org-cedar", name: "Cedar" }];
const STORED = { id: "job-1", orgId: "org-alder", orgName: "Alder", title: "CEO", isCurrent: true } as ContactEmploymentDTO;

describe("the company of a role", () => {
  let root: Root;
  let sent: DraftContactEmployment[];
  let missing: string;
  /** Answers the company that is being created. */
  let answerCreate: (status: number, body: unknown) => void;

  const render = (props: Partial<Parameters<typeof ContactEmploymentsInput>[0]> = {}) =>
    act(async () => root.render(createElement(ContactEmploymentsInput, { ...props, onChange: (rows, text) => { [sent, missing] = [rows, text]; } })));
  const field = (id: string) => document.getElementById(`employment-row-0-${id}`) as HTMLInputElement;
  const type = (id: string, value: string) =>
    act(async () => {
      field(id).focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(id), value);
      field(id).dispatchEvent(new Event("input", { bubbles: true }));
    });
  const listed = () => act(async () => { await vi.advanceTimersByTimeAsync(300); });
  const click = (text: string) =>
    act(async () => [...document.querySelectorAll("button")].find((one) => (one.getAttribute("aria-label") ?? one.textContent)?.trim() === text)!.click());
  const company = () => [sent[0]!.orgId, sent[0]!.orgName];

  beforeEach(() => {
    vi.useFakeTimers();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    root = createRoot(document.body.appendChild(document.createElement("div")));
    [sent, missing] = [[], ""];
    vi.stubGlobal("fetch", vi.fn((_url: string, init?: RequestInit) =>
      init?.method === "POST"
        ? new Promise((resolve) => { answerCreate = (status, body) => resolve(Response.json(body, { status })); })
        : Promise.resolve(Response.json({ data: ORGS }))));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    document.body.replaceChildren();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each<[string, () => Promise<unknown>]>([
    ["a stored one", async () => { await render({ defaultEmployments: [STORED] }); }],
    ["a chosen one", async () => { await render(); await click("Add Role"); await type("org", "Al"); await listed(); await click("Alder"); }],
    ["one from before the list of jobs", async () => { await render({ defaultCompany: "Alder", defaultTitle: "CEO" }); }],
  ])("a name typed over %s doesn't count until it is chosen", async (_what, start) => {
    await start();
    for (const text of ["Alder Labs", "Al", "Alder"]) {
      await type("org", text);
      expect([company(), missing]).toEqual([[undefined, ""], ASKS]);
    }
    await listed();
    await click("Cedar");
    expect([company(), missing, field("org").value]).toEqual([["org-cedar", "Cedar"], "", "Cedar"]);
  });

  it("a company that nobody touched counts, also one without an ID", async () => {
    await render({ defaultCompany: "Alder", defaultTitle: "CEO" });
    await type("title", "Chair");
    expect([sent[0], missing]).toEqual([expect.objectContaining({ orgName: "Alder", title: "Chair" }), ""]);
  });

  it("a company that is created counts once it is there, and what was typed meanwhile stays", async () => {
    await render({ defaultEmployments: [STORED] });
    await type("org", "Birch");
    await listed();
    await click("Create “Birch”");
    await type("title", "Chair");
    expect(missing).toBe(ASKS);
    await act(async () => answerCreate(201, { id: "org-birch", name: "Birch" }));
    expect([sent, missing]).toEqual([[expect.objectContaining({ id: "job-1", orgId: "org-birch", orgName: "Birch", title: "Chair" })], ""]);
  });

  it.each<[string, () => Promise<unknown>, [string | undefined, string], string]>([
    ["another one was chosen", () => click("Cedar"), ["org-cedar", "Cedar"], "Cedar"],
    ["something else was typed", () => type("org", "Bir"), [undefined, ""], "Bir"],
  ])("a company that is created after %s isn't chosen", async (_what, next, expected, text) => {
    await render({ defaultEmployments: [STORED] });
    for (const [status, body] of [[201, { id: "org-birch", name: "Birch" }], [500, { error: "Refused" }]] as const) {
      await type("org", "Birch");
      await listed();
      await click("Create “Birch”");
      await next();
      await act(async () => answerCreate(status, body));
      expect([company(), field("org").value, document.body.textContent!.includes("Refused")]).toEqual([expected, text, false]);
    }
  });

  it("a company that couldn't be created is named as that, and the role still needs one", async () => {
    await render({ defaultEmployments: [STORED] });
    await type("org", "Birch");
    await listed();
    await click("Create “Birch”");
    await act(async () => answerCreate(500, { error: "Refused" }));
    expect([missing, document.body.textContent!.includes("Refused")]).toEqual([ASKS, true]);
  });

  it("a role that was removed while its company was created stays away, and the next one stays", async () => {
    await render({ defaultEmployments: [STORED] });
    await type("org", "Birch");
    await listed();
    await click("Create “Birch”");
    await click("Remove role 1");
    await click("Add Role");
    await act(async () => answerCreate(201, { id: "org-birch", name: "Birch" }));
    expect([sent, missing]).toEqual([[{ orgName: "", title: "", isCurrent: true }], ""]);
  });
});
