// @vitest-environment happy-dom

import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExploreMapToolbar } from "@/components/explore/explore-map-toolbar";

const niche = (id: string, label: string, memberCount: number) => ({
  id: `niche:${id}`,
  kind: "niche" as const,
  entityId: id,
  label,
  nicheType: "interest",
  memberCount,
});

describe("ExploreMapToolbar", () => {
  let container: HTMLDivElement;
  let root: Root;
  const onHighlightNiche = vi.fn();
  const onLayersChange = vi.fn();

  function render(changed: Partial<ComponentProps<typeof ExploreMapToolbar>> = {}) {
    act(() =>
      root.render(
        createElement(ExploreMapToolbar, {
          niches: [niche("1", "AI agents", 12), niche("2", "Robotics", 1)],
          highlightedNicheId: "1",
          onHighlightNiche,
          layers: { follows: true, niches: false },
          onLayersChange,
          ...changed,
        }),
      ),
    );
  }
  const chips = () => [...container.querySelectorAll<HTMLElement>("button[aria-pressed]")];
  const switches = () => [...container.querySelectorAll<HTMLElement>('[role="switch"]')];

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.clearAllMocks();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    render();
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("has a chip per niche with its number of members, and says which one is on", () => {
    expect(chips().map((chip) => chip.textContent)).toEqual(["AI agents12 members", "Robotics1 member"]);
    expect(chips().map((chip) => chip.getAttribute("aria-pressed"))).toEqual(["true", "false"]);
    act(() => chips()[1].click());
    expect(onHighlightNiche).toHaveBeenLastCalledWith("2");
    act(() => chips()[0].click());
    expect(onHighlightNiche).toHaveBeenLastCalledWith(null);
  });

  it("gives every chip a border, so that pressing one doesn't move the others", () => {
    expect(chips().map((chip) => chip.classList.contains("border"))).toEqual([true, true]);
  });

  it("has a named switch for each layer that changes only its own", () => {
    const names = switches().map((toggle) => container.querySelector(`label[for="${toggle.id}"]`)?.textContent);
    expect(names).toEqual(["Follows and connections", "Niches"]);
    expect(switches().map((toggle) => toggle.getAttribute("aria-checked"))).toEqual(["true", "false"]);
    act(() => switches()[0].click());
    expect(onLayersChange).toHaveBeenLastCalledWith({ follows: false, niches: false });
    act(() => switches()[1].click());
    expect(onLayersChange).toHaveBeenLastCalledWith({ follows: true, niches: true });
  });

  it("names its groups, and leaves out the chips when there is no niche", () => {
    const groups = () => [...container.querySelectorAll('[role="group"]')].map((group) => group.getAttribute("aria-label"));
    expect(groups()).toEqual(["Highlight a niche", "Lines on the map"]);
    render({ niches: [] });
    expect(groups()).toEqual(["Lines on the map"]);
  });
});
