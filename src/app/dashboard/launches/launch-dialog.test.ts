// @vitest-environment happy-dom

import { act, createElement, Fragment, useState, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Launch } from "@/lib/db/types";
import { LaunchDetailClient } from "./launch-detail-client";
import { LaunchDialog } from "./launch-dialog";
import { LaunchesListClient } from "./launches-list-client";
import { NicheLaunchDialog } from "./niche-launch-dialog";

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router, useSearchParams: () => new URLSearchParams() }));
vi.mock("./launch-detail-view", () => ({
  LaunchDetailView: ({ onEditLaunch }: { onEditLaunch: () => void }) => createElement("button", { onClick: onEditLaunch }, "Edit launch"),
}));
vi.mock("./variant-dialog", () => ({ VariantDialog: () => null }));

const onOpenChange = vi.fn();
const onSuccess = vi.fn();
/** What Signals answers when it is asked whether it is there. */
const health = vi.fn();
const niche = { nicheId: "niche-1", name: "Robotics", peopleCount: 3 };
const kept = { id: "launch-1", name: "Spring", brief: "", status: "draft", primaryPlatform: null, scope: "shared" } as Launch;
const DIALOGS: [string, () => ReactElement][] = [
  ["the New Launch dialog", () => createElement(LaunchDialog, { open: true, onOpenChange, onSuccess })],
  ["the New Launch dialog of the map", () => createElement(NicheLaunchDialog, { audience: niche })],
];
const SILENCE: [string, () => Promise<Response>][] = [
  ["can't be reached", () => Promise.reject(new TypeError("Failed to fetch"))],
  ["answers with something else than JSON", async () => new Response("<html>")],
  ["answers without the launch", async () => Response.json(null)],
  ["answers without its ID", async () => Response.json({}, { status: 201 })],
  ["answers with an empty ID", async () => Response.json({ id: "" }, { status: 201 })],
  ...[502, 503, 504].map((status): [string, () => Promise<Response>] => [`is behind something that answers with status ${status}`, async () => new Response("down", { status })]),
];
const LATE: [string, (reach: (reply: Response) => void, fail: (error: Error) => void) => void][] = [
  ["comes", (reach) => reach(Response.json({ id: "launch-1" }, { status: 201 }))],
  ["doesn't come", (_reach, fail) => fail(new TypeError("Failed to fetch"))],
];
const list = (hasAnyLaunches: boolean) => createElement(LaunchesListClient, {
  launches: [], total: 0, page: 1, pageSize: 20, includeLocalOnly: false, hasAnyLaunches,
});
/** Each time it is loaded, the page brings the launch as another object. */
const detail = (name = kept.name, updatedAt = 1) => createElement(LaunchDetailClient, { launch: { ...kept, name, updatedAt } as never, linkedGoals: [], audience: null });

