// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { NextRequest } from "next/server";
import { GET as getLaunch, PUT as updateLaunch } from "@/app/api/launches/[id]/route";
import { POST as createLaunch } from "@/app/api/launches/route";
import LaunchDetailPage from "@/app/dashboard/launches/[id]/page";
import LaunchesPage from "@/app/dashboard/launches/page";
import SimulationRunDetailPage from "@/app/dashboard/simulations/[id]/page";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { archiveContact, createContact, deleteContact } from "@/lib/db/queries/contacts";
import { mergeContacts } from "@/lib/contacts/dedupe/merge";
import { upsertGraphEdge } from "@/lib/db/queries/graph";
import { listLaunches, upsertLaunch } from "@/lib/db/queries/launches";
import { upsertNiche } from "@/lib/db/queries/niches";
import { createSimulationRun } from "@/lib/db/queries/simulations";
import { upsertVariant } from "@/lib/db/queries/variants";
import { getNewLaunchHref } from "@/lib/launches-display";
import { resetCoreTables } from "@/test/db";
import { deleteContactLeavingLinks } from "@/test/links-of-deleted-contact";

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }));
const address = vi.hoisted(() => ({ params: new URLSearchParams() }));
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  useSearchParams: () => address.params,
  notFound: () => {
    throw new Error("not found");
  },
}));

let people = 0;
function seedNiche(name: string, members: number) {
  const niche = upsertNiche({ name });
  for (let i = 0; i < members; i++) {
    const contact = createContact({ name: `Person ${++people}`, platform: "x", platformUserId: `p-${people}` });
    upsertGraphEdge({
      edgeType: "belongs_to_niche",
      srcType: "contact",
      srcId: contact.id,
      dstType: "niche",
      dstId: niche.id,
      source: "test",
    });
  }
  return niche;
}

