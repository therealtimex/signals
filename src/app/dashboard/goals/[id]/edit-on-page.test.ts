// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/goals/route";
import { PUT } from "@/app/api/goals/[id]/route";
import { LateNotices } from "@/components/late-notices";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { db } from "@/lib/db/client";
import { createGoal, deleteGoal, getGoal, listGoalProgress, updateGoal } from "@/lib/db/queries/goals";
import { goals } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";
import { opensList } from "@/test/opens-list";

const router = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  useSearchParams: () => new URLSearchParams(),
  notFound: () => { throw new Error("not found"); },
}));
vi.mock("@/components/charts/area-chart-card", () => ({ AreaChartCard: () => null }));
const { default: GoalDetailPage } = await import("./page");
const { default: GoalsPage } = await import("../page");

/** `Number` rounds each of these to a whole number. */
const ROUNDED = ["1.0000000000000001", "4503599627370496.5", "999999999999999.99"];
const day = (text: string, hour = 0) => Date.parse(`${text}T00:00:00Z`) / 1000 + hour * 3600;
const SAYS = "Signals did not answer, so it isn't known whether";

let container: HTMLDivElement;
let root: Root;
let id: string;
let sent: Record<string, unknown>[];
/** What stands between the page and the route, if anything does. */
let answer: (save: () => Promise<Response>) => Promise<Response>;
let isThere: boolean;
/** Whether Signals takes every request and answers none. */
let isHung: boolean;

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const show = async (page: ReactElement) => act(async () => { root.render(createElement("div", null, createElement(LateNotices), page)); await settle(); });
const load = async () => show((await GoalDetailPage({ params: Promise.resolve({ id }) })) as ReactElement);
const loadList = async () => show((await GoalsPage({ searchParams: Promise.resolve({}) })) as ReactElement);
const leave = () => show(createElement("p", null, "Another page"));
const dialog = () => document.querySelector('[role="dialog"]');
const button = (label: string) => [...(dialog() ?? container).querySelectorAll("button")].find((one) => one.textContent?.trim() === label)!;
const press = (label: string) => act(async () => { button(label).click(); await settle(); });
const field = (name: string) => document.getElementById(name) as HTMLInputElement;
const typeIn = (input: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});
const type = (name: string, value: string) => typeIn(field(name), value);
const choose = async (name: string, label: string) => {
  await act(async () => { field(name).click(); await settle(); });
  await act(async () => { [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((one) => one.textContent === label)!.click(); await settle(); });
};
const noteOf = (name: string) => document.getElementById(`${name}-stored`)?.textContent;
const alert = () => (dialog() ?? container).querySelector('[role="alert"]')?.textContent;
const notices = () => [...container.querySelectorAll('[data-slot="late-notice"] p')].map((one) => one.textContent);
const isLocked = () => field("goal-name").closest("fieldset")!.disabled;
const stored = () => getGoal(id)!;
/** As an agent stores something. */
const agent = (patch: object) => invokeAgentTool("upsert_goal", { id, ...patch });
const open = async () => { await load(); await press("Edit"); };
const lost = async () => { throw new TypeError("Failed to fetch"); };
/** The next answer is lost, after the save was stored or not. */
const loseNext = (isStored: boolean) => {
  answer = async (save) => { answer = (next) => next(); if (isStored) await save(); return lost(); };
};
/** The next answer waits until the returned function is called. Then it arrives, or is lost. */
const holdNext = (isLost = false) => {
  let go = () => {};
  answer = async (save) => {
    answer = (next) => next();
    const response = await save();
    await new Promise<void>((resolve) => { go = resolve; });
    return isLost ? lost() : response;
  };
  return () => act(async () => { go(); await settle(); });
};
/** The next request reaches Signals only when `arrive` is called. `giveUp` ends the wait of the page before that. */
const delayNext = () => {
  const end = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(end.signal);
  let go = () => {};
  answer = async (save) => { answer = (next) => next(); await new Promise<void>((resolve) => { go = resolve; }); return save(); };
  return {
    timeout,
    arrive: () => act(async () => { go(); await settle(); timeout.mockRestore(); }),
    giveUp: () => act(async () => { end.abort(); await settle(); timeout.mockRestore(); }),
  };
};
/** As another window saves something. */
const elsewhere = (body: object) => PUT(new NextRequest(`http://localhost/api/goals/${id}`, { method: "PUT", body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetCoreTables();
  db.delete(goals).run();
  for (const one of Object.values(router)) one.mockReset();
  id = createGoal({ name: "Book meetings", goalType: "lead_generation", targetValue: 100, currentValue: 10, unit: "leads", platform: "x", deadline: day("2026-06-30", 17) }).id;
  sent = [];
  answer = (save) => save();
  isThere = true;
  isHung = false;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/health" && isHung) return new Promise<Response>(() => {});
    if (url === "/api/health") return isThere ? Response.json({}) : lost();
    const { signal, ...request } = init!;
    sent.push(JSON.parse(request.body as string) as Record<string, unknown>);
    const next = new NextRequest(`http://localhost${url}`, request as never);
    const dropped = new Promise<never>((_resolve, reject) => { signal?.addEventListener("abort", () => reject(signal.reason)); });
    return Promise.race([dropped, answer(() => (url === "/api/goals" ? POST(next) : PUT(next, { params: Promise.resolve({ id: url.split("/").at(-1)! }) })))]);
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

describe("the form for editing a goal while others store something for it (#941)", () => {
  it("saves only what the person changed, and leaves what an agent stored meanwhile", async () => {
    await open();
    await agent({ deadline: day("2026-09-15", 9), targetValue: 250, unit: "meetings", platform: null, goalType: "audience_growth", currentValue: 25, status: "achieved" });
    await type("goal-name", " Hold meetings ");
    await press("Update");
    expect(dialog()).toBeNull();
    expect(stored()).toMatchObject({ name: "Hold meetings", deadline: day("2026-09-15", 9), targetValue: 250, unit: "meetings", platform: null, goalType: "audience_growth", currentValue: 25, status: "achieved" });
    expect(sent).toEqual([{ name: "Hold meetings", openedWith: { name: ["Book meetings"] } }]);
    expect([container.querySelector("h1")!.textContent, router.refresh.mock.calls.length]).toEqual(["Hold meetings", 1]);
  });

  it("sends nothing when nothing was changed, also after a change was taken back", async () => {
    await open();
    await type("goal-name", "Book meetings ");
    await type("deadline", "2026-07-01");
    await type("deadline", "2026-06-30");
    await type("target-value", "0100");
    await press("Update");
    expect([dialog(), sent]).toEqual([null, []]);
  });

  it("shows both values of each field that was changed in both places, and saving again replaces the stored ones", async () => {
    await open();
    await agent({ name: "Win meetings", goalType: "audience_growth", platform: null, targetValue: 250, unit: "meetings", deadline: day("2026-09-15", 9) });
    await type("goal-name", "Hold meetings");
    await choose("goal-type", "Content Engagement");
    await choose("goal-platform", "LinkedIn");
    await type("target-value", "120");
    await choose("goal-unit", "posts");
    await type("deadline", "2026-07-31");
    await press("Update");
    expect(alert()).toBe("Nothing was saved. Another value is stored now for: Name, Goal Type, Platform, Target, Unit, Deadline. Saving again replaces it with what is in the form.");
    expect(["goal-name", "goal-type", "goal-platform", "target-value", "goal-unit", "deadline"].map((name) => noteOf(name))).toEqual(
      ["Win meetings", "Audience Growth", "Cross-platform", "250", "meetings", "Sep 15, 2026"].map((text) => `Stored now: ${text}`),
    );
    expect([field("goal-name").value, field("target-value").value, field("deadline").value]).toEqual(["Hold meetings", "120", "2026-07-31"]);
    expect([field("deadline").getAttribute("aria-invalid"), field("deadline").getAttribute("aria-describedby")]).toEqual(["true", "deadline-stored"]);
    expect([stored().name, router.refresh.mock.calls.length]).toEqual(["Win meetings", 1]);
    // What the refresh brings doesn't touch the form.
    await load();
    await press("Update");
    expect([dialog(), stored()]).toMatchObject([null, { name: "Hold meetings", goalType: "content_engagement", platform: "linkedin", targetValue: 120, unit: "posts", deadline: day("2026-07-31") }]);
  });

  it("takes the stored value when the person chooses it, also a unit that isn't in the list and a deadline with its time", async () => {
    await open();
    await agent({ unit: "meetings", deadline: day("2026-09-15", 9) });
    await choose("goal-unit", "posts");
    await type("deadline", "");
    await type("target-value", "120");
    await press("Update");
    const use = (name: string) => act(async () => { const one = dialog()!.querySelector<HTMLElement>(`[aria-label="Use the stored value for ${name}"]`)!; one.focus(); one.click(); await settle(); });
    await use("Unit");
    expect([field("goal-unit").textContent, noteOf("goal-unit"), alert()?.includes("Nothing was saved"), document.activeElement]).toEqual(["meetings", undefined, true, field("goal-unit")]);
    await use("Deadline");
    expect([field("deadline").value, alert()]).toEqual(["2026-09-15", undefined]);
    await press("Update");
    expect([dialog(), stored()]).toMatchObject([null, { unit: "meetings", deadline: day("2026-09-15", 9), targetValue: 120 }]);
  });

  it("asks again when the field was changed once more, and says when there is no deadline now", async () => {
    await open();
    await agent({ deadline: day("2026-09-15") });
    await type("deadline", "2026-07-31");
    await press("Update");
    await agent({ deadline: null });
    await press("Update");
    expect([noteOf("deadline"), stored().deadline]).toEqual(["Stored now: nothing", null]);
    await press("Update");
    expect(stored().deadline).toBe(day("2026-07-31"));
  });

  it("doesn't ask when the same value was stored meanwhile, and keeps the time of a deadline", async () => {
    await open();
    await agent({ name: "Hold meetings", deadline: day("2026-07-31", 17) });
    await type("goal-name", "Hold meetings");
    await type("deadline", "2026-07-31");
    await press("Update");
    expect([dialog(), stored()]).toMatchObject([null, { name: "Hold meetings", deadline: day("2026-07-31", 17) }]);
  });

  it("stores no deadline when it is emptied, and shows a unit that only an agent uses", async () => {
    await agent({ unit: "meetings" });
    await open();
    expect(field("goal-unit").textContent).toBe("meetings");
    await type("deadline", "");
    await press("Update");
    expect(stored()).toMatchObject({ deadline: null, unit: "meetings" });
  });

  it("opens for a goal with an empty unit", async () => {
    updateGoal(id, { unit: "" });
    await open();
    await type("goal-name", "Hold meetings");
    await press("Update");
    expect([dialog(), stored()]).toMatchObject([null, { name: "Hold meetings", unit: "" }]);
  });

  it.each([["0", "whole number from 1"], ["12.5", "whole number from 1"], ["-3", "whole number from 1"], ["1e17", "whole number from 1"]])("says why a target of %s isn't saved, and keeps it", async (text, says) => {
    await open();
    await type("target-value", text);
    await press("Update");
    expect([alert(), field("target-value").value, sent]).toEqual([expect.stringContaining(says), text, []]);
  });

  it.each(ROUNDED)("doesn't round a target of %s to a whole number, and keeps it", async (text) => {
    await open();
    await type("target-value", text);
    await press("Update");
    expect([alert(), field("target-value").value, sent, stored().targetValue]).toEqual(["Enter the target as a whole number from 1.", text, [], 100]);
  });

  it("can't be saved without a name or a target, and takes 1e3 as 1000", async () => {
    await open();
    await type("target-value", "");
    expect(button("Update").disabled).toBe(true);
    await type("target-value", "1e3");
    await type("goal-name", " ");
    expect(button("Update").disabled).toBe(true);
    await type("goal-name", "Hold meetings");
    await press("Update");
    expect(stored()).toMatchObject({ targetValue: 1000, name: "Hold meetings" });
  });

  it("doesn't take a date that is typed only in part for none", async () => {
    await open();
    // In the browser a date without its year has no text.
    await type("deadline", "");
    Object.defineProperty(field("deadline"), "validity", { configurable: true, value: { badInput: true } });
    await press("Update");
    expect([alert(), sent]).toEqual(["Enter the whole deadline, or none.", []]);
  });

  it("doesn't take a part of a date for no change when the goal has no deadline", async () => {
    updateGoal(id, { deadline: null });
    await open();
    Object.defineProperty(field("deadline"), "validity", { configurable: true, value: { badInput: true } });
    await press("Update");
    expect([alert(), sent]).toEqual(["Enter the whole deadline, or none.", []]);
  });

  it("shows a dash for a stored deadline that is no date, also on the page, and the day of one in 1970", async () => {
    await open();
    await agent({ deadline: 9e15 });
    await type("deadline", "2026-07-31");
    await press("Update");
    expect(noteOf("deadline")).toBe("Stored now: –");
    await press("Cancel");
    await load();
    expect([container.textContent!.includes("Due –"), document.body.textContent!.includes("Invalid Date")]).toEqual([true, false]);
    updateGoal(id, { deadline: 0 });
    await load();
    expect(container.textContent).toMatch(/Due (Jan 1, 1970|Dec 31, 1969)/);
  });

  it("saves another field when the stored deadline can't be shown", async () => {
    updateGoal(id, { deadline: 9e15 });
    await open();
    await type("goal-name", "Hold meetings");
    await press("Update");
    expect(stored()).toMatchObject({ name: "Hold meetings", deadline: 9e15 });
  });

  it("says that the goal was deleted, and keeps what was typed", async () => {
    await open();
    deleteGoal(id);
    await type("goal-name", "Hold meetings");
    await press("Update");
    expect([alert(), field("goal-name").value, router.refresh.mock.calls.length]).toEqual(["This goal was deleted. Nothing was saved.", "Hold meetings", 0]);
  });

  it("says why Signals refused it, and keeps what was typed", async () => {
    await open();
    await type("goal-name", "Hold meetings");
    answer = async () => Response.json({ error: "Internal server error" }, { status: 500 });
    await press("Update");
    expect([alert(), field("goal-name").value, isLocked()]).toEqual(["Could not save the goal: Internal server error", "Hold meetings", false]);
    answer = async () => Response.json({ error: [{ message: "Required", path: ["name"] }] }, { status: 400 });
    await press("Update");
    expect(alert()).toBe("Could not save the goal: Required (name)");
  });

  it("starts the next change from what was saved, before the page is read again", async () => {
    await open();
    await type("goal-name", "Hold meetings");
    await press("Update");
    await press("Edit");
    expect(field("goal-name").value).toBe("Hold meetings");
    await type("goal-name", "Win meetings");
    await press("Update");
    expect([dialog(), stored().name, sent[1]]).toEqual([null, "Win meetings", { name: "Win meetings", openedWith: { name: ["Hold meetings"] } }]);
  });

  it("two windows with the same form follow the same rules", async () => {
    await open();
    await elsewhere({ name: "Win meetings", targetValue: 300, openedWith: { name: ["Book meetings"], targetValue: [100] } });
    await type("goal-name", "Hold meetings");
    await press("Update");
    expect([noteOf("goal-name"), stored()]).toMatchObject(["Stored now: Win meetings", { name: "Win meetings", targetValue: 300 }]);
    await press("Update");
    expect(stored()).toMatchObject({ name: "Hold meetings", targetValue: 300 });
  });

  describe("a save without an answer", () => {
    it.each([true, false])("says so, and the next save stores what is in the form then, also a change that was taken back: stored %s", async (isStored) => {
      await open();
      await type("goal-name", "Hold meetings");
      await type("deadline", "2026-07-31");
      loseNext(isStored);
      await press("Update");
      expect([alert(), field("goal-name").value, isLocked()]).toEqual([`${SAYS} the changes were saved. Check that it is running and save again.`, "Hold meetings", false]);
      await type("goal-name", "Book meetings");
      await type("deadline", "2026-06-30");
      await type("target-value", "120");
      await press("Update");
      expect([dialog(), stored()]).toMatchObject([null, { name: "Book meetings", deadline: day("2026-06-30", 17), targetValue: 120 }]);
    });

    it("stays in the form that is opened again, until the page is read again", async () => {
      await open();
      await type("goal-name", "Hold meetings");
      await choose("goal-platform", "Cross-platform");
      await type("deadline", "");
      loseNext(false);
      await press("Update");
      await press("Cancel");
      await press("Edit");
      expect([alert()?.includes(SAYS), field("goal-name").value, field("goal-platform").textContent, field("deadline").value]).toEqual([true, "Hold meetings", "Cross-platform", ""]);
      await type("target-value", "0");
      await press("Update");
      expect(alert()).toContain(SAYS);
      await type("target-value", "120");
      answer = async () => { answer = (save) => save(); return Response.json({ error: "Internal server error" }, { status: 500 }); };
      await press("Update");
      expect(alert()).toBe("Could not save the goal: Internal server error");
      await press("Cancel");
      await load();
      await press("Edit");
      expect([alert(), field("goal-name").value]).toEqual([undefined, "Book meetings"]);
    });

    it("stays in the form when an amount is added to the progress, until the page is read again", async () => {
      await open();
      await type("goal-name", "Hold meetings");
      loseNext(false);
      await press("Update");
      await press("Cancel");
      await typeIn(container.querySelector<HTMLInputElement>('input[type="number"]')!, "5");
      await press("Add Progress");
      await press("Edit");
      expect([stored().currentValue, field("goal-name").value, alert()?.includes(SAYS)]).toEqual([15, "Hold meetings", true]);
    });

    it("isn't a change by somebody else, but another value is, and the form says what it knows", async () => {
      await open();
      await type("goal-name", "Hold meetings");
      await type("target-value", "120");
      loseNext(true);
      await press("Update");
      await agent({ name: "Win meetings" });
      await press("Update");
      expect([noteOf("goal-name"), noteOf("target-value"), alert()]).toEqual(["Stored now: Win meetings", undefined, expect.stringMatching(/^This time nothing was saved\./)]);
      await press("Update");
      expect([dialog(), stored()]).toMatchObject([null, { name: "Hold meetings", targetValue: 120 }]);
      await press("Edit");
      expect(alert()).toBeUndefined();
    });

    it.each([502, 503, 504, 200])("is also an answer %i that Signals didn't give", async (status) => {
      await open();
      await type("goal-name", "Hold meetings");
      answer = async (save) => { await save(); return new Response("{\"id\":", { status }); };
      await press("Update");
      expect(alert()).toContain(SAYS);
    });
  });

  describe("while a save is under way", () => {
    it("the form is locked and the same one when it is closed and opened", async () => {
      await open();
      await type("goal-name", "Hold meetings");
      const go = holdNext();
      button("Update").focus();
      await press("Update");
      expect([isLocked(), button("Saving...").getAttribute("aria-disabled"), document.activeElement?.textContent, dialog()!.querySelector('[role="status"]')!.textContent]).toEqual([true, "true", "Saving...", "Saving the goal"]);
      await press("Saving...");
      await press("Cancel");
      await load();
      await press("Edit");
      expect([isLocked(), field("goal-name").value, sent.length]).toEqual([true, "Hold meetings", 1]);
      await go();
      expect([dialog(), container.querySelector("h1")!.textContent]).toEqual([null, "Hold meetings"]);
    });

    it("an answer that is older than an added amount leaves the total on the page", async () => {
      await open();
      await type("goal-name", "Hold meetings");
      const go = holdNext();
      await press("Update");
      await press("Cancel");
      await typeIn(container.querySelector<HTMLInputElement>('input[type="number"]')!, "5");
      await press("Add Progress");
      await go();
      expect([container.querySelector("h1")!.textContent, container.textContent!.includes("15 / 100"), stored()]).toMatchObject(["Hold meetings", true, { name: "Hold meetings", currentValue: 15 }]);
    });

    it("an answer that is older than another status leaves that on the page", async () => {
      await open();
      await type("goal-name", "Hold meetings");
      const go = holdNext();
      await press("Update");
      await press("Cancel");
      await press("Pause");
      await load();
      await go();
      expect([container.querySelector("h1")!.textContent, button("Resume") !== undefined, stored().status]).toEqual(["Hold meetings", true, "paused"]);
    });

    it.each([["is refused", false], ["gets no answer", true]])("no choice opens its list until the save %s", async (_what, isLost) => {
      const choices = ["goal-type", "goal-platform", "goal-unit"];
      const findOpening = async () => {
        const opening: string[] = [];
        for (const name of choices) if (await opensList(field(name))) opening.push(name);
        return opening;
      };
      const shown = () => choices.map((name) => field(name).textContent);
      await open();
      await choose("goal-unit", "posts");
      if (!isLost) await agent({ name: "Win meetings" });
      await type("goal-name", "Hold meetings");
      const before = shown();
      const go = holdNext(isLost);
      await press("Update");
      expect([isLocked(), await findOpening(), shown()]).toEqual([true, [], before]);
      await go();
      expect([isLocked(), await findOpening(), shown()]).toEqual([false, choices, before]);
    });

    it("the wait ends after 30 seconds, and an answer after that changes nothing", async () => {
      const end = new AbortController();
      const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(end.signal);
      await open();
      await type("goal-name", "Hold meetings");
      const go = holdNext();
      await press("Update");
      expect(timeout.mock.calls).toEqual([[30_000]]);
      await act(async () => { end.abort(); await settle(); });
      timeout.mockRestore();
      expect([isLocked(), alert()]).toEqual([false, expect.stringContaining(SAYS)]);
      await type("goal-name", "Win meetings");
      await go();
      expect([isLocked(), field("goal-name").value]).toEqual([false, "Win meetings"]);
      await press("Update");
      expect([dialog(), stored().name]).toEqual([null, "Win meetings"]);
    });

    it.each([["is refused", false, /^Changes to Book meetings: Nothing was saved\..*: Name\.$/], ["gets no answer", true, /^Changes to Book meetings: Signals did not answer/]])("the page says so when the save of a closed form %s", async (_what, isLost, says) => {
      await open();
      if (!isLost) await agent({ name: "Win meetings" });
      await type("goal-name", "Hold meetings");
      const go = holdNext(isLost);
      await press("Update");
      await press("Cancel");
      await go();
      expect(notices()).toEqual([expect.stringMatching(says)]);
      await press("Edit");
      expect(isLocked()).toBe(false);
      await type("goal-name", "Keep meetings");
      await press("Update");
      // A later save of the same field is stored, so the notice goes. After the refusal the form knows only the old page, and asks.
      if (!isLost) await press("Update");
      expect([dialog(), stored().name, notices()]).toEqual([null, "Keep meetings", []]);
    });

    it.each([true, false])("a page that was left is read again after no answer, but not without Signals: it runs %s", async (isRunning) => {
      await open();
      await type("goal-name", "Hold meetings");
      const go = holdNext(true);
      await press("Update");
      await leave();
      isThere = isRunning;
      await go();
      expect([notices().length, router.refresh.mock.calls.length]).toEqual([1, isRunning ? 1 : 0]);
    });
  });
});

describe("progress added by hand (#941)", () => {
  const amount = () => container.querySelector<HTMLInputElement>('input[type="number"]')!;
  const fill = (text: string) => typeIn(amount(), text);
  const add = async (text: string) => { await fill(text); await press("Add Progress"); };
  const shown = () => /([\d,-]+) \/ 100/.exec(container.textContent!)?.[1];
  const total = () => stored().currentValue;
  const status = () => container.querySelector('[role="status"].sr-only')!.textContent;
  const refused = (now: string, before: string, typed = "5") => `${typed} was not added. The total stored now is ${now}, and the page showed ${before}.`;
  const click = (now: string) => ` Clicking Add Progress again adds the amount in the field to ${now}.`;

  it("is added to the total that the page shows, and changes nothing else", async () => {
    await load();
    await add("5");
    expect([total(), shown(), amount().value, alert(), sent]).toEqual([15, "15", "", undefined, [{ addProgress: { amount: 5, to: 10 } }]]);
    expect([stored().status, listGoalProgress(id), router.refresh.mock.calls.length]).toEqual(["active", [], 1]);
    // The page needn't be read again before the next one.
    await add("3");
    expect([total(), shown()]).toEqual([18, "18"]);
  });

  it("asks once when an agent stored another total meanwhile, and then counts on top of that", async () => {
    await load();
    await agent({ currentValue: 1025 });
    await add("5");
    expect([total(), shown(), amount().value, alert(), router.refresh.mock.calls.length]).toEqual([1025, "1,025", "5", refused("1,025", "10") + click("1,025"), 1]);
    const go = holdNext();
    await press("Add Progress");
    expect(alert()).toBeUndefined();
    await go();
    expect([total(), shown(), amount().value, alert(), sent.at(-1)]).toEqual([1030, "1,030", "", undefined, { addProgress: { amount: 5, to: 1025 } }]);
  });

  it("an amount from each of two windows counts, after a question in the second one", async () => {
    await load();
    await elsewhere({ addProgress: { amount: 7, to: 10 } });
    await add("5");
    expect([total(), alert()]).toEqual([17, refused("17", "10") + click("17")]);
    await press("Add Progress");
    expect([total(), shown()]).toEqual([22, "22"]);
  });

  it("the question has the new total when the page is read again, and asks again when that changed, too", async () => {
    await load();
    await agent({ currentValue: 25 });
    await add("5");
    await agent({ currentValue: 40 });
    await load();
    expect([shown(), alert()]).toEqual(["40", refused("40", "10") + click("40")]);
    await agent({ currentValue: 50 });
    await press("Add Progress");
    expect([total(), alert()]).toEqual([50, refused("50", "40") + click("50")]);
    await press("Add Progress");
    expect(total()).toBe(55);
  });

  it("says that nothing was added when an older Signals leaves the amount out", async () => {
    await load();
    answer = async () => Response.json(stored());
    await add("5");
    expect([alert(), status(), amount().value]).toEqual(["Nothing was added, because this page is from another version of Signals. Load the page again.", "", "5"]);
  });

  it("says that it was added, and puts the focus into the field when it was on the button", async () => {
    await load();
    await fill("5");
    button("Add Progress").focus();
    const go = holdNext();
    await press("Add Progress");
    expect([status(), document.activeElement]).toEqual(["Adding the progress", button("Add Progress")]);
    await go();
    expect([status(), document.activeElement]).toEqual(["5 was added. The total is 15.", amount()]);
    await fill("3");
    const other = button("Pause");
    other.focus();
    await press("Add Progress");
    expect([status(), document.activeElement]).toEqual(["3 was added. The total is 18.", other]);
  });

  it("is sent once when the button is pressed twice, and the field is locked until the answer", async () => {
    await load();
    const go = holdNext();
    button("Add Progress").focus();
    await add("5");
    await press("Add Progress");
    expect([sent.length, amount().readOnly, button("Add Progress").getAttribute("aria-disabled")]).toEqual([1, true, "true"]);
    await go();
    expect([total(), sent.length, amount().readOnly]).toEqual([15, 1, false]);
  });

  it("an amount below 0 takes away, and 1e3 is 1000", async () => {
    await load();
    await add("-15");
    expect(total()).toBe(-5);
    await add("1e3");
    expect(total()).toBe(995);
  });

  it.each(["2.5", "0", "0.5", "1e16", ...ROUNDED])("says which numbers can be added instead of %s, and keeps it", async (text) => {
    await load();
    await add(text);
    expect([alert(), amount().value, sent, total()]).toEqual(["Enter a whole number other than 0 with at most 15 digits, for example 10 or -10.", text, [], 10]);
    await add("5");
    expect([alert(), total()]).toEqual([undefined, 15]);
  });

  it.each([
    ["the goal was deleted", () => void deleteGoal(id), "This goal was deleted. Nothing was added."],
    ["the total would be too large", () => void updateGoal(id, { currentValue: Number.MAX_SAFE_INTEGER }), "The total would be outside the range that Signals can count. Nothing was added."],
    ["Signals refused it", () => { answer = async () => Response.json({ error: "Internal server error" }, { status: 500 }); }, "Could not add the progress: Internal server error"],
  ])("says when %s, and keeps the amount", async (_what, before, says) => {
    await load();
    before();
    if (getGoal(id) && total() !== 10) await load();
    await add("5");
    expect([alert(), amount().value, amount().readOnly]).toEqual([says, "5", false]);
  });

  describe("after an amount without an answer", () => {
    const question = (now: string, before: string, lostAmount = "5") =>
      `Nothing was added this time. The total stored now is ${now}, and the page showed ${before} when you added ${lostAmount}. Check whether that ${lostAmount} is in it already.${click(now)}`;

    it.each([["it was stored", true, 15], ["it never arrived", false, 10]])("the next click adds nothing and says what is stored, and the one after that adds: %s", async (_what, isStored, now) => {
      await load();
      loseNext(isStored);
      await add("5");
      expect([alert(), amount().value]).toEqual([`${SAYS} 5 was added. Check that it is running and the total before you add it again.`, "5"]);
      await press("Add Progress");
      expect([alert(), total(), amount().value, router.refresh.mock.calls.length]).toEqual([question(String(now), "10"), now, "5", 1]);
      await press("Add Progress");
      expect([alert(), total(), sent.slice(1)]).toEqual([undefined, now + 5, [{ addProgress: { amount: 5, to: null } }, { addProgress: { amount: 5, to: now } }]]);
      // That is over now.
      await add("1");
      expect([total(), sent.at(-1)]).toEqual([now + 6, { addProgress: { amount: 1, to: now + 5 } }]);
    });

    it.each([502, 503, 504, 200])("an answer %i that Signals didn't give is none", async (status) => {
      await load();
      answer = async (save) => { answer = (next) => next(); await save(); return new Response("{\"id\":", { status }); };
      await add("5");
      expect(alert()).toContain("whether 5 was added");
      await press("Add Progress");
      expect(total()).toBe(15);
    });

    it("is asked also when an agent made the total the same again", async () => {
      await load();
      loseNext(true);
      await add("5");
      await agent({ currentValue: 10 });
      await press("Add Progress");
      expect([total(), alert()]).toEqual([10, question("10", "10")]);
    });

    it("is asked also when the page was read again between the clicks, and for another amount", async () => {
      await load();
      loseNext(true);
      await add("5");
      await load();
      expect(shown()).toBe("15");
      await add("7");
      expect([total(), alert()]).toEqual([15, question("15", "10")]);
      await press("Add Progress");
      expect(total()).toBe(22);
    });

    it("is asked again when the total changed since the question", async () => {
      await load();
      loseNext(true);
      await add("5");
      await press("Add Progress");
      await agent({ currentValue: 40 });
      await press("Add Progress");
      expect([total(), alert()]).toEqual([40, question("40", "10")]);
      await agent({ currentValue: 60 });
      await load();
      expect(alert()).toBe(question("60", "10"));
      await press("Add Progress");
      expect(total()).toBe(65);
    });

    it("the question stays beside another message, and goes when the goal was deleted", async () => {
      await load();
      loseNext(false);
      await add("5");
      await press("Add Progress");
      await add("5.5");
      expect(alert()).toBe(`Enter a whole number other than 0 with at most 15 digits, for example 10 or -10.${question("10", "10")}`);
      deleteGoal(id);
      await add("5");
      expect(alert()).toBe("This goal was deleted. Nothing was added.");
    });

    it("is asked for the last amount that can have been added, when more answers are lost", async () => {
      await load();
      loseNext(true);
      await add("5");
      // The question itself gets no answer.
      loseNext(true);
      await add("7");
      expect(alert()).toContain("whether 5 was added");
      await press("Add Progress");
      expect([total(), alert()]).toEqual([15, question("15", "10")]);
      loseNext(true);
      await press("Add Progress");
      expect([total(), alert()]).toEqual([22, expect.stringContaining("whether 7 was added")]);
      await press("Add Progress");
      expect([total(), alert()]).toEqual([22, question("22", "15", "7")]);
    });

    it("is asked when the wait ended after 30 seconds and the amount is stored later", async () => {
      await load();
      const first = delayNext();
      await add("5");
      expect(first.timeout.mock.calls).toEqual([[30_000]]);
      await first.giveUp();
      await press("Add Progress");
      expect(alert()).toBe(question("10", "10"));
      await first.arrive();
      await press("Add Progress");
      expect([total(), alert()]).toEqual([15, question("15", "10")]);
    });

    it("counts once when the first one arrives after the question was answered", async () => {
      await load();
      const first = delayNext();
      await add("5");
      await first.giveUp();
      await press("Add Progress");
      await press("Add Progress");
      expect(total()).toBe(15);
      await first.arrive();
      expect([total(), alert()]).toEqual([15, undefined]);
    });

    it.each([true, false])("the page that was left says so, and is read again only when Signals runs: %s", async (isRunning) => {
      await load();
      const go = holdNext(true);
      await add("5");
      await leave();
      isThere = isRunning;
      await go();
      expect([notices(), router.refresh.mock.calls.length]).toEqual([[expect.stringContaining(`Progress of Book meetings: ${SAYS} 5 was added.`)], isRunning ? 1 : 0]);
      // A later amount says nothing about that one.
      await load();
      await add("3");
      expect([total(), notices().length]).toEqual([18, 1]);
    });
  });

  describe("when the page is left while an amount is under way, opened again, and the same amount is added", () => {
    it("counts once when the first one arrives last, and a notice says what became of it", async () => {
      await load();
      const first = delayNext();
      await add("5");
      await leave();
      await load();
      expect([shown(), amount().value]).toEqual(["10", ""]);
      await add("5");
      expect([total(), alert()]).toEqual([15, undefined]);
      await first.arrive();
      expect([total(), notices()]).toEqual([15, [`Progress of Book meetings: ${refused("15", "10")}`]]);
    });

    it("a notice says that the first one was added, and the second one asks when the page isn't read again yet", async () => {
      await load();
      const first = delayNext();
      await add("5");
      await leave();
      await load();
      await first.arrive();
      // The page is read again then, and shows 15 without a question.
      expect([notices(), router.refresh.mock.calls.length]).toEqual([["Progress of Book meetings: 5 was added. The total was 15 then."], 1]);
      await add("5");
      expect([total(), alert()]).toEqual([15, refused("15", "10") + click("15")]);
    });
  });
});

describe("the form for a new goal (#941)", () => {
  const fill = async () => { await loadList(); await press("Create Goal"); await type("goal-name", "Write posts"); await type("target-value", "12"); };
  const count = () => db.select().from(goals).all().filter((one) => one.name === "Write posts").length;

  it("stores every field, and is empty the next time", async () => {
    await fill();
    await type("deadline", "2026-07-31");
    await press("Create");
    expect(sent).toEqual([{ name: "Write posts", goalType: "lead_generation", platform: null, targetValue: 12, unit: "contacts", deadline: day("2026-07-31") }]);
    expect([dialog(), count(), router.refresh.mock.calls.length]).toEqual([null, 1, 1]);
    await press("Create Goal");
    expect([field("goal-name").value, field("target-value").value]).toEqual(["", ""]);
  });

  it("says why Signals refused it, and keeps what was typed", async () => {
    await fill();
    answer = async () => Response.json({ error: "Internal server error" }, { status: 500 });
    await press("Create");
    expect([alert(), field("goal-name").value]).toEqual(["Could not create the goal: Internal server error", "Write posts"]);
    await type("target-value", "1.5");
    await press("Create");
    expect([alert(), sent.length]).toEqual(["Enter the target as a whole number from 1.", 1]);
  });

  it.each(ROUNDED)("doesn't round a target of %s to a whole number, and keeps it", async (text) => {
    await fill();
    await type("target-value", text);
    await press("Create");
    expect([alert(), field("target-value").value, sent, count()]).toEqual(["Enter the target as a whole number from 1.", text, [], 0]);
  });

  it.each([true, false])("says that it may have been created when no answer comes, and reads the list again: closed %s", async (isClosed) => {
    await fill();
    const go = holdNext(true);
    await press("Create");
    if (isClosed) await press("Cancel");
    await go();
    const says = "Signals did not answer, so the goal may have been created or not. Look at the list of all goals before you create it again.";
    expect([isClosed ? notices()[0] : alert(), count(), router.refresh.mock.calls.length]).toEqual([isClosed ? `New goal Write posts: ${says}` : says, 1, 1]);
  });

  it("says so and can be used again at once when Signals doesn't even answer whether it is there", async () => {
    await fill();
    isHung = true;
    loseNext(false);
    await press("Create");
    expect([alert()?.startsWith("Signals did not answer"), isLocked(), button("Create").getAttribute("aria-disabled"), router.refresh.mock.calls.length]).toEqual([true, false, "false", 0]);
  });
});