describe("a launch that is saved while Signals doesn't answer", () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.resetAllMocks();
    health.mockImplementation(async () => Response.json({ status: "ok" }));
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
  });

  const dialog = () => document.querySelector('[role="dialog"]')!;
  const said = () => dialog().querySelector('[role="alert"]')?.textContent ?? null;
  const field = (id: string) => dialog().querySelector<HTMLInputElement | HTMLTextAreaElement>(`#launch-${id}`)!;
  const button = (name: string) => [...document.querySelectorAll("button")].find((one) => one.textContent === name)!;
  const type = (id: string, value: string) => act(async () => {
    const input = field(id);
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const press = (name: string) => act(async () => button(name).click());
  const answer = (reply: () => Promise<Response>) => {
    const send = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(reply);
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => (url === "/api/health" ? health() : send(url, init)));
    return send;
  };

  describe.each(DIALOGS)("%s", (_dialog, show) => {
    it.each(SILENCE)("says so when Signals %s, keeps what was typed, and sends nothing by itself", async (_how, reply) => {
      const send = answer(reply);
      await act(async () => root.render(show()));
      await type("name", "Spring launch");
      await type("brief", "For people who build robots");
      await press("Create");

      expect(said()).toBe("Signals didn’t answer. Look in Launches before you try again: the launch may have been created.");
      expect([field("name").value, field("brief").value]).toEqual(["Spring launch", "For people who build robots"]);
      expect(button("Create").disabled).toBe(false);
      expect(send).toHaveBeenCalledOnce();
      expect(onSuccess).not.toHaveBeenCalled();
      expect(router.replace).not.toHaveBeenCalled();

      let reached = (_: Response) => {};
      answer(() => new Promise((resolve) => { reached = resolve; }));
      await press("Create");
      expect(said()).toBeNull();
      await act(async () => reached(Response.json({ id: "launch-2" }, { status: 201 })));
      if (_dialog.endsWith("map")) expect(router.replace).toHaveBeenLastCalledWith("/dashboard/launches/launch-2");
      else expect(onSuccess).toHaveBeenCalledExactlyOnceWith("launch-2", { id: "launch-2" });
      // The next page is the caller's: nothing loads the one behind over it.
      expect(router.refresh).not.toHaveBeenCalled();
    });
  });

  it.each([["with launches", true], ["without any", false]])("loads the list %s again when the dialog closes", async (_name, hasAnyLaunches) => {
    answer(SILENCE[0][1]);
    await act(async () => root.render(list(hasAnyLaunches)));
    await press("New launch");
    await press("Cancel");
    expect(router.refresh).not.toHaveBeenCalled();
    expect(health).not.toHaveBeenCalled();
    await press("New launch");
    await type("name", "Spring launch");
    await press("Create");
    // Not before: loading the list can take the dialog away, and what was typed with it.
    expect(router.refresh).not.toHaveBeenCalled();
    expect(health).not.toHaveBeenCalled();
    await press("Cancel");
    expect(router.refresh).toHaveBeenCalledOnce();
  });

  it("loads the list once when the second try succeeds", async () => {
    router.refresh.mockImplementation(() => root.render(list(true)));
    answer(SILENCE[0][1]);
    await act(async () => root.render(list(false)));
    await press("New launch");
    await type("name", "Spring launch");
    await press("Create");
    answer(async () => Response.json({ id: "launch-2" }, { status: 201 }));
    await press("Create");
    expect(router.refresh).toHaveBeenCalledOnce();
    expect(dialog()).toBeNull();
    expect(container.textContent).not.toContain("No launches yet");
    await press("New launch");
    await press("Cancel");
    expect(router.refresh).toHaveBeenCalledOnce();
  });

  describe("when the dialog closes after a try without an answer", () => {
    beforeEach(async () => {
      answer(SILENCE[0][1]);
      await act(async () => root.render(list(true)));
      await press("New launch");
      await type("name", "First");
      await press("Create");
    });

    it.each<[string, () => Promise<Response>]>([
      ["can't be reached", SILENCE[0][1]],
      ["isn't ready", async () => new Response("down", { status: 503 })],
    ])("leaves the page as it is while Signals %s, and loads it at the next close", async (_how, reply) => {
      health.mockImplementationOnce(reply);
      await press("Cancel");
      expect(dialog()).toBeNull();
      expect(router.refresh).not.toHaveBeenCalled();
      await press("New launch");
      await press("Cancel");
      expect(router.refresh).toHaveBeenCalledOnce();
    });

    it("doesn't load the page under a dialog that was opened meanwhile", async () => {
      let ready = (_: Response) => {};
      health.mockImplementationOnce(() => new Promise((resolve) => { ready = resolve; }));
      await press("Cancel");
      await press("New launch");
      await type("name", "Second");
      await act(async () => ready(Response.json({ status: "ok" })));
      expect(router.refresh).not.toHaveBeenCalled();
      expect(field("name").value).toBe("Second");
      await press("Cancel");
      expect(router.refresh).toHaveBeenCalledOnce();
    });

    it("loads the page once when it closes twice before Signals says that it is there", async () => {
      const ready: ((reply: Response) => void)[] = [];
      health.mockImplementation(() => new Promise((resolve) => ready.push(resolve)));
      await press("Cancel");
      await press("New launch");
      await press("Cancel");
      await act(async () => ready.forEach((say) => say(Response.json({ status: "ok" }))));
      expect(ready).toHaveLength(2);
      expect(router.refresh).toHaveBeenCalledOnce();
    });
  });

  describe("the change after one that was saved", () => {
    beforeEach(async () => {
      answer(async () => Response.json({ ...kept, name: "First", updatedAt: 2 }));
      // Saved in the second in which the launch on the page was stored.
      await act(async () => root.render(detail(kept.name, 2)));
      await press("Edit launch");
      await type("name", "First");
      await press("Update");
    });

    it("starts from what was saved while the page is loading", async () => {
      await press("Edit launch");
      expect(field("name").value).toBe("First");
    });

    it.each([
      ["what was saved, when the page is older", "Spring", 1, "First"],
      ["the page, when that holds another change of the same second", "Autumn", 2, "Autumn"],
      ["the page, when that is newer", "Autumn", 3, "Autumn"],
    ])("starts from %s", async (_from, name, updatedAt, expected) => {
      await act(async () => root.render(detail(name, updatedAt)));
      await press("Edit launch");
      expect(field("name").value).toBe(expected);
    });
  });

  describe("a page of a launch that arrives late", () => {
    const arrives = () => act(async () => root.render(detail("Autumn")));
    beforeEach(async () => {
      answer(SILENCE[0][1]);
      await act(async () => root.render(detail()));
      await press("Edit launch");
      await type("name", "First");
      await press("Update");
      await press("Cancel");
      expect(router.refresh).toHaveBeenCalledOnce();
      await press("Edit launch");
      await type("name", "Second");
    });

    it("leaves the next change as it is typed, and is what the one after that starts from", async () => {
      await arrives();
      expect(field("name").value).toBe("Second");
      await press("Cancel");
      await press("Edit launch");
      expect(field("name").value).toBe("Autumn");
    });

    it("doesn't stop a change that is on its way", async () => {
      let end = (_: Response) => {};
      answer(() => new Promise((resolve) => { end = resolve; }));
      await press("Update");
      await arrives();
      await act(async () => end(Response.json({ id: "launch-1" })));
      expect(dialog()).toBeNull();
      expect(router.refresh).toHaveBeenCalledTimes(2);
    });
  });

  it("says where a private launch would be", async () => {
    answer(SILENCE[0][1]);
    await act(async () => root.render(DIALOGS[0][1]()));
    await type("name", "Spring launch");
    await act(async () => [...dialog().querySelectorAll<HTMLElement>('[role="combobox"]')].at(-1)!.click());
    await act(async () => [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((one) => one.textContent!.startsWith("Private"))!.click());
    await press("Create");
    expect(said()).toBe("Signals didn’t answer. Look in Launches, with “Include private” turned on, before you try again: the launch may have been created.");
  });

  function Reopened() {
    const [open, setOpen] = useState(true);
    return createElement("div", null,
      createElement("button", { onClick: () => setOpen(true) }, "again"),
      createElement(LaunchDialog, { open, onOpenChange: setOpen, onSuccess }));
  }
  const answerLate = (settle: (typeof LATE)[number][1]) => {
    let end = () => {};
    answer(() => new Promise((reach, fail) => { end = () => settle(reach, fail); }));
    return () => act(async () => end());
  };
  it.each(LATE)("leaves the next launch alone when the answer for a closed dialog %s", async (_how, settle) => {
    const end = answerLate(settle);
    await act(async () => root.render(createElement(Reopened)));
    await type("name", "First");
    await press("Create");
    await press("Cancel");
    await press("again");
    await type("name", "Second");
    expect(button("Create").disabled).toBe(false);
    await end();
    expect([said(), field("name").value]).toEqual([null, "Second"]);
    expect(onSuccess).not.toHaveBeenCalled();
    // Loading the page now could take away what is typed.
    expect(router.refresh).not.toHaveBeenCalled();
    expect(health).not.toHaveBeenCalled();
    await press("Cancel");
    expect(router.refresh).toHaveBeenCalledOnce();
  });

  describe.each(LATE)("when the answer for a closed dialog %s and the page is loaded again", (_how, settle) => {
    /** Opens a dialog again before the answer for the first one, and gives what is in it afterwards. */
    async function typeBeforeTheAnswer(first: ReactElement, again: string, send: string, open?: string) {
      const end = answerLate(settle);
      await act(async () => root.render(first));
      if (open) await press(open);
      await type("name", "First");
      await press(send);
      await press("Cancel");
      await press(again);
      await type("name", "Second");
      await end();
      return field("name").value;
    }

    it("keeps the text of the next launch, also when the first one is there now", async () => {
      router.refresh.mockImplementation(() => root.render(list(true)));
      expect(await typeBeforeTheAnswer(list(false), "New launch", "Create", "New launch")).toBe("Second");
    });

    it("keeps the text of the next change", async () => {
      router.refresh.mockImplementation(() => root.render(detail()));
      expect(await typeBeforeTheAnswer(detail(), "Edit launch", "Update", "Edit launch")).toBe("Second");
    });

    it("keeps the text of a launch from the list after one from the map", async () => {
      const page = (isFromMap: boolean, hasAnyLaunches: boolean) => createElement(Fragment, null,
        isFromMap ? createElement(NicheLaunchDialog, { key: "map", audience: niche }) : null,
        createElement(Fragment, { key: "list" }, list(hasAnyLaunches)));
      router.replace.mockImplementation(() => root.render(page(false, false)));
      router.refresh.mockImplementation(() => root.render(page(false, true)));
      expect(await typeBeforeTheAnswer(page(true, false), "New launch", "Create")).toBe("Second");
      expect(router.refresh).toHaveBeenCalledOnce();
    });
  });

  it("says that a change may not be saved, and keeps it", async () => {
    answer(SILENCE[0][1]);
    await act(async () => root.render(createElement(LaunchDialog, { open: true, onOpenChange, onSuccess, editLaunch: kept })));
    await type("name", "Summer");
    await press("Update");
    expect(said()).toBe("Signals didn’t answer, so your changes may not be saved. Try again.");
    expect(field("name").value).toBe("Summer");
    expect(button("Update").disabled).toBe(false);
  });

  it("still gives the reason when Signals refuses", async () => {
    answer(async () => Response.json({ error: "A launch needs a name" }, { status: 400 }));
    await act(async () => root.render(DIALOGS[0][1]()));
    await type("name", "x");
    await press("Create");
    expect(said()).toBe("A launch needs a name");
    for (const status of [500, 501, 505]) {
      answer(async () => new Response("down", { status }));
      await press("Create");
      expect(said()).toBe("Failed to save launch");
    }
  });

  it.each<[string, unknown]>([
    ["an empty text", { error: "" }],
    ["only spaces", { error: "  " }],
    ["an object", { error: { message: "A launch needs a name" } }],
    ["a list", { error: ["A launch needs a name"] }],
    ["nothing", {}],
    ["no JSON object", null],
  ])("says that the launch wasn't saved when the reason is %s", async (_reason, payload) => {
    answer(async () => Response.json(payload, { status: 400 }));
    await act(async () => root.render(DIALOGS[0][1]()));
    await type("name", "Spring launch");
    await press("Create");
    expect(said()).toBe("Failed to save launch");
    expect(field("name").value).toBe("Spring launch");
    expect(button("Create").disabled).toBe(false);
  });
});
