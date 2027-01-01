// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { NextRequest } from "next/server";
import { PATCH } from "@/app/api/orgs/[id]/route";
import { LateNotices } from "@/components/late-notices";
import { TooltipProvider } from "@/components/ui/tooltip";
import { db } from "@/lib/db/client";
import { createContact } from "@/lib/db/queries/contacts";
import { createOrg, getOrgDTO, updateOrg, type OrgUpdateInput } from "@/lib/db/queries/orgs";
import { orgs } from "@/lib/db/schema";
import { setOrgArchived } from "@/lib/orgs/archive";
import { mergeOrgs } from "@/lib/orgs/dedupe/merge";
import { resetCoreTables } from "@/test/db";
import { opensList } from "@/test/opens-list";

const router = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/",
  notFound: () => { throw new Error("not found"); },
}));
const { default: OrganizationDetailPage } = await import("./page");

describe("the form for editing a company while others store something for it (#938)", () => {
  let container: HTMLDivElement;
  let root: Root;
  let id: string;
  let sent: Record<string, unknown>[];
  /** What stands between the form and the route, if anything does. */
  let answer: (save: () => Promise<Response>) => Promise<Response>;
  let isThere: boolean;

  const SAYS = "it isn't known whether the changes were saved";
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  const load = async () => {
    const page = (await OrganizationDetailPage({ params: Promise.resolve({ id }) })) as ReactElement;
    await act(async () => { root.render(createElement(TooltipProvider, null, createElement(LateNotices), page)); await settle(); });
  };
  const dialog = () => document.querySelector('[role="dialog"]');
  const press = (label: string, at = 0) => act(async () => {
    const scope = dialog() ?? document;
    [...scope.querySelectorAll("button")].filter((one) => one.textContent?.trim() === label)[at]!.click();
    await settle();
  });
  const field = (name: string) => document.getElementById(`edit-company-${name}`) as HTMLInputElement;
  const type = (name: string, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field(name)), "value")!.set!.call(field(name), value);
    field(name).dispatchEvent(new Event("input", { bubbles: true }));
  });
  const choose = async (name: string, label: string) => {
    await act(async () => { field(name).click(); await settle(); });
    await act(async () => { [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((one) => one.textContent === label)!.click(); await settle(); });
  };
  const noteOf = (name: string) => document.getElementById(`edit-company-${name}-stored`)?.textContent;
  const alert = () => dialog()?.querySelector('[role="alert"]')?.textContent;
  const agent = (patch: OrgUpdateInput) =>
    updateOrg(id, patch, { source: "agent", tag: "agent:update_org", evidenceUrl: "https://alder.example/about" });
  const stored = () => getOrgDTO(id)!;
  const open = async () => { await load(); await press("Edit"); };
  /** Saves, and the save is stored but gets no answer. */
  const saveUnanswered = async () => {
    answer = async (save) => { await save(); throw new TypeError("Failed to fetch"); };
    await press("Save changes");
    answer = (save) => save();
  };
  /** Presses Save changes. The returned function lets the save fail, after it was stored or not. */
  const saveHeld = async (isStored = true) => {
    let fail = () => {};
    answer = async (save) => { if (isStored) await save(); await new Promise<void>((resolve) => { fail = resolve; }); throw new TypeError("Failed to fetch"); };
    await press("Save changes");
    answer = (save) => save();
    return () => act(async () => { fail(); await settle(); });
  };
  const isLocked = () => field("name").closest("fieldset")!.disabled;
  const notice = () => container.querySelector('[data-slot="late-notice"]')?.textContent;
  /** Holds back the next answer until the returned function is called. */
  const holdAnswer = () => {
    let go = () => {};
    answer = async (save) => { const response = await save(); await new Promise<void>((resolve) => { go = resolve; }); return response; };
    return () => act(async () => { go(); await settle(); });
  };

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    resetCoreTables();
    router.refresh.mockReset();
    id = createOrg({ name: "Alder Studio", description: "Films", tags: ["film", "north"] }).id;
    sent = [];
    answer = (save) => save();
    isThere = true;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/health" && !isThere) throw new TypeError("Failed to fetch");
      if (url !== `/api/orgs/${id}` || init?.method !== "PATCH") return Response.json({ data: [] });
      const { signal, ...request } = init;
      sent.push(JSON.parse(request.body as string) as Record<string, unknown>);
      const dropped = new Promise<never>((_resolve, reject) => { signal!.addEventListener("abort", () => reject(signal!.reason)); });
      return Promise.race([dropped, answer(() => PATCH(new NextRequest(`http://localhost${url}`, request as never), { params: Promise.resolve({ id }) }))]);
    }));
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  });
  afterEach(() => {
    // The notices are kept outside the page.
    for (let one; (one = container.querySelector<HTMLElement>('[data-slot="late-notice"] button')); ) act(() => one!.click());
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("saves only what the person changed, and leaves what an agent stored meanwhile, with its page", async () => {
    await open();
    agent({ industry: "Film production", website: "https://alder.example" });
    await type("description", "Films and series");
    await press("Save changes");
    expect(dialog()).toBeNull();
    expect(stored()).toMatchObject({ description: "Films and series", industry: "Film production", website: "https://alder.example/" });
    expect(Object.keys(sent[0]!).sort()).toEqual(["description", "openedWith", "updatedVia"]);
    expect(stored().fieldProvenance).toMatchObject({
      description: { source: "manual" },
      industry: { source: "agent", evidenceUrl: "https://alder.example/about" },
    });
    expect(container.textContent).toContain("Film production");
  });

  it("leaves the marks of the other fields as they are, also of one that was entered by hand", async () => {
    updateOrg(id, { location: "Oslo" }, { source: "manual", tag: "manual:update_org" });
    agent({ industry: "Film" });
    const before = stored().fieldProvenance;
    await open();
    await type("description", "Films and series");
    await press("Save changes");
    const { location, industry, description } = stored().fieldProvenance;
    expect([location, industry]).toEqual([before.location, before.industry]);
    expect([location!.source, industry!.source, description!.source]).toEqual(["manual", "agent", "manual"]);
  });

  it("sends nothing when nothing was changed, also after a change was taken back", async () => {
    agent({ domain: "alder.example" });
    await open();
    await type("domain", "https://www.alder.example/team");
    await type("industry", "Film");
    await type("industry", "");
    await type("name", "Alder Studio ");
    await press("Save changes");
    expect([dialog(), sent]).toEqual([null, []]);
  });

  it("saves the rest when a stored value that nobody touched wouldn't be accepted", async () => {
    updateOrg(id, { avatarUrl: "logo.png", location: " Oslo ", tags: [" film "] }, { source: "import", tag: "import:csv" });
    db.update(orgs).set({ tags: '[" film "]' }).run();
    await open();
    await type("industry", "Film");
    await press("Save changes");
    expect(stored()).toMatchObject({ industry: "Film", avatarUrl: "logo.png", location: " Oslo ", tags: [" film "] });
  });

  it("shows both values of a field that was changed in both places, and saving again replaces the stored one", async () => {
    await open();
    agent({ industry: "Film production" });
    await type("industry", "Cinema");
    await type("location", "Oslo");
    await press("Save changes");
    expect(stored()).toMatchObject({ industry: "Film production", location: null });
    expect([field("industry").value, field("location").value]).toEqual(["Cinema", "Oslo"]);
    expect(alert()).toContain("Nothing was saved");
    expect(alert()).toContain("Industry");
    expect(noteOf("industry")).toContain("Film production");
    expect(field("industry").getAttribute("aria-describedby")).toBe("edit-company-industry-stored");
    expect(noteOf("location")).toBeUndefined();
    await press("Save changes");
    expect(dialog()).toBeNull();
    expect(stored()).toMatchObject({ industry: "Cinema", location: "Oslo" });
  });

  it("shows both stored values when a second field turns out to be changed elsewhere", async () => {
    await open();
    agent({ industry: "Film production" });
    await type("industry", "Cinema");
    await type("location", "Oslo");
    await press("Save changes");
    agent({ location: "Bergen" });
    await press("Save changes");
    expect([noteOf("industry"), noteOf("location")]).toEqual([expect.stringContaining("Film production"), expect.stringContaining("Bergen")]);
    await press("Save changes");
    expect(stored()).toMatchObject({ industry: "Cinema", location: "Oslo" });
  });

  it("takes the stored value when the person chooses it, and still saves the others", async () => {
    await open();
    agent({ industry: "Film production" });
    await type("industry", "Cinema");
    await type("location", "Oslo");
    await press("Save changes");
    await press("Use the stored value");
    expect([field("industry").value, noteOf("industry"), document.activeElement]).toEqual(["Film production", undefined, field("industry")]);
    await press("Save changes");
    expect(stored()).toMatchObject({ industry: "Film production", location: "Oslo" });
    expect(stored().fieldProvenance.industry!.source).toBe("agent");
  });

  it("asks again when the field was changed once more, and says when it is empty now", async () => {
    agent({ industry: "Film" });
    await open();
    await type("industry", "Cinema");
    agent({ industry: "Film production" });
    await press("Save changes");
    agent({ industry: null });
    await press("Save changes");
    expect(noteOf("industry")).toContain("Stored now: nothing");
    expect(stored().industry).toBeNull();
    await press("Save changes");
    expect(stored().industry).toBe("Cinema");
  });

  it("doesn't ask when the same value was stored meanwhile, also in another spelling of the address", async () => {
    await open();
    agent({ domain: "alder.example", industry: "Film" });
    await type("domain", "https://www.Alder.example/team");
    await type("industry", " Film ");
    await press("Save changes");
    expect([dialog(), stored().domain]).toEqual([null, "alder.example"]);
  });

  it("keeps a tag that came meanwhile, and takes out the one that the person took out", async () => {
    await open();
    agent({ tags: ["film", "north", "partner"] });
    await type("tags", "film, series");
    await press("Save changes");
    expect(stored().tags).toEqual(["film", "series", "partner"]);
  });

  it("doesn't bring back a tag that was taken out elsewhere", async () => {
    await open();
    agent({ tags: ["north"] });
    await type("tags", "film, north, series");
    await press("Save changes");
    expect(stored().tags).toEqual(["north", "series"]);
  });

  it("keeps a stored tag with a comma in it whole", async () => {
    agent({ tags: ["film, series", "north"] });
    await open();
    await type("tags", "film, series, south");
    await press("Save changes");
    expect(stored().tags).toEqual(["film, series", "south"]);
    await open();
    await type("tags", "film, south");
    await press("Save changes");
    expect(stored().tags.toSorted()).toEqual(["film", "south"]);
  });

  it.each([
    [["a, b", "a"], "a, b", ["a, b"]],
    [["a, b"], "a, b, a", ["a, b", "a"]],
    [["a, b"], "b, a", ["b", "a"]],
    [["a, b", "a", "b"], "a, b, a, b, c", ["a, b", "a", "b", "c"]],
    [["a", "b", "a, b"], "a, b, a, b, c", ["a, b", "a", "b", "c"]],
  ])("tells a tag from the same words in one with a comma: %j as %j", async (before, text, after) => {
    agent({ tags: before });
    await open();
    await type("tags", text);
    await press("Save changes");
    expect(stored().tags).toEqual(after);
  });

  it("says that the company was merged into another one, and keeps what was typed", async () => {
    await open();
    const kept = createOrg({ name: "Alder Group" }).id;
    mergeOrgs({ primaryOrgId: kept, secondaryOrgIds: [id], options: { force: true } });
    await type("industry", "Film");
    await press("Save changes");
    expect(alert()).toContain("merged into Alder Group");
    expect(dialog()!.querySelector("a")!.getAttribute("href")).toBe(`/dashboard/organizations/${kept}`);
    expect([field("industry").value, stored().industry]).toEqual(["Film", null]);
    answer = async () => { throw new TypeError("Failed to fetch"); };
    await press("Save changes");
    expect(dialog()!.querySelector("a")).toBeNull();
  });

  it("says when Signals doesn't answer, and a save that arrived all the same isn't a change by somebody else", async () => {
    await open();
    await type("industry", "Film");
    await saveUnanswered();
    expect([alert(), field("industry").value]).toEqual(["Signals did not answer, so it isn't known whether the changes were saved. Check that it is running and save again.", "Film"]);
    await press("Save changes");
    expect([dialog(), stored().industry]).toEqual([null, "Film"]);
  });

  it.each([["", null], ["Cinema", "Cinema"]])("stores what the form shows after a save without an answer: %j", async (text, expected) => {
    await open();
    await type("industry", "Film");
    await saveUnanswered();
    await type("industry", text);
    await press("Save changes");
    expect([dialog(), stored().industry]).toEqual([null, expected]);
  });

  it.each([
    ["one put back", "film", "film, north", ["film", "north"]],
    ["one corrected", "film, north, wrong", "film, north, right", ["film", "north", "right"]],
  ])("stores the tags that the form shows after a save without an answer: %s", async (_what, first, second, expected) => {
    await open();
    await type("tags", first);
    await saveUnanswered();
    agent({ tags: [...stored().tags, "partner"] });
    await type("tags", second);
    await press("Save changes");
    expect([dialog(), stored().tags]).toEqual([null, [...expected, "partner"]]);
  });

  it("still asks when somebody else changed the field after a save without an answer", async () => {
    await open();
    await type("industry", "Film");
    await saveUnanswered();
    agent({ industry: "Film production" });
    await type("industry", "");
    await press("Save changes");
    expect([noteOf("industry"), stored().industry]).toEqual([expect.stringContaining("Film production"), "Film production"]);
    await press("Use the stored value");
    await press("Save changes");
    expect([dialog(), stored().industry, sent.length]).toEqual([null, "Film production", 2]);
  });

  describe("a form that is opened again after a save without an answer", () => {
    it.each([["the form is closed after it", false], ["the form was closed before it", true]])("has what was typed, and saving again stores it: %s", async (_what, isClosedFirst) => {
      agent({ industry: "Tea", description: "Films" });
      await open();
      await type("industry", "Zinc");
      await type("tags", "film");
      await type("description", "Films and series");
      const fail = await saveHeld();
      if (isClosedFirst) await press("Cancel");
      await fail();
      if (!isClosedFirst) await press("Cancel");
      await press("Edit");
      expect([field("industry").value, field("tags").value, field("description").value]).toEqual(["Zinc", "film", "Films and series"]);
      expect(alert()).toContain(SAYS);
      // Nothing is lost when the person closes it.
      await press("Cancel");
      await press("Edit");
      expect([field("industry").value, sent.length]).toEqual(["Zinc", 1]);
      await press("Save changes");
      expect([dialog(), sent.length, stored()]).toMatchObject([null, 2, { industry: "Zinc", tags: ["film"], description: "Films and series" }]);
      await press("Edit");
      expect(alert()).toBeUndefined();
      await press("Save changes");
      expect([dialog(), sent.length]).toEqual([null, 2]);
    });

    it.each([["arrived", true], ["never arrived", false]])("stores another change with it when the save %s", async (_what, isStored) => {
      agent({ industry: "Tea", avatarUrl: "https://alder.example/logo.png" });
      db.update(orgs).set({ avatarUrl: "logo.png" }).run();
      await open();
      await type("industry", "Zinc");
      await type("logo", "https://alder.example/new.png");
      const fail = await saveHeld(isStored);
      await fail();
      await press("Cancel");
      await press("Edit");
      await type("location", "Oslo");
      await press("Save changes");
      expect(Object.keys(sent[1]!).sort()).toEqual(["avatarUrl", "industry", "location", "openedWith", "updatedVia"]);
      expect([dialog(), stored()]).toMatchObject([null, { industry: "Zinc", location: "Oslo", avatarUrl: "https://alder.example/new.png" }]);
    });

    it("asks when somebody else stored another value since", async () => {
      agent({ industry: "Tea" });
      await open();
      await type("industry", "Zinc");
      await saveUnanswered();
      await press("Cancel");
      agent({ industry: "Film" });
      await press("Edit");
      await type("location", "Oslo");
      await press("Save changes");
      expect([noteOf("industry"), field("industry").value, stored().industry]).toEqual([expect.stringContaining("Film"), "Zinc", "Film"]);
      expect(alert()).toContain("This time nothing was saved.");
      await press("Use the stored value");
      await press("Save changes");
      expect(stored()).toMatchObject({ industry: "Film", location: "Oslo" });
    });

    it("has it also when the page was read again while the save was under way, and not when that was after the failure", async () => {
      agent({ industry: "Tea" });
      await open();
      await type("industry", "Zinc");
      const fail = await saveHeld(false);
      await load();
      await fail();
      await press("Cancel");
      await press("Edit");
      expect([field("industry").value, alert()]).toEqual(["Zinc", expect.stringContaining(SAYS)]);
      await press("Cancel");
      await load();
      await press("Edit");
      expect([field("industry").value, alert()]).toEqual(["Tea", undefined]);
    });

    it("asks about a value of somebody else that the page showed before the failure", async () => {
      agent({ industry: "Tea" });
      await open();
      await type("industry", "Zinc");
      const fail = await saveHeld(false);
      await press("Cancel");
      agent({ industry: "Film" });
      await load();
      await fail();
      await press("Edit");
      await press("Save changes");
      expect([noteOf("industry"), field("industry").value, stored().industry]).toEqual([expect.stringContaining("Film"), "Zinc", "Film"]);
    });

    it.each([["arrived", true], ["never arrived", false]])("keeps a tag of somebody else that the page showed before the failure, when the save %s", async (_what, isStored) => {
      agent({ tags: ["film, series", "north"] });
      await open();
      await type("tags", "film, series, north, mine");
      const fail = await saveHeld(isStored);
      agent({ tags: [...stored().tags, "partner"] });
      await press("Cancel");
      await load();
      await press("Edit");
      await fail();
      expect(field("tags").value).toBe("film, series, north, mine");
      await type("location", "Oslo");
      await press("Save changes");
      expect([dialog(), stored().tags.toSorted()]).toEqual([null, ["film, series", "mine", "north", "partner"]]);
    });

    it("doesn't bring back a tag with a comma that somebody else took out before the failure", async () => {
      agent({ tags: ["film, series", "north"] });
      await open();
      await type("tags", "film, series, north, mine");
      const fail = await saveHeld(false);
      agent({ tags: ["north"] });
      await press("Cancel");
      await load();
      await fail();
      await press("Edit");
      await press("Save changes");
      expect([dialog(), stored().tags]).toEqual([null, ["north", "mine"]]);
    });

  });

  it("has the fields of two saves in a row without an answer, and says so after a refusal", async () => {
    await open();
    await type("industry", "Zinc");
    await saveUnanswered();
    await type("location", "Oslo");
    await saveUnanswered();
    await press("Cancel");
    await press("Edit");
    expect([field("industry").value, field("location").value, alert()]).toEqual(["Zinc", "Oslo", expect.stringContaining(SAYS)]);
    await type("tags", Array.from({ length: 51 }, (_one, at) => `tag ${at}`).join(", "));
    await press("Save changes");
    expect(alert()).toMatch(/^Tags can be added up to 50.* This time nothing was saved\.$/);
    expect(stored()).toMatchObject({ industry: "Zinc", location: "Oslo", tags: ["film", "north"] });
  });

  describe("while a save is under way", () => {
    it("the form is locked, and the same one when it is closed and opened", async () => {
      await open();
      await type("industry", "Zinc");
      const go = holdAnswer();
      await press("Save changes");
      expect([isLocked(), dialog()!.querySelector('[role="status"]')!.textContent]).toEqual([true, "Saving the changes"]);
      await press("Saving…");
      await press("Cancel");
      expect(dialog()).toBeNull();
      // The page can be read again meanwhile.
      db.update(orgs).set({ updatedAt: stored().updatedAt + 60 }).run();
      await load();
      await press("Edit");
      expect([isLocked(), field("industry").value, dialog()!.textContent!.includes("Saving…"), sent.length]).toEqual([true, "Zinc", true, 1]);
      await go();
      expect([dialog(), container.textContent!.includes("Zinc")]).toEqual([null, true]);
      await press("Edit");
      expect([isLocked(), field("industry").value, alert()]).toEqual([false, "Zinc", undefined]);
    });

    it("the focus stays where it is, and what was typed stays when no answer comes", async () => {
      await open();
      await type("industry", "Zinc");
      const button = [...dialog()!.querySelectorAll("button")].find((one) => one.textContent === "Save changes")!;
      button.focus();
      const fail = await saveHeld(false);
      expect([document.activeElement === button, button.disabled, button.getAttribute("aria-disabled")]).toEqual([true, false, "true"]);
      await press("Cancel");
      await press("Edit");
      const focused = document.activeElement;
      expect(dialog()!.contains(focused)).toBe(true);
      await fail();
      expect([document.activeElement === focused, isLocked(), field("industry").value, notice()]).toEqual([true, false, "Zinc", undefined]);
      expect(alert()).toContain(SAYS);
      await type("industry", "");
      await press("Save changes");
      expect([dialog(), stored().industry]).toEqual([null, null]);
    });

    it.each([["is refused", true], ["gets no answer", false]])("no choice opens its list until the save %s", async (_what, isRefused) => {
      const choices = ["type", "size", "stage", "owner"];
      const findOpening = async () => {
        const opening: string[] = [];
        for (const name of choices) if (await opensList(field(name))) opening.push(name);
        return opening;
      };
      const shown = () => choices.map((name) => field(name).textContent);
      await open();
      await choose("size", "51-200 employees");
      if (isRefused) agent({ industry: "Film production" });
      await type("industry", "Film");
      const before = shown();
      const end = isRefused ? holdAnswer() : await saveHeld();
      if (isRefused) await press("Save changes");
      expect([isLocked(), await findOpening(), shown()]).toEqual([true, [], before]);
      await end();
      expect([isLocked(), await findOpening(), shown()]).toEqual([false, choices, before]);
    });

    it("the wait ends after 30 seconds, and an answer after that changes nothing", async () => {
      const end = new AbortController();
      const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(end.signal);
      await open();
      await type("industry", "Zinc");
      const go = holdAnswer();
      await press("Save changes");
      expect(timeout.mock.calls).toEqual([[30_000]]);
      await act(async () => { end.abort(); await settle(); });
      timeout.mockRestore();
      expect([isLocked(), alert()]).toEqual([false, expect.stringContaining(SAYS)]);
      await type("industry", "Tin");
      await go();
      expect([isLocked(), field("industry").value]).toEqual([false, "Tin"]);
      answer = (save) => save();
      await press("Save changes");
      expect([dialog(), stored().industry]).toEqual([null, "Tin"]);
    });

    it.each([["is refused", true, /Changes to Alder Studio:.*Industry/], ["gets no answer", false, /Changes to Alder Studio:.*it isn't known/]])("the page says so when the save of a closed form %s", async (_what, isRefused, says) => {
      await open();
      if (isRefused) agent({ industry: "Film production" });
      await type("industry", "Film");
      const end = isRefused ? holdAnswer() : null;
      const fail = isRefused ? null : await saveHeld();
      if (isRefused) await press("Save changes");
      await press("Cancel");
      await (end ?? fail)!();
      expect([notice(), router.refresh.mock.calls.length]).toEqual([expect.stringMatching(says), isRefused ? 1 : 0]);
      await press("Edit");
      expect(isLocked()).toBe(false);
    });

    it.each([["is answered", true, true], ["gets no answer", false, true], ["gets none because Signals is gone, which would leave a page of the browser", false, false]])("another page and back leaves no locked form, and the page is read again, but not without Signals: the save %s", async (_what, isAnswered, isRunning) => {
      await open();
      await type("industry", "Zinc");
      const end = isAnswered ? holdAnswer() : null;
      const fail = isAnswered ? null : await saveHeld();
      if (isAnswered) await press("Save changes");
      await act(async () => { root.render(createElement(LateNotices)); await settle(); });
      await load();
      expect(container.textContent).toContain("Zinc");
      await press("Edit");
      expect([isLocked(), field("industry").value]).toEqual([false, "Zinc"]);
      await type("location", "Oslo");
      expect(router.refresh).not.toHaveBeenCalled();
      isThere = isRunning;
      await (end ?? fail)!();
      expect([field("location").value, router.refresh.mock.calls.length]).toEqual(["Oslo", isRunning ? 1 : 0]);
    });

    it.each([["a newer company than the answer", true], ["an older one of the same second", false]])("the page is read again after it, because it can have got %s", async (_what, isNewer) => {
      await open();
      await type("industry", "Zinc");
      let go: () => Promise<void>;
      if (isNewer) {
        go = holdAnswer();
        await press("Save changes");
        await press("Cancel");
        db.update(orgs).set({ location: "Oslo", updatedAt: stored().updatedAt + 60 }).run();
        await load();
        await press("Edit");
      } else {
        await load();
        go = holdAnswer();
        await press("Save changes");
      }
      await go();
      expect([dialog(), router.refresh.mock.calls.length]).toEqual([null, 1]);
      // What the refresh brings.
      await load();
      expect([container.textContent!.includes("Zinc"), container.textContent!.includes("Oslo")]).toEqual([true, isNewer]);
    });
  });

  it("a form on a page that was read again takes what the page shows for the stored value", async () => {
    await open();
    await type("industry", "Zinc");
    answer = async () => { throw new TypeError("Failed to fetch"); };
    await press("Save changes");
    answer = (save) => save();
    await press("Cancel");
    await load();
    await press("Edit");
    agent({ industry: "Film" });
    await type("location", "Oslo");
    await press("Save changes");
    expect([dialog(), stored().industry, stored().location]).toEqual([null, "Film", "Oslo"]);
  });

  it("shows on the page the stored value that the person took", async () => {
    agent({ industry: "Tea" });
    await open();
    agent({ industry: "Coffee" });
    await type("industry", "Juice");
    await press("Save changes");
    expect(router.refresh).toHaveBeenCalledTimes(1);
    await load();
    expect(field("industry").value).toBe("Juice");
    await press("Use the stored value");
    expect(alert()).toBeUndefined();
    await press("Save changes");
    expect([dialog(), container.textContent!.includes("Coffee"), container.textContent!.includes("Tea")]).toEqual([null, true, false]);
  });

  it("doesn't ask when two texts differ only in their line ends", async () => {
    await open();
    agent({ description: "One\r\nTwo" });
    await type("description", "One\nTwo");
    await press("Save changes");
    expect(dialog()).toBeNull();
  });

  it("still shows the stored value after a refusal for another reason", async () => {
    await open();
    agent({ industry: "Coffee" });
    await type("industry", "Juice");
    await press("Save changes");
    await type("name", "n".repeat(241));
    await press("Save changes");
    expect([noteOf("industry"), stored().industry]).toEqual([expect.stringContaining("Coffee"), "Coffee"]);
  });

  it("shows what is stored in a choice as the choice says it, and the owner by name", async () => {
    const owner = createContact({ name: "Ida Reed", isSelf: true }).id;
    await open();
    agent({ companySize: "11-50", accountStage: "customer", ownerContactId: owner });
    await choose("size", "51-200 employees");
    await choose("stage", "Prospect");
    await type("industry", "Film");
    await press("Save changes");
    expect([noteOf("size"), noteOf("stage"), noteOf("owner")]).toEqual([
      expect.stringContaining("Stored now: 11-50 employees"), expect.stringContaining("Stored now: Customer"), undefined,
    ]);
    await press("Use the stored value");
    await press("Save changes");
    expect(stored()).toMatchObject({ companySize: "11-50", accountStage: "prospect", ownerContactId: owner, industry: "Film" });
    await press("Edit");
    agent({ ownerContactId: null });
    agent({ companySize: null });
    await choose("owner", "Unassigned");
    await choose("size", "1-10 employees");
    await press("Save changes");
    expect([noteOf("owner"), noteOf("size")]).toEqual([undefined, expect.stringContaining("Stored now: nothing")]);
  });

  it("names the owner who was set meanwhile", async () => {
    agent({ ownerContactId: createContact({ name: "Ida Reed", isSelf: true }).id });
    await open();
    agent({ ownerContactId: createContact({ name: "Ola Moe", isSelf: true }).id });
    await choose("owner", "Unassigned");
    await press("Save changes");
    expect(noteOf("owner")).toContain("Stored now: Ola Moe");
    agent({ industry: "Coffee" });
    await type("industry", "Juice");
    await press("Save changes");
    expect([noteOf("owner"), noteOf("industry")]).toEqual([expect.stringContaining("Stored now: Ola Moe"), expect.stringContaining("Coffee")]);
  });

  it("two windows with the same form follow the same rules", async () => {
    await open();
    // The other window sends what its own form was opened with.
    await PATCH(new NextRequest(`http://localhost/api/orgs/${id}`, {
      method: "PATCH", body: JSON.stringify({ location: "Bergen", tags: ["film", "north", "west"], openedWith: { location: [null], tags: [["film", "north"]] }, updatedVia: "manual" }),
    }), { params: Promise.resolve({ id }) });
    await type("location", "Oslo");
    await type("tags", "north");
    await press("Save changes");
    expect([noteOf("location"), stored().tags]).toEqual([expect.stringContaining("Bergen"), ["film", "north", "west"]]);
    await press("Save changes");
    expect(stored()).toMatchObject({ location: "Oslo", tags: ["north", "west"] });
  });

  it("keeps what is typed when the company was archived while the form opened", async () => {
    await open();
    await type("industry", "Film");
    setOrgArchived(id, { archived: true, showPrivate: true }, { source: "agent:test" });
    await load();
    expect(field("industry").value).toBe("Film");
    await press("Save changes");
    expect(stored().industry).toBe("Film");
  });

  it.each([502, 503, 504, 200])("takes an answer %i that Signals didn't give for none, not for a refusal", async (status) => {
    await open();
    await type("industry", "Film");
    answer = async (save) => { await save(); return new Response("{\"id\":", { status }); };
    await press("Save changes");
    expect(alert()).toContain("it isn't known whether the changes were saved");
    answer = (save) => save();
    await type("industry", "Cinema");
    await press("Save changes");
    expect([dialog(), stored().industry]).toEqual([null, "Cinema"]);
  });

  it.each([
    ["the website", { website: "https://alder.example" }, "website", "HTTPS://Alder.example/"],
    ["the name", { name: "Alder Studio" }, "name", "Alder  Studio"],
    ["a tag that is there already", { tags: ["film", "north"] }, "tags", "film, north, film"],
    ["the line ends", { description: "One\r\nTwo" }, "description", "One\nTwo"],
  ])("sends nothing for the same value in another spelling: %s", async (_what, before, name, text) => {
    agent(before);
    await open();
    await type(name, `${text} x`);
    await type(name, text);
    await press("Save changes");
    expect([dialog(), sent]).toEqual([null, []]);
  });

  it("names the company that is left after two merges in a row", async () => {
    await open();
    const [second, last] = [createOrg({ name: "Alder Group" }).id, createOrg({ name: "Birch Group" }).id];
    mergeOrgs({ primaryOrgId: second, secondaryOrgIds: [id], options: { force: true } });
    mergeOrgs({ primaryOrgId: last, secondaryOrgIds: [second], options: { force: true } });
    await type("industry", "Film");
    await press("Save changes");
    expect([alert(), dialog()!.querySelector("a")!.getAttribute("href")]).toEqual([expect.stringContaining("merged into Birch Group"), `/dashboard/organizations/${last}`]);
  });

  describe("on the page of a company", () => {
    /** The buttons that open the form. */
    const edits = () => [...container.querySelectorAll("button")].filter((one) => /^(Edit|Add .*|Fill in the basics)$/.test(one.textContent!.trim())).length;
    const merge = (from: string, name: string) => {
      const into = createOrg({ name }).id;
      mergeOrgs({ primaryOrgId: into, secondaryOrgIds: [from], options: { force: true } });
      return into;
    };
    const linkTo = (label: string) => [...container.querySelectorAll("a")].find((one) => one.textContent === label)?.getAttribute("href");

    it("that somebody archived, there is Edit", async () => {
      setOrgArchived(id, { archived: true, showPrivate: true }, { source: "agent:test" });
      await load();
      expect([edits(), container.textContent!.includes("merged into")]).toEqual([8, false]);
    });

    it("that was merged, there is no Edit, but the company that was kept, also after two merges", async () => {
      const second = merge(id, "Alder Group");
      await load();
      expect([edits(), linkTo("Alder Group")]).toEqual([0, `/dashboard/organizations/${second}`]);
      expect(container.textContent).toContain("This company was merged into Alder Group.");
      const last = merge(second, "Birch Group");
      await load();
      expect(linkTo("Birch Group")).toBe(`/dashboard/organizations/${last}`);
    });

    it("that was merged into one that can't be found, there is no name, also not in a form that was open", async () => {
      await open();
      db.update(orgs).set({ metadata: '{"archived":1,"mergedIntoOrgId":"gone"}' }).run();
      await type("industry", "Film");
      await press("Save changes");
      expect(alert()).toBe("This company was merged into another one. Nothing was saved.");
      await press("Cancel");
      await load();
      expect([edits(), container.textContent!.includes("This company was merged into another one."), container.querySelector('a[href$="/gone"]')]).toEqual([0, true, null]);
    });
  });

  it("shows what was saved also when the clock was set back since the last change", async () => {
    db.update(orgs).set({ updatedAt: Math.floor(Date.now() / 1000) + 9_000 }).run();
    await open();
    await type("industry", "Zinc");
    await press("Save changes");
    expect([stored().industry, container.textContent!.includes("Zinc")]).toEqual(["Zinc", true]);
  });

  it("names the field of each stored value for a screen reader, and lists the stored owner", async () => {
    agent({ ownerContactId: createContact({ name: "Ida Reed", isSelf: true }).id });
    await open();
    agent({ industry: "Coffee", ownerContactId: createContact({ name: "Ola Moe", isSelf: true }).id });
    await type("industry", "Juice");
    await choose("owner", "Unassigned");
    await press("Save changes");
    expect([...dialog()!.querySelectorAll("button[aria-label]")].map((one) => one.getAttribute("aria-label"))).toEqual(["Use the stored value for Industry", "Use the stored value for Owner"]);
    expect([field("industry"), field("owner"), field("name")].map((one) => one.getAttribute("aria-invalid"))).toEqual(["true", "true", null]);
    await press("Use the stored value", 1);
    expect(field("owner").textContent).toBe("Ola Moe");
  });

  it("adds no tag above 50 after a save that never arrived", async () => {
    const tags = Array.from({ length: 50 }, (_one, at) => `tag ${at}`);
    agent({ tags });
    await open();
    await type("tags", [...tags, "new"].join(", "));
    answer = async () => { throw new TypeError("Failed to fetch"); };
    await press("Save changes");
    answer = (save) => save();
    await press("Save changes");
    expect([alert(), stored().tags]).toEqual([expect.stringContaining("Tags can be added up to 50"), tags]);
  });

  it("takes out a tag when there are more than 50, and names Tags when one is added", async () => {
    const tags = Array.from({ length: 60 }, (_one, at) => `tag ${at}`);
    agent({ tags });
    await open();
    await type("tags", [...tags, "new"].join(", "));
    await press("Save changes");
    expect([alert(), stored().tags.length]).toEqual(["Tags can be added up to 50, and this form has 61. Nothing was saved.", 60]);
    await type("tags", tags.slice(1).join(", "));
    await press("Save changes");
    expect([dialog(), stored().tags]).toEqual([null, tags.slice(1)]);
  });

  it("stores the tags of two forms that are more than 50 together", async () => {
    const list = (word: string, count: number) => Array.from({ length: count }, (_one, at) => `${word} ${at}`);
    agent({ tags: list("old", 40) });
    await open();
    agent({ tags: [...list("old", 40), ...list("other", 10)] });
    await type("tags", [...list("old", 40), ...list("mine", 10)].join(", "));
    await press("Save changes");
    expect([dialog(), stored().tags.length]).toEqual([null, 60]);
  });

  it("the notice of a save without an answer goes when its own fields are stored later, not with others", async () => {
    await open();
    await type("industry", "Film");
    const fail = await saveHeld(false);
    await press("Cancel");
    await fail();
    // The page that is read again has nothing more of that save.
    await open();
    await type("description", "Films and series");
    await press("Save changes");
    expect([stored().description, notice()]).toEqual(["Films and series", expect.stringContaining(SAYS)]);
    await press("Edit");
    await type("industry", "Film");
    await press("Save changes");
    expect([stored().industry, notice()]).toEqual(["Film", undefined]);
  });

  it("reads the page again after the refusal for a merged company", async () => {
    await open();
    mergeOrgs({ primaryOrgId: createOrg({ name: "Alder Group" }).id, secondaryOrgIds: [id], options: { force: true } });
    await type("industry", "Film");
    await press("Save changes");
    expect(router.refresh).toHaveBeenCalledTimes(1);
  });

  it("ends the question about a field when the next save gets no answer, and the message while it saves", async () => {
    await open();
    agent({ industry: "Cinema" });
    await type("industry", "Film");
    await press("Save changes");
    expect([noteOf("industry"), alert()]).toEqual([expect.stringContaining("Cinema"), expect.stringContaining("Nothing was saved")]);
    const fail = await saveHeld(false);
    expect(alert()).toBeUndefined();
    await fail();
    expect([noteOf("industry"), alert()]).toEqual([undefined, expect.stringContaining(SAYS)]);
  });

  it("puts back two fields that were both taken back after a save without an answer", async () => {
    await open();
    await type("industry", "Film");
    await type("location", "Oslo");
    await saveUnanswered();
    await type("industry", "");
    await type("location", "");
    await press("Save changes");
    expect([dialog(), stored().industry, stored().location]).toEqual([null, null, null]);
  });
});
