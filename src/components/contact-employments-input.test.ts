// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { POST as createOrgRoute } from "@/app/api/orgs/route";
import { ContactEmploymentsInput } from "@/components/contact-employments-input";
import type { DraftContactEmployment } from "@/lib/contact-employment-draft";
import type { ContactEmploymentDTO } from "@/lib/db/queries/contact-dto";
import { ensureOrgByName } from "@/lib/db/queries/orgs";
import { mergeOrgs } from "@/lib/orgs/dedupe/merge";

const ASKS = "Choose a company for role 1 from its list, or remove that role.";
const ORGS = [{ id: "org-alder", name: "Alder" }, { id: "org-cedar", name: "Cedar" }];
const STORED = { id: "job-1", orgId: "org-alder", orgName: "Alder", title: "CEO", isCurrent: true } as ContactEmploymentDTO;

describe("the company of a role", () => {
  let root: Root;
  let sent: DraftContactEmployment[];
  let missing: string;
  /** Answers the company that is being created. */
  let answerCreate: (status: number, body: unknown) => void;
  let loseCreate: () => void;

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
        ? new Promise((resolve, reject) => {
            answerCreate = (status, body) => resolve(Response.json(body, { status }));
            loseCreate = () => reject(new TypeError("fetch failed"));
          })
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

  it.each([[201, { id: "org-new", name: "Alder" }], [500, { error: "Refused" }]])("a company that is created after the field was cleared isn't chosen, nor named when it is refused (%i)", async (status, body) => {
    await render({ defaultEmployments: [STORED] });
    // "Create" is there until the list is loaded, also for the stored company.
    await act(async () => field("org").focus());
    await click("Create “Alder”");
    await click("Clear organization");
    await act(async () => answerCreate(status, body));
    expect([company(), field("org").value, missing, document.body.textContent!.includes("Refused")]).toEqual([[undefined, ""], "", ASKS, false]);
  });

  it("a company that couldn't be created is named as that, and the role still needs one", async () => {
    await render({ defaultEmployments: [STORED] });
    await type("org", "Birch");
    await listed();
    await click("Create “Birch”");
    await act(async () => answerCreate(500, { error: "Refused" }));
    expect([missing, document.body.textContent!.includes("Refused")]).toEqual([ASKS, true]);
    // The list stays open and lies over what comes after the field, so the message stands above it. A screen reader hears it.
    const [message, list] = ['[role="alert"]', '[role="listbox"]'].map((what) => document.querySelector(what)!);
    expect([message!.textContent, message!.nextElementSibling === list]).toEqual(["Refused", true]);
  });

  it.each<[string, () => void]>([["no answer", () => loseCreate()], ["status 502", () => answerCreate(502, {})]])(
    "%s to a company that is created: the field says so, unless something else was typed there since", async (_what, answer) => {
      const SAYS = "Could not reach Signals. Check that it is running and try again.";
      await render({ defaultEmployments: [STORED] });
      for (const isTypedSince of [true, false]) {
        await type("org", "Birch");
        await listed();
        await click("Create “Birch”");
        if (isTypedSince) await type("org", "Bir");
        await act(async () => answer());
        expect([missing, document.body.textContent!.includes(SAYS)]).toEqual([ASKS, !isTypedSince]);
      }
      // Again, and now Signals is there.
      await click("Create “Birch”");
      await act(async () => answerCreate(201, { id: "org-birch", name: "Birch" }));
      expect([company(), missing, document.body.textContent!.includes(SAYS)]).toEqual([["org-birch", "Birch"], "", false]);
    });

  it("a company with the name of one that became a part of another one is that other one", async () => {
    const [kept, gone] = ["Elm", "Birch"].map((name) => ensureOrgByName(name, "test").id);
    mergeOrgs({ primaryOrgId: kept!, secondaryOrgIds: [gone!], options: { force: true } });
    await render({ defaultEmployments: [STORED] });
    await type("org", "Birch");
    await listed();
    await click("Create “Birch”");
    const res = await createOrgRoute(new Request("http://localhost/api/orgs", { method: "POST", body: '{"name":"Birch"}' }) as Parameters<typeof createOrgRoute>[0]);
    const body: unknown = await res.json();
    await act(async () => answerCreate(res.status, body));
    expect([company(), field("org").value, missing]).toEqual([[kept, "Elm"], "Elm", ""]);
  });

  it.each<[string, () => Promise<unknown>]>([
    ["is typed", () => type("org", "Bir")], ["is chosen", () => click("Cedar")], ["is cleared", async () => { await click("Cedar"); await click("Clear organization"); }],
  ])("the message on a company that couldn't be created goes when something else %s", async (_what, next) => {
    await render({ defaultEmployments: [STORED] });
    await type("org", "Birch");
    await listed();
    await click("Create “Birch”");
    await act(async () => answerCreate(500, { error: "Refused" }));
    expect(document.body.textContent).toContain("Refused");
    await next();
    expect(document.body.textContent).not.toContain("Refused");
  });

  it.each([[201, { id: "org-birch", name: "Birch" }], [500, { error: "Refused" }]])("the focus is in the field after Enter on Create, and stays where the person went meanwhile (%i)", async (status, body) => {
    await render({ defaultEmployments: [STORED] });
    for (const [next, name] of [["org", "Birch"], ["title", "Cherry"]] as const) {
      await type("org", name);
      await listed();
      await act(async () => [...document.querySelectorAll("button")].find((one) => one.textContent!.trim() === `Create “${name}”`)!.focus());
      await click(`Create “${name}”`);
      expect(document.activeElement).toBe(field("org"));
      await act(async () => field(next).focus());
      await act(async () => answerCreate(status, body));
      expect(document.activeElement).toBe(field(next));
    }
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
