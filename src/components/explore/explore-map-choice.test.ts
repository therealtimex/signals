// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as countAudience } from "@/app/api/explore/audience/route";
import { GET as getMap } from "@/app/api/explore/map/route";
import { POST as createLaunch } from "@/app/api/launches/route";
import { ExploreMapView } from "@/components/explore/explore-map-view";
import { archiveContact, createContact, deleteContact, updateContact } from "@/lib/db/queries/contacts";
import { upsertGraphEdge } from "@/lib/db/queries/graph";
import { listLaunches } from "@/lib/db/queries/launches";
import { upsertNiche } from "@/lib/db/queries/niches";
import { resetCoreTables } from "@/test/db";

const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));

type CanvasProps = {
  chosen: ReadonlyMap<string, string>;
  onContactClick: (contactId: string) => void;
  onAreaDrawn: ((contactIds: string[]) => void) | null;
};
const canvas = vi.hoisted(() => ({ props: null as unknown }));
vi.mock("@/components/explore/explore-map-force-graph", () => ({
  ExploreMapCanvas: (props: unknown) => {
    canvas.props = props;
    return null;
  },
}));

const picker = vi.hoisted(() => ({ onOwnerChanged: () => {} }));
vi.mock("@/components/explore/explore-self-picker", () => ({
  ExploreSelfPicker: (props: { onOwnerChanged: () => void }) => {
    picker.onOwnerChanged = props.onOwnerChanged;
    return null;
  },
}));

function link(srcId: string, dstType: "contact" | "niche", dstId: string) {
  const edgeType = dstType === "niche" ? "belongs_to_niche" : "follows";
  upsertGraphEdge({ edgeType, srcType: "contact", srcId, dstType, dstId, source: "test" });
}

