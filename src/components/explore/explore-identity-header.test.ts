// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ExploreIdentityHeader } from "@/components/explore/explore-identity-header";
import { selectPrimaryIdentity } from "@/components/explore/explore-utils";
import { db } from "@/lib/db/client";
import { getContactExploreCard } from "@/lib/db/queries/contact-explore";
import { createContact } from "@/lib/db/queries/contacts";
import { createIdentity } from "@/lib/db/queries/identities";
import { contactIdentities } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";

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

describe("ExploreIdentityHeader with a primary account that holds only spaces", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    resetCoreTables();
    // Loads at once, so the picture the header chose is in the page.
    vi.stubGlobal("Image", function FakeImage() {
      const image = document.createElement("img");
      Object.defineProperty(image, "complete", { value: true });
      Object.defineProperty(image, "naturalWidth", { value: 1 });
      return image;
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  /** Renders the card the way the Explore drawer does: from what is stored. */
  async function renderStored(id: string) {
    const explore = getContactExploreCard(id)!;
    await act(async () => {
      root.render(createElement(ExploreIdentityHeader, {
        contact: explore.contact,
        primaryIdentity: selectPrimaryIdentity(explore.identities),
        relationship: explore.relationship,
        org: explore.org,
      }));
    });
  }

  const BLANK = "   ";
  /** Inserted as it is, because createIdentity drops blank text. A sync or older data can hold it. */
  function insertPrimary(contactId: string, values: Partial<typeof contactIdentities.$inferInsert> = {}) {
    db.insert(contactIdentities).values({
      id: "primary-account", contactId, platform: "x", platformUserId: "primary-x", isPrimary: 1,
      displayName: BLANK, location: BLANK, bio: BLANK, avatarUrl: BLANK, ...values,
    }).run();
  }

  it("shows the location given when the contact was created", async () => {
    const { id } = createContact({
      name: "Jane Doe", metadata: JSON.stringify({ contactProfile: { location: "Test City" } }),
    });
    insertPrimary(id);
    await renderStored(id);
    expect(container.textContent).toContain("Test City");
  });

  it("shows the name, location and picture found elsewhere, and no empty bio line", async () => {
    const { id } = createContact({ name: "Jane Doe" });
    insertPrimary(id);
    createIdentity({
      contactId: id, platform: "linkedin", platformUserId: "jane-doe",
      location: "Other City", avatarUrl: "https://example.test/jane.png",
    });
    await renderStored(id);
    expect(container.querySelector("span.font-medium")?.textContent).toBe("Jane Doe");
    expect(container.textContent).toContain("Other City");
    expect(container.querySelector("img")?.getAttribute("src")).toBe("https://example.test/jane.png");
    expect(container.querySelector("p")).toBeNull();
  });

  it.each([
    ["file:///private/jane.png", "https://example.test/jane.png"],
    ["https://", "https://example.test/jane.png"],
    ["//?", "https://example.test/jane.png"],
    ["// bad host/a", "https://example.test/jane.png"],
    ["//host/a.png", "//host/a.png"],
    ["/api/media/asset-1", "/api/media/asset-1"],
  ])("with %s stored on the primary account shows the picture %s", async (avatarUrl, shown) => {
    const { id } = createContact({ name: "Jane Doe" });
    insertPrimary(id, { avatarUrl });
    createIdentity({
      contactId: id, platform: "linkedin", platformUserId: "jane-doe", avatarUrl: "https://example.test/jane.png",
    });
    await renderStored(id);
    expect(container.querySelector("img")?.getAttribute("src")).toBe(shown);
  });

  it("keeps the primary account's own values when it has them", async () => {
    const { id } = createContact({ name: "Jane Doe" });
    insertPrimary(id, {
      displayName: "Jane on X", location: "X City", bio: "X bio", avatarUrl: "https://example.test/x.png",
    });
    createIdentity({
      contactId: id, platform: "linkedin", platformUserId: "jane-doe",
      location: "Other City", avatarUrl: "https://example.test/jane.png",
    });
    await renderStored(id);
    expect(container.querySelector("span.font-medium")?.textContent).toBe("Jane on X");
    expect(container.textContent).toContain("X City");
    expect(container.querySelector("img")?.getAttribute("src")).toBe("https://example.test/x.png");
    expect(container.querySelector("p")?.textContent).toBe("X bio");
  });
});
