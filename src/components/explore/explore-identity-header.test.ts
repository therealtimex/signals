// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ExploreIdentityHeader } from "@/components/explore/explore-identity-header";

const EXPIRED =
  "https://media.licdn.com/dms/image/v2/D4E03AQJaneAsset99/profile-displayphoto-shrink_400_400/0/1?e=1";

/** The image the browser is asked to load. Nothing is fetched: the test says how loading ends. */
let requested: HTMLImageElement[] = [];

describe("ExploreIdentityHeader picture", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    requested = [];
    vi.stubGlobal("Image", function FakeImage() {
      const image = document.createElement("img");
      Object.defineProperty(image, "src", { value: "", writable: true });
      Object.defineProperty(image, "complete", { value: false });
      requested.push(image);
      return image;
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(
        createElement(ExploreIdentityHeader, {
          contact: {
            id: "contact-1",
            name: "Jane Doe",
            headline: null,
            avatarUrl: EXPIRED,
            location: null,
          },
          primaryIdentity: null,
          relationship: null,
          org: null,
        }),
      );
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  const placeholder = () => container.querySelector('[data-slot="avatar-fallback"]')?.textContent;

  it("shows the initial, not a broken image, when the picture can't be loaded", async () => {
    expect(container.querySelector("img")).toBeNull();
    await act(async () => {
      for (const image of requested) image.dispatchEvent(new Event("error"));
    });
    expect(container.querySelector("img")).toBeNull();
    expect(placeholder()).toBe("J");
  });

  it("shows the picture once it has loaded", async () => {
    await act(async () => {
      for (const image of requested) image.dispatchEvent(new Event("load"));
    });
    expect(container.querySelector("img")?.getAttribute("src")).toBe(EXPIRED);
    expect(placeholder()).toBeUndefined();
  });
});
