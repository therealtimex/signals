// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventsListClient } from "@/app/dashboard/events/events-list-client";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

describe("events list search box (PR #594 review)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  });

  async function render(currentSearch: string | undefined) {
    await act(async () => {
      root.render(
        createElement(EventsListClient, {
          events: [],
          total: 0,
          page: 1,
          pageSize: 20,
          currentSearch,
          includeLocalOnly: false,
          hasAnyEvents: true,
        }),
      );
    });
  }

  function searchBox() {
    return container.querySelector<HTMLInputElement>('input[aria-label="Search events"]')!;
  }

  it("follows the URL's search after navigation (back, forward or another filter)", async () => {
    await render("alpha");
    expect(searchBox().value).toBe("alpha");
    // Navigation re-renders the same client with new props; the box must not keep the old query.
    await render("beta");
    expect(searchBox().value).toBe("beta");
    await render(undefined);
    expect(searchBox().value).toBe("");
  });
});
