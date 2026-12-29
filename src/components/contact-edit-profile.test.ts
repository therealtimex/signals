// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { NextRequest } from "next/server";
import { PUT } from "@/app/api/contacts/[id]/route";
import { ContactDetailClient } from "@/app/dashboard/contacts/[id]/contact-detail-client";
import { getContactExploreCard } from "@/lib/db/queries/contact-explore";
import { createContactEmployment, listContactEmployments } from "@/lib/db/queries/contact-employments";
import { createOrg } from "@/lib/db/queries/orgs";
import { createContact, getContactById, updateContact } from "@/lib/db/queries/contacts";
import { createIdentity } from "@/lib/db/queries/identities";
import { resetCoreTables } from "@/test/db";

const router = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => "/dashboard/contacts/c1",
}));

const SENTENCE =
  "Not saved. This contact has no account to keep it on. Add one under Identities & Channels.";

function field(id: string) {
  return document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement | null;
}

async function type(id: string, value: string) {
  const input = field(id)!;
  const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function click(label: string) {
  const scope = document.querySelector('[role="dialog"]') ?? document;
  const button = Array.from(scope.querySelectorAll("button")).find(
    (candidate) => candidate.textContent?.trim() === label,
  );
  expect(button, label).toBeTruthy();
  await act(async () => button!.click());
}

describe("editing a contact's profile fields (#754)", () => {
  let container: HTMLDivElement;
  let root: Root;
  const sent: Array<Record<string, unknown>> = [];
  /** While set, a save waits for it before it reaches the route. */
  let hold: Promise<void> | undefined;
  /** While set, it answers a save in place of the route. */
  let answer: (() => Promise<unknown>) | undefined;

  /** Render the page the way a load does: from what is stored now. */
  async function load(id: string) {
    await act(async () => {
      root.render(createElement(ContactDetailClient, {
        key: Math.random(),
        contact: getContactById(id)!,
        tasks: [],
        explore: getContactExploreCard(id)!,
      }));
    });
  }

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    resetCoreTables();
    sent.length = 0;
    hold = undefined;
    answer = undefined;
    router.refresh.mockReset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    // The form's save goes to the real route; every other request of the page stays empty.
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const id = /^\/api\/contacts\/([^/]+)$/.exec(url)?.[1];
      if (!id || init?.method !== "PUT") return { ok: false, status: 404, json: async () => ({}) };
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      sent.push(body);
      await hold;
      if (answer) return answer();
      return PUT({ json: async () => body } as unknown as NextRequest, { params: Promise.resolve({ id }) });
    }));
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.replaceChildren();
    vi.unstubAllGlobals();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  });

  it("shows the saved values after a reload", async () => {
    const { id } = createContact({ name: "Test Person" });
    createIdentity({ contactId: id, platform: "x", platformUserId: "form-x", isPrimary: 1, bio: "Old bio" });
    await load(id);
    await click("Edit");
    await type("bio", "Typed bio");
    await type("headline", "Typed headline");
    await click("Save changes");

    expect(field("bio")).toBeNull();
    expect(router.refresh).toHaveBeenCalledTimes(1);

    await load(id);
    expect(container.textContent).toContain("Typed bio");
    expect(container.textContent).toContain("Typed headline");
    expect(container.textContent).not.toContain("Old bio");
  });

  it.each([["one of two", 1], ["both", 2]])("deletes a job whose row is removed: %s", async (_what, cleared) => {
    const { id } = createContact({ name: "Test Person" });
    for (const [name, startedAt] of [["Acme", 200], ["Birch", 100]] as const)
      createContactEmployment({ contactId: id, orgId: createOrg({ name, source: "test" }).id, title: name, startedAt, source: "test" });
    const shown = getContactById(id)!.employments.map(({ title }) => title);
    await load(id);
    await click("Edit");
    for (let row = 0; row < cleared; row += 1) await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Remove role 1"]')!.click());
    await click("Save changes");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(listContactEmployments(id).map(({ title }) => title)).toEqual(shown.slice(cleared));
  });

  it.each<[string, { name: string; firstName?: string; lastName?: string }, [string, string][], Record<string, string> | null, string]>([
    ["gets a last name and loses the first one", { name: "Ida", firstName: "Ida" }, [["lastName", "Reed"], ["firstName", ""]],
      { name: "Reed", firstName: "", lastName: "Reed" }, "Reed"],
    ["changes both", { name: "Ada King", firstName: "Ada", lastName: "King" }, [["firstName", "Ida"], ["lastName", "Reed"]],
      { name: "Ida Reed", firstName: "Ida", lastName: "Reed" }, "Ida Reed"],
    ["changes one, with spaces around it", { name: "Ida King", firstName: "Ida", lastName: "King" }, [["lastName", " Reed "]],
      { name: "Ida Reed", lastName: "Reed" }, "Ida Reed"],
    ["empties both", { name: "Ida Reed", firstName: "Ida", lastName: "Reed" }, [["firstName", ""], ["lastName", " "]], null, "Ida Reed"],
    ["empties the only one, beside a stored space", { name: "Ida", firstName: "Ida", lastName: " " }, [["firstName", ""]], null, "Ida"],
  ])("the name of a contact whose edit %s", async (_what, contact, typed, names, stored) => {
    const { id } = createContact(contact);
    await load(id);
    await click("Edit");
    for (const [name, value] of typed) await type(name, value);
    await click("Save changes");
    expect(sent).toEqual(names ? [names] : []);
    expect(getContactById(id)!.name).toBe(stored);
    expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toBe(names ? undefined : "Enter a first or last name.");
    if (names) return;
    await type("firstName", "Ada");
    await click("Save changes");
    expect([getContactById(id)!.name.trim(), document.querySelector('[role="dialog"]')]).toEqual(["Ada", null]);
  });

  it("an edit that leaves the name alone sends none, also for a contact without first and last name", async () => {
    const { id } = createContact({ name: "Birch" });
    updateContact(id, { firstName: "", lastName: "" });
    createIdentity({ contactId: id, platform: "x", platformUserId: "form-x", isPrimary: 1 });
    await load(id);
    await click("Edit");
    await type("headline", "Typed headline");
    await click("Save changes");
    expect(sent).toEqual([{ headline: "Typed headline" }]);
    expect([getContactById(id)!.name, field("headline")]).toEqual(["Birch", null]);
  });

  it("stays open and says which fields were not saved when the contact has no account", async () => {
    const { id } = createContact({ name: "Test Person" });
    await load(id);
    await click("Edit");
    await type("bio", "Typed bio");
    await type("firstName", "Renamed");
    await click("Save changes");

    expect(getContactById(id)).toMatchObject({ firstName: "Renamed", bio: null });
    expect(router.refresh).toHaveBeenCalledTimes(1);
    expect(field("bio")?.value).toBe("Typed bio");
    const note = document.getElementById(field("bio")!.getAttribute("aria-describedby")!);
    expect(note?.textContent).toBe(SENTENCE);
    expect(field("headline")?.getAttribute("aria-describedby")).toBeNull();
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      "Not saved: bio. See the note under each field.",
    );

    // Saving again sends only what is still unsaved.
    await click("Save changes");
    expect(sent[1]).toEqual({ bio: "Typed bio" });
    expect(document.querySelector('[role="alert"]')).toBeTruthy();
  });

  it("keeps what was typed during a save that leaves the form open", async () => {
    const { id } = createContact({ name: "Test Person" });
    await load(id);
    await click("Edit");
    await type("bio", "Typed bio");
    await type("firstName", "Renamed");
    let release!: () => void;
    hold = new Promise((resolve) => { release = resolve; });
    await click("Save changes");
    await type("bio", "Longer bio");
    await type("tags", "vip");
    await act(async () => {
      release();
      await vi.waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(1));
    });
    expect(sent[0]).toEqual({ bio: "Typed bio", firstName: "Renamed", name: "Renamed Person" });
    expect(field("tags")?.value).toBe("vip");

    // The page still shows both, so the next save must send both, and not the saved name.
    await click("Save changes");
    expect(sent[1]).toEqual({ bio: "Longer bio", tags: '["vip"]' });
  });

  it("drops an unsaved value when the form is closed", async () => {
    const { id } = createContact({ name: "Test Person" });
    await load(id);
    await click("Edit");
    await type("bio", "Typed bio");
    await click("Save changes");
    await click("Close");
    await click("Edit");
    expect(field("bio")?.value).toBe("");
    expect(document.querySelector('[role="alert"]')).toBeNull();

    await type("lastName", "Changed");
    await click("Save changes");
    expect(sent[1]).toEqual({ lastName: "Changed", name: "Test Changed" });
    expect(field("bio")).toBeNull();
  });

  const alerts = () =>
    Array.from(document.querySelectorAll('[role="alert"]')).map((alert) => alert.textContent);
  const json = (status: number, body: unknown) => async () => Response.json(body, { status });

  it.each([
    ["a refused value (400)", json(400, { error: "Employment not found: e1" }),
      "Could not save the contact: Employment not found: e1"],
    ["a server fault (500)", json(500, { error: "Internal server error" }),
      "Could not save the contact: Internal server error"],
    ["an answer without a message (500)", async () => new Response("<html>Error</html>", { status: 500 }),
      "Could not save the contact. Try again."],
    ["a gateway's answer (502)", async () => new Response("<html>Bad gateway</html>", { status: 502 }),
      "Could not reach Signals. Check that it is running and try again."],
    ["a lost connection", async () => { throw new TypeError("Failed to fetch"); },
      "Could not reach Signals. Check that it is running and try again."],
  ])("after %s shows why, keeps the text and can save again", async (_case, failure, message) => {
    const { id } = createContact({ name: "Test Person" });
    createIdentity({ contactId: id, platform: "x", platformUserId: "form-x", isPrimary: 1, bio: "Old bio" });
    await load(id);
    await click("Edit");
    await type("bio", "Typed bio");
    answer = failure;
    await click("Save changes");

    expect(alerts()).toEqual([message]);
    // Next to the button, not at the top of a long form.
    const footer = document.querySelector('[data-slot="sheet-footer"]');
    expect(footer?.previousElementSibling?.getAttribute("role")).toBe("alert");
    expect(field("bio")?.value).toBe("Typed bio");
    expect(router.refresh).not.toHaveBeenCalled();
    expect(getContactById(id)?.bio).toBe("Old bio");

    // Text typed after the failure is sent together with what the failed save held.
    await type("headline", "Typed headline");
    answer = undefined;
    await click("Save changes");
    expect(sent[1]).toEqual({ bio: "Typed bio", headline: "Typed headline" });
    expect(getContactById(id)).toMatchObject({ bio: "Typed bio", headline: "Typed headline" });
    expect(alerts()).toEqual([]);
    expect(field("bio")).toBeNull();
    expect(router.refresh).toHaveBeenCalledTimes(1);
  });

  it("names the field the route refuses, and saves once it is filled", async () => {
    const { id } = createContact({ name: "Solo" });
    await load(id);
    await click("Edit");
    await type("firstName", "Solo B");
    answer = json(400, { error: [{ message: "String must contain at least 1 character(s)", path: ["name"] }] });
    await click("Save changes");
    expect(alerts()).toEqual([
      "Could not save the contact: String must contain at least 1 character(s) (name)",
    ]);

    answer = undefined;
    await type("firstName", "Sole");
    await click("Save changes");
    expect(alerts()).toEqual([]);
    expect(getContactById(id)?.name).toBe("Sole");
  });

  it("a role without a company isn't left out without a word, and one whose company was taken out isn't deleted", async () => {
    const { id } = createContact({ name: "Ida Reed", company: "Alder", title: "CEO" });
    await load(id);
    await click("Edit");
    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Clear organization"]')!.click());
    await click("Add Role");
    await type("employment-row-1-title", "Chair");
    await click("Save changes");
    expect(alerts()).toEqual(["Choose a company for role 1 from its list, or remove that role. Choose a company for role 2 from its list, or remove that role."]);
    expect([sent, getContactById(id)!.company]).toEqual([[], "Alder"]);
    // The question goes once the rows have changed.
    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Remove role 2"]')!.click());
    expect(alerts()).toEqual([]);
    // The next form starts with what is stored.
    await click("Close");
    await click("Edit");
    await type("lastName", "King");
    await click("Save changes");
    expect([alerts(), getContactById(id)!.name, getContactById(id)!.company]).toEqual([[], "Ida King", "Alder"]);
  });

  it("drops the message while it saves again and when the form is closed", async () => {
    const { id } = createContact({ name: "Test Person" });
    await load(id);
    await click("Edit");
    await type("lastName", "Changed");
    answer = json(500, { error: "Internal server error" });
    await click("Save changes");
    expect(alerts()).toHaveLength(1);

    let release!: () => void;
    hold = new Promise((resolve) => { release = resolve; });
    await click("Save changes");
    expect(alerts()).toEqual([]);
    release();
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(alerts()).toHaveLength(1);
    });

    await click("Close");
    await click("Edit");
    expect(alerts()).toEqual([]);
  });

  describe("closed and opened again while a save is still running", () => {
    /** Saves are held until released, each on its own. */
    function holdSave() {
      let release!: () => void;
      hold = new Promise((resolve) => { release = resolve; });
      return release;
    }

    const saveButton = () =>
      Array.from(document.querySelectorAll<HTMLButtonElement>('[data-slot="sheet-footer"] button')).at(-1)!;

    /** Lets the held save get its answer, and waits until the form opened again can save. */
    async function finish(release: () => void) {
      expect(saveButton()).toMatchObject({ disabled: true, textContent: "Saving..." });
      release();
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(saveButton()).toMatchObject({ disabled: false, textContent: "Save changes" });
      });
    }

    async function reopenDuringSave(id: string) {
      await load(id);
      await click("Edit");
      await type("bio", "First bio");
      const release = holdSave();
      await click("Save changes");
      expect(saveButton().disabled).toBe(true);
      await click("Close");
      await click("Edit");
      return release;
    }

    function contactWithAccount() {
      const { id } = createContact({ name: "Test Person" });
      createIdentity({ contactId: id, platform: "x", platformUserId: "form-x", isPrimary: 1, bio: "Old bio" });
      return id;
    }

    it.each([
      ["refused", json(400, { error: "Employment not found: e1" })],
      ["lost", async () => { throw new TypeError("Failed to fetch"); }],
    ])("shows nothing about the old save when it is %s", async (_case, failure) => {
      const release = await reopenDuringSave(contactWithAccount());
      await type("headline", "Typed headline");
      answer = failure;
      await finish(release);
      expect(alerts()).toEqual([]);
      expect(field("headline")?.value).toBe("Typed headline");

      answer = undefined;
      hold = undefined;
      await click("Save changes");
      expect(sent[1]).toEqual({ headline: "Typed headline" });
      expect(field("headline")).toBeNull();
    });

    it.each([
      ["worked", undefined, "First bio", 1],
      ["failed", json(500, { error: "Internal server error" }), "Old bio", 0],
    ])("sends a newer value only after the old save has %s, and keeps it", async (_case, old, bio, refreshes) => {
      const id = contactWithAccount();
      const release = await reopenDuringSave(id);
      await type("bio", "Second bio");
      await act(async () => saveButton().click());
      expect(sent).toEqual([{ bio: "First bio" }]);

      answer = old;
      await finish(release);
      expect(sent).toHaveLength(1);
      expect(getContactById(id)?.bio).toBe(bio);
      expect(router.refresh).toHaveBeenCalledTimes(refreshes);
      expect(alerts()).toEqual([]);
      expect(field("bio")?.value).toBe("Second bio");

      answer = undefined;
      hold = undefined;
      await click("Save changes");
      expect(sent).toEqual([{ bio: "First bio" }, { bio: "Second bio" }]);
      expect(getContactById(id)?.bio).toBe("Second bio");
      expect(field("bio")).toBeNull();
      expect(router.refresh).toHaveBeenCalledTimes(refreshes + 1);
    });

    it.each([
      ["saved everything", contactWithAccount, "First bio"],
      ["could not store a field", () => createContact({ name: "Test Person" }).id, null],
    ])("stays open with what was typed when the old save %s", async (_case, create, bio) => {
      const id = create();
      const release = await reopenDuringSave(id);
      await type("lastName", "Changed");
      await finish(release);
      expect(getContactById(id)?.bio).toBe(bio);
      expect(router.refresh).toHaveBeenCalledTimes(1);
      expect(alerts()).toEqual([]);
      expect(field("lastName")?.value).toBe("Changed");

      hold = undefined;
      await click("Save changes");
      expect(sent[1]).toEqual({ lastName: "Changed", name: "Test Changed" });
      expect(getContactById(id)?.name).toBe("Test Changed");
      expect(field("lastName")).toBeNull();
    });
  });
});