describe("a launch for a niche of the Explore map", () => {
  let container: HTMLDivElement;
  let root: Root;
  const post = vi.fn((_url: string, init: RequestInit) =>
    createLaunch(new NextRequest("http://localhost/api/launches", { method: "POST", body: String(init.body) })),
  );

  beforeEach(() => {
    resetCoreTables();
    vi.clearAllMocks();
    address.params = new URLSearchParams();
    vi.stubGlobal("fetch", post);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
  });

  const show = (page: ReactNode) => act(async () => root.render(page));
  const openFor = async (nicheId: string) => {
    address.params = new URL(getNewLaunchHref(nicheId), "http://localhost").searchParams;
    await show(await LaunchesPage({ searchParams: Promise.resolve(Object.fromEntries(address.params)) }));
  };
  const showLaunch = async (id: string) =>
    show(await LaunchDetailPage({ params: Promise.resolve({ id }) }));
  const showRun = async (id: string) =>
    show(await SimulationRunDetailPage({ params: Promise.resolve({ id }) }));
  const dialog = () => document.querySelector('[role="dialog"]');
  const press = (name: string) =>
    act(async () => [...dialog()!.querySelectorAll("button")].find((b) => b.textContent === name)!.click());
  const pressOnPage = (name: string) =>
    act(async () => [...container.querySelectorAll("button")].find((b) => b.textContent === name)!.click());
  const field = (id: string) => dialog()!.querySelector<HTMLInputElement | HTMLTextAreaElement>(`#launch-${id}`)!;
  const type = (id: string, value: string) =>
    act(async () => {
      const input = field(id);
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const typeName = (value: string) => type("name", value);
  const saved = () => listLaunches({ includeLocalOnly: true, pageSize: 100 }).data;

  it("saves the niche on Create and not before, and its page and its run say it in words", async () => {
    const niche = seedNiche("Robotics & more", 3);
    await openFor(niche.id);
    expect(dialog()!.textContent).toContain(
      "For the niche “Robotics & more”: 3 people now, including any the map doesn’t show.",
    );
    // A launch's name reaches agents, also after the niche became private: it isn't filled in.
    expect(dialog()!.querySelector<HTMLInputElement>("#launch-name")!.value).toBe("");
    await typeName("Spring launch");
    expect(saved()).toEqual([]);
    expect(post).not.toHaveBeenCalled();

    await press("Create");
    const [launch] = saved();
    expect(launch).toMatchObject({ name: "Spring launch", status: "draft", audienceSpec: JSON.stringify({ nicheIds: [niche.id] }) });
    expect(dialog()).toBeNull();
    // Replaced, so that going back leads to the map and not to the dialog.
    expect(router.replace).toHaveBeenLastCalledWith(`/dashboard/launches/${launch.id}`);
    expect(router.push).not.toHaveBeenCalled();

    await showLaunch(launch.id);
    expect(container.textContent).toContain("Robotics & more");
    expect(container.textContent).toContain("3 people now");
    expect(container.textContent).toContain("A simulation takes all of them, unless");
    expect(container.textContent).not.toContain(niche.id);

    const variant = upsertVariant({ launchId: launch.id, label: "A", body: "Copy" });
    const { run } = createSimulationRun({ variantId: variant.id });
    await showRun(run.id);
    expect(container.textContent).toContain("Audience: 3 people from this niche");
    expect(container.textContent).toContain("Robotics & more");
    expect(container.textContent).not.toContain("Population spec");
  });

  it("closes without saving", async () => {
    await openFor(seedNiche("Robotics", 1).id);
    expect(dialog()!.textContent).toContain("1 person now");
    await typeName("Not this one");
    await press("Cancel");
    expect(dialog()).toBeNull();
    expect(saved()).toEqual([]);
    expect(router.replace.mock.calls).toEqual([["/dashboard/launches"]]);
  });

  it("says when a niche has nobody a simulation could take, and still makes the launch", async () => {
    await openFor(seedNiche("Empty", 0).id);
    expect(dialog()!.textContent).toContain("it has no people now, so a simulation would have nobody to take.");
    await typeName("For later");
    await press("Create");
    await showLaunch(saved()[0].id);
    expect(container.textContent).toContain("0 people now");
    expect(container.textContent).not.toContain("A simulation takes");
  });

  it("opens nothing for a niche that became private, and doesn't name it", async () => {
    const niche = seedNiche("Secret circle", 1);
    upsertNiche({ id: niche.id, name: niche.name, scope: "local_only" });
    await openFor(niche.id);
    expect(dialog()).toBeNull();
    expect(container.textContent).toContain("A launch can’t be made for this niche any more.");
    expect(container.textContent).not.toContain("Secret circle");
  });

  it("names a niche that became private on the user's page only", async () => {
    const niche = seedNiche("Secret circle", 2);
    const launch = upsertLaunch({ name: "Launch", audienceSpec: { nicheIds: [niche.id] } });
    const variant = upsertVariant({ launchId: launch.id, label: "A", body: "Copy" });
    upsertNiche({ id: niche.id, name: niche.name, scope: "local_only" });
    await showLaunch(launch.id);
    expect(container.textContent).toContain("Secret circlePrivate");
    expect(container.textContent).toContain("A simulation takes all of them");

    const answers = [
      await (await getLaunch(new NextRequest("http://localhost"), { params: Promise.resolve({ id: launch.id }) })).json(),
      await invokeAgentTool("query_launches", {}),
      await invokeAgentTool("create_simulation_run", { variantId: variant.id }),
    ];
    expect(JSON.stringify(answers)).toContain(niche.id);
    expect(JSON.stringify(answers)).not.toContain("Secret circle");
  });

  it("keeps the audience and the other fields when the launch is edited", async () => {
    const niche = seedNiche("Robotics", 1);
    const launch = upsertLaunch({
      name: "Launch",
      brief: "Why now",
      status: "ready",
      primaryPlatform: "x",
      scope: "local_only",
      audienceSpec: { nicheIds: [niche.id] },
    });
    vi.stubGlobal("fetch", (_url: string, init: RequestInit) =>
      updateLaunch(new NextRequest("http://localhost", { method: "PUT", body: String(init.body) }), {
        params: Promise.resolve({ id: launch.id }),
      }),
    );
    await showLaunch(launch.id);
    await pressOnPage("Edit");
    expect(dialog()!.textContent).not.toContain("For the niche");
    await typeName("Renamed");
    await press("Update");
    expect(saved()).toHaveLength(1);
    expect(saved()[0]).toMatchObject({
      name: "Renamed",
      brief: "Why now",
      status: "ready",
      primaryPlatform: "x",
      scope: "local_only",
      audienceSpec: launch.audienceSpec,
    });
    expect(router.refresh).toHaveBeenCalled();
  });

  it("keeps what was typed after an error, and starts afresh when it is opened again", async () => {
    const launch = upsertLaunch({ name: "Launch", brief: "Why now" });
    vi.stubGlobal("fetch", async () => Response.json({ error: "The server said no" }, { status: 500 }));
    await showLaunch(launch.id);
    await pressOnPage("Edit");
    await type("name", "Other name");
    await type("brief", "Other brief");
    await press("Update");
    expect(dialog()!.textContent).toContain("The server said no");
    expect([field("name").value, field("brief").value]).toEqual(["Other name", "Other brief"]);
    await press("Cancel");
    await pressOnPage("Edit");
    expect(dialog()!.textContent).not.toContain("The server said no");
    expect([field("name").value, field("brief").value]).toEqual(["Launch", "Why now"]);
  });

  it("says that a simulation takes only a part of a large niche, and shows a stored sample size", async () => {
    const niche = seedNiche("Robotics", 101);
    const page = async (audienceSpec: Record<string, unknown>, scope?: "local_only") => {
      await showLaunch(upsertLaunch({ name: "Launch", audienceSpec, scope }).id);
      return container.textContent!;
    };
    const large = await page({ nicheIds: [niche.id] });
    expect(large).toContain("101 people now");
    expect(large).toContain("A simulation takes 100 of them, chosen at random, unless");
    expect(large).not.toContain("Sample size");
    const sampled = await page({ nicheIds: [niche.id], sampleSize: 500 });
    expect(sampled).toContain("Sample size: 500");
    expect(sampled).toContain("A simulation takes all of them");
    // On a private launch, the page says that simulation is blocked.
    expect(await page({ nicheIds: [niche.id] }, "local_only")).not.toContain("A simulation takes");
  });

  it("counts no deleted contact", async () => {
    const niche = seedNiche("Robotics", 2);
    const gone = createContact({ name: "Gone", platform: "x", platformUserId: "gone" });
    upsertGraphEdge({
      edgeType: "belongs_to_niche", srcType: "contact", srcId: gone.id, dstType: "niche", dstId: niche.id, source: "test",
    });
    deleteContactLeavingLinks(gone.id);
    await openFor(niche.id);
    expect(dialog()!.textContent).toContain("2 people now");
    await showLaunch(upsertLaunch({ name: "Launch", audienceSpec: { nicheIds: [niche.id] } }).id);
    expect(container.textContent).toContain("2 people now");
  });

  it("says in words whom a launch names one by one, on its page and on that of its run", async () => {
    const add = (name: string) => createContact({ name, platform: "x", platformUserId: name }).id;
    const contactIds = Array.from({ length: 13 }, (_, i) => add(`Named ${i + 1}`));
    archiveContact(contactIds[1], "test");
    deleteContact(contactIds[2]);
    const launch = upsertLaunch({ name: "Launch", audienceSpec: { contactIds } });
    const variant = upsertVariant({ launchId: launch.id, label: "A", body: "Copy" });
    await showLaunch(launch.id);
    expect(container.textContent).toContain("11 people, named one by one");
    const rows = (part: Element) => [...part.querySelectorAll("li")].map((row) => row.textContent);
    const others = container.querySelector("details")!;
    expect(rows(others)).toEqual(["Named 12", "Named 13"]);
    expect(others.querySelector("summary")!.textContent).toBe("Show 2 more");
    others.remove();
    expect(rows(container)).toHaveLength(10);
    expect(rows(container).slice(0, 3)).toEqual(["Named 1", "Named 2Archived", "Named 4"]);
    expect(container.querySelector("li a")!.getAttribute("href")).toBe(`/dashboard/contacts/${contactIds[0]}`);
    expect(container.textContent).toContain("1 of the named contacts isn’t in Signals.");
    expect(container.textContent).toContain("Archived and deleted contacts don’t count. A simulation takes all of them");

    await showRun(createSimulationRun({ variantId: variant.id }).run.id);
    expect(container.textContent).toContain("Audience: 11 people, named one by one");
    await showRun(createSimulationRun({ variantId: variant.id, populationSpec: { sampleSize: 5 } }).run.id);
    expect(container.textContent).toContain("Audience: 5 of 11 people named one by one, chosen at random");
    expect(container.textContent).toContain("Sample size: 5");

    // Agents get the IDs, as before, and no names from here.
    const answers = JSON.stringify([
      await (await getLaunch(new NextRequest("http://localhost"), { params: Promise.resolve({ id: launch.id }) })).json(),
      await invokeAgentTool("query_launches", {}),
      await invokeAgentTool("get_writing_context", { launchId: launch.id }),
    ]);
    expect(answers).toContain(contactIds[0]);
    expect(answers).not.toContain("Named 1");
  });

  it("says when nobody is left of the contacts that a launch names", async () => {
    const { id } = createContact({ name: "Gone", platform: "x", platformUserId: "gone" });
    const launch = upsertLaunch({ name: "Launch", audienceSpec: { contactIds: [id], sampleSize: 5 } });
    deleteContact(id);
    await showLaunch(launch.id);
    expect(container.textContent).toContain("0 people, named one by one");
    expect(container.textContent).toContain("Sample size: 5");
    expect(container.textContent).toContain("Nobody is left, so a simulation would have nobody to take.");
    expect(container.textContent).not.toContain("A simulation takes");
  });

  it("promises no simulation of a private launch that names contacts, and says that merged ones count once", async () => {
    const add = (name: string) => createContact({ name, platform: "x", platformUserId: name }).id;
    const contactIds = [add("Ana"), add("Bo")];
    const { id } = upsertLaunch({ name: "Launch", audienceSpec: { contactIds }, scope: "local_only" });
    await showLaunch(id);
    expect(container.textContent).toContain("2 people, named one by one");
    expect(container.textContent).not.toContain("Merged contacts");
    mergeContacts({ primaryContactId: contactIds[0], secondaryContactIds: [contactIds[1]] });
    await showLaunch(id);
    expect(container.textContent).toContain("1 person, named one by one");
    expect(container.textContent).toContain("Merged contacts count once.");
    expect(container.textContent).not.toContain("A simulation takes");
    archiveContact(contactIds[0], "test");
    await showLaunch(id);
    expect(container.textContent).toContain("Nobody is left.");
  });

  it("marks an archived and a merged niche, and shows an ID that belongs to none", async () => {
    const archived = seedNiche("Old circle", 0);
    const merged = seedNiche("Joined circle", 0);
    upsertNiche({ id: archived.id, name: archived.name, status: "archived" });
    upsertNiche({ id: merged.id, name: merged.name, status: "merged" });
    const audienceSpec = { nicheIds: [archived.id, merged.id, "robotics"], sampleSize: 5 };
    const launch = upsertLaunch({ name: "Launch", audienceSpec });
    await showLaunch(launch.id);
    const rows = () => [...container.querySelectorAll("li")].map((row) => row.textContent);
    expect(rows()).toEqual(["Old circleArchived", "Joined circleMerged", "Unknown nicherobotics"]);

    const variant = upsertVariant({ launchId: launch.id, label: "A", body: "Copy" });
    await showRun(createSimulationRun({ variantId: variant.id }).run.id);
    expect(rows()).toEqual(["Old circleArchived", "Joined circleMerged", "Unknown nicherobotics"]);
    expect(container.textContent).toContain("Audience: 0 people from these niches");
    expect(container.textContent).toContain("Sample size: 5");
    expect(container.textContent).not.toContain("These people were chosen");
  });

  it("opens nothing for a repeated parameter", async () => {
    const ids = [seedNiche("One", 1).id, seedNiche("Two", 1).id];
    await show(await LaunchesPage({ searchParams: Promise.resolve({ audienceNiche: ids }) }));
    expect(dialog()).toBeNull();
    expect(container.textContent).not.toContain("any more");
  });

  it("searches by the first of a repeated search", async () => {
    upsertLaunch({ name: "Autumn sample" });
    upsertLaunch({ name: "Winter sample" });
    await show(await LaunchesPage({ searchParams: Promise.resolve({ search: ["autumn", "winter"] }) }));
    expect(container.textContent).toContain("Autumn sample");
    expect(container.textContent).not.toContain("Winter sample");
    expect(container.querySelector<HTMLInputElement>("form input")!.value).toBe("autumn");
  });

  it("drops the niche from the address with a search, a filter, a page or a new launch", async () => {
    for (let i = 0; i < 21; i++) upsertLaunch({ name: `Launch ${i}` });
    await openFor("no-such-niche");
    expect(container.textContent).toContain("any more");
    const next = [...container.querySelectorAll("a")].find((link) => link.getAttribute("href")?.includes("page=2"));
    expect(next?.getAttribute("href")).toBe("/dashboard/launches?page=2");
    await act(async () =>
      container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
    );
    expect(router.push).toHaveBeenLastCalledWith("/dashboard/launches?");
    await act(async () => container.querySelector<HTMLElement>("#include-private")!.click());
    expect(router.push).toHaveBeenLastCalledWith("/dashboard/launches?includeLocalOnly=true");

    await pressOnPage("New launch");
    await typeName("Without a niche");
    await press("Create");
    expect(router.replace).toHaveBeenLastCalledWith("/dashboard/launches?");
    expect(saved().find((launch) => launch.name === "Without a niche")?.audienceSpec).toBe("{}");
  });

  it("shows an audience stored in another form as before", async () => {
    const niche = seedNiche("Robotics", 1);
    const launch = upsertLaunch({ name: "Launch", audienceSpec: { nicheIds: [niche.id], region: "EU" } });
    await showLaunch(launch.id);
    expect(container.textContent).toContain("1 niche(s)");
    expect(container.textContent).toContain(niche.id);
    expect(container.textContent).toContain('"region": "EU"');

    const variant = upsertVariant({ launchId: launch.id, label: "A", body: "Copy" });
    const { run } = createSimulationRun({ variantId: variant.id, populationSpec: { seed: 7 } });
    await showRun(run.id);
    expect(container.textContent).toContain("Population spec");
    expect(container.textContent).toContain('"seed": 7');
  });
});
