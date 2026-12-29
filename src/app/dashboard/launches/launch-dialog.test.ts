// @vitest-environment happy-dom

import { act, createElement, useState, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Launch } from "@/lib/db/types";
import { LaunchDialog } from "./launch-dialog";
import { LaunchesListClient } from "./launches-list-client";
import { NicheLaunchDialog } from "./niche-launch-dialog";

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router, useSearchParams: () => new URLSearchParams() }));

const onOpenChange = vi.fn();
const onSuccess = vi.fn();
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
];

describe("a launch that is saved while Signals doesn't answer", () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    vi.clearAllMocks();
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
    const send = vi.fn(reply);
    vi.stubGlobal("fetch", send);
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
      else expect(onSuccess).toHaveBeenCalledExactlyOnceWith("launch-2");
    });
  });

  it.each([["with launches", true], ["without any", false]])("loads the list %s again when the dialog closes", async (_name, hasAnyLaunches) => {
    answer(SILENCE[0][1]);
    await act(async () => root.render(createElement(LaunchesListClient, {
      launches: [], total: 0, page: 1, pageSize: 20, includeLocalOnly: false, hasAnyLaunches,
    })));
    await press("New launch");
    await press("Cancel");
    expect(router.refresh).not.toHaveBeenCalled();
    await press("New launch");
    await type("name", "Spring launch");
    await press("Create");
    // Not before: loading the list can take the dialog away, and what was typed with it.
    expect(router.refresh).not.toHaveBeenCalled();
    await press("Cancel");
    expect(router.refresh).toHaveBeenCalledOnce();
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
  it.each<[string, (reach: (reply: Response) => void, fail: (error: Error) => void) => void]>([
    ["comes", (reach) => reach(Response.json({ id: "launch-1" }, { status: 201 }))],
    ["doesn't come", (_reach, fail) => fail(new TypeError("Failed to fetch"))],
  ])("leaves the next launch alone when the answer for a closed dialog %s", async (_how, settle) => {
    let end = () => {};
    answer(() => new Promise((reach, fail) => { end = () => settle(reach, fail); }));
    await act(async () => root.render(createElement(Reopened)));
    await type("name", "First");
    await press("Create");
    await press("Cancel");
    await press("again");
    await type("name", "Second");
    expect(button("Create").disabled).toBe(false);
    await act(async () => end());
    expect([said(), field("name").value]).toEqual([null, "Second"]);
    expect(onSuccess).not.toHaveBeenCalled();
    expect(router.refresh).toHaveBeenCalledOnce();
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
    answer(async () => new Response("down", { status: 502 }));
    await press("Create");
    expect(said()).toBe("Failed to save launch");
  });
});