describe("choosing people on the map", () => {
  let root: Root;
  let owner: string;
  let ids: Record<"Ana" | "Bo" | "Đức", string>;
  const requests = vi.fn(async (url: string, init?: RequestInit) => {
    const request = () => new NextRequest(`http://localhost${url}`, { method: init?.method, body: init?.body as string });
    if (url === "/api/explore/map") return getMap(request());
    if (url === "/api/explore/audience") return countAudience(request());
    if (url === "/api/launches") return createLaunch(request());
    if (url.endsWith("/explore")) return Response.json({}, { status: 404 });
    return Response.json({ total: 4 });
  });

  beforeEach(async () => {
    resetCoreTables();
    vi.clearAllMocks();
    vi.stubGlobal("fetch", requests);
    vi.stubGlobal("ResizeObserver", class {
      constructor(private readonly callback: (entries: unknown[]) => void) {}
      observe() {
        this.callback([{ contentRect: { width: 800, height: 600 } }]);
      }
      unobserve() {}
      disconnect() {}
    });
    const add = (name: string) => createContact({ name, platform: "x", platformUserId: name }).id;
    owner = add("Olivia Owner");
    updateContact(owner, { isSelf: true });
    ids = { Ana: add("Ana"), Bo: add("Bo"), "Đức": add("Đức") };
    for (const id of Object.values(ids)) link(id, "contact", owner);
    const robotics = upsertNiche({ name: "Robotics" });
    link(ids.Ana, "niche", robotics.id);
    link(ids["Đức"], "niche", robotics.id);
    const container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    await act(async () => root.render(createElement(ExploreMapView)));
  });
  afterEach(() => {
    act(() => root.unmount());
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
  });

  const map = () => canvas.props as CanvasProps;
  const click = (id: string) => act(async () => map().onContactClick(id));
  const button = (name: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === name);
  const press = (name: string) => act(async () => button(name)!.click());
  const dialog = () => document.querySelector('[role="dialog"]');
  const announced = () => document.querySelector('[role="status"]')!.textContent;
  const type = (selector: string, value: string) =>
    act(async () => {
      const input = dialog()!.querySelector<HTMLInputElement>(selector)!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const saved = () => listLaunches({ includeLocalOnly: true }).data;

  it("a click chooses and takes back only while choosing is on; else it opens the contact", async () => {
    await press("Choose people");
    await click(ids.Ana);
    await click(ids.Bo);
    await click(ids.Ana);
    await click(owner);
    expect([...map().chosen.keys()]).toEqual([ids.Bo]);
    expect(announced()).toBe("1 person chosen.");
    expect(dialog()).toBeNull();

    await press("Choose people");
    await click(ids.Ana);
    expect(dialog()).not.toBeNull();
    expect([...map().chosen.keys()]).toEqual([ids.Bo]);
    expect(announced()).toBe("1 person chosen.");
  });

  it("an area adds everyone in it but the owner, and then the map moves again", async () => {
    await press("Choose people");
    expect(map().onAreaDrawn).toBeNull();
    await click(ids.Bo);
    await press("Draw an area");
    await act(async () => map().onAreaDrawn!([]));
    expect(map().onAreaDrawn).not.toBeNull();
    await act(async () => map().onAreaDrawn!([owner, ids.Ana, ids.Bo]));
    expect([...map().chosen.keys()]).toEqual([ids.Bo, ids.Ana]);
    expect(map().onAreaDrawn).toBeNull();

    await press("Clear");
    expect(map().chosen.size).toBe(0);
    expect(announced()).toBe("0 people chosen.");
  });

  it("the list finds people by name and niche and chooses all that it shows", async () => {
    await press("Choose people");
    await press("List");
    const rows = () => [...dialog()!.querySelectorAll("li")].map((row) => row.textContent);
    expect(rows()).toEqual(["AnaRobotics", "Bo", "ĐứcRobotics"]);
    await type("input", "duc");
    expect(rows()).toEqual(["ĐứcRobotics"]);
    await type("input", "robot");
    await press("Choose all 2 shown");
    await act(async () => dialog()!.querySelector<HTMLElement>('[role="checkbox"]')!.click());
    expect([...map().chosen.keys()]).toEqual([ids["Đức"]]);
    expect(dialog()!.textContent).toContain("1 person chosen");
  });

  it("saves exactly the chosen people on Create and nothing before", async () => {
    await press("Choose people");
    await click(ids.Bo);
    await click(ids.Ana);
    await press("New launch for 2 people");
    expect(dialog()!.textContent).toContain("For the people you chose: 2 people now.");
    expect(dialog()!.textContent).not.toContain("You chose 2");
    await type("#launch-name", "Spring launch");
    expect(saved()).toEqual([]);
    await press("Create");
    expect(saved().map(({ name, status, audienceSpec }) => [name, status, JSON.parse(audienceSpec!)])).toEqual([
      ["Spring launch", "draft", { contactIds: [ids.Bo, ids.Ana] }],
    ]);
    expect(router.push).toHaveBeenCalledWith(`/dashboard/launches/${saved()[0].id}`);
  });

  it("the dialog counts who is left, and Cancel keeps the choice", async () => {
    await press("Choose people");
    for (const id of Object.values(ids)) await click(id);
    archiveContact(ids.Ana, "test");
    deleteContact(ids.Bo);
    await press("New launch for 3 people");
    expect(dialog()!.textContent).toContain(
      "For the people you chose: 1 person now. You chose 3; since then, some were merged, archived or deleted.",
    );
    await press("Cancel");
    expect(saved()).toEqual([]);
    expect(map().chosen.size).toBe(3);
  });

  it("keeps the choice when the map is loaded again, without a person who became the owner", async () => {
    await press("Choose people");
    await click(ids.Ana);
    await click(ids.Bo);
    updateContact(owner, { isSelf: false });
    updateContact(ids.Bo, { isSelf: true });
    link(ids["Đức"], "contact", ids.Bo);
    await act(async () => picker.onOwnerChanged());
    expect([...map().chosen.keys()]).toEqual([ids.Ana]);
    expect(button("New launch for 1 person")).toBeDefined();

    // Ana doesn't know the new owner: she is off the map, still chosen, and can be taken back in the list.
    await press("Choose people");
    await press("List");
    const rows = [...dialog()!.querySelectorAll("li")].map((row) => row.textContent);
    expect(rows[0]).toBe("AnaNot on the map now");
    expect(rows).toHaveLength(3);
  });
});
