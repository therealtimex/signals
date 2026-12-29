// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ContactDetailClient } from "@/app/dashboard/contacts/[id]/contact-detail-client";
import DashboardLayout from "@/app/dashboard/layout";
import { AddContactDialog } from "@/components/add-contact-dialog";
import { ContactChannelsSection } from "@/components/contact-channels-section";
import { IdentitiesSection } from "@/components/identities-section";
import { getContactExploreCard } from "@/lib/db/queries/contact-explore";
import { createContact, getContactById } from "@/lib/db/queries/contacts";

const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh, push: vi.fn() }), usePathname: () => "/dashboard/contacts" }));
vi.mock("@/components/app-sidebar", () => ({ AppSidebar: () => null }));
vi.mock("@/components/dashboard-header", () => ({ DashboardHeader: () => null }));
vi.mock("@/components/personality-onboarding-dialog", () => ({ PersonalityOnboardingDialog: () => null }));

const TAKEN = "This platform account is already on a contact or company in Signals.";
const NO_ANSWER = "Signals didn’t answer. Look in Contacts before you try again: the contact may have been created.";
const UNREACHABLE = "Could not reach Signals. Check that it is running and try again.";
const answer = (status: number, body: unknown) => ({ ok: status < 300, status, json: async () => body });
const lost = async () => { throw new TypeError("fetch failed"); };

describe("a save whose form was closed before the answer came", () => {
  let root: Root;
  const fetchMock = vi.fn();
  let settle: ((reply: () => unknown) => void)[] = [];

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    root = createRoot(document.body.appendChild(document.createElement("div")));
    settle = [];
    // Every save waits until the test answers it. What a form or a page only reads is empty.
    fetchMock.mockReset().mockImplementation(() => new Promise((resolve) => settle.push(resolve)).then((reply) => (reply as () => unknown)()));
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      if (init?.method && init.method !== "GET") return fetchMock(url, init);
      return Promise.resolve(answer(url === "/api/health" ? 200 : 404, {}));
    });
  });
  afterEach(async () => {
    for (let left = 10; left > 0 && notices().length > 0; left--) await click("Dismiss");
    act(() => root.unmount());
    document.body.replaceChildren();
    vi.unstubAllGlobals();
  });

  const notices = () => [...document.querySelectorAll('[data-slot="late-notice"]')].map((one) => one.querySelector("p")!.textContent);
  const show = (page: ReactNode) => act(async () => root.render(DashboardLayout({ children: page })));
  const reply = (how: () => unknown) => act(async () => settle.at(-1)!(how));
  const click = (label: string) => act(async () => {
    const isIt = (one: Element) => one.textContent?.trim() === label || one.getAttribute("aria-label")?.split(":")[0] === label;
    [...document.querySelectorAll("button")].filter(isIt).at(-1)!.click();
  });
  const type = (selector: string, value: string) => act(async () => {
    const input = document.querySelector<HTMLInputElement>(selector)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const choosePicture = () => act(async () => {
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", { value: [new File(["a"], "a.png", { type: "image/png" })] });
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  async function saveContact(withPicture = false) {
    await show(createElement(AddContactDialog));
    await click("Add Contact");
    await type("#firstName", "Ida");
    if (withPicture) await choosePicture();
    await click("Save Contact");
  }
  async function sendAccount() {
    await show(createElement(IdentitiesSection, { contactId: "ida", contactName: "Ida Reed", identities: [] }));
    await click("Add identity");
    await type('input[placeholder="Platform user ID"]', "ida-reed");
    await click("Add Identity");
  }
  async function sendChannel(value = "ida@example.com") {
    await show(createElement(ContactChannelsSection, { contactId: "ida", contactName: "Ida Reed", channels: [] }));
    await click("Add channel");
    await type('input[id$="-value"]', value);
    await act(async () => document.querySelector("form")!.requestSubmit());
  }
  async function saveEdit() {
    const { id } = createContact({ name: "Ida Reed" });
    await show(createElement(ContactDetailClient, { contact: getContactById(id)!, tasks: [], explore: getContactExploreCard(id)! }));
    await click("Edit");
    await type("#lastName", "King");
    await click("Save changes");
  }

  const LATE: [string, () => Promise<void>, string, () => unknown, string][] = [
    ["a refused contact", saveContact, "Cancel", () => answer(409, { error: TAKEN }), `New contact Ida: Could not save the contact: ${TAKEN}`],
    ["a contact without an answer", saveContact, "Cancel", lost, `New contact Ida: ${NO_ANSWER}`],
    ["a contact with status 502", saveContact, "Cancel", () => answer(502, null), `New contact Ida: ${NO_ANSWER}`],
    ["a refused account", sendAccount, "Close", () => answer(409, { error: TAKEN }), `Account ida-reed for Ida Reed: Could not add the account: ${TAKEN}`],
    ["an account without an answer", sendAccount, "Close", lost, `Account ida-reed for Ida Reed: ${UNREACHABLE}`],
    ["a refused change of a contact", saveEdit, "Close", () => answer(400, { error: "Too long" }), "Changes to Ida Reed: Could not save the contact: Too long"],
    ["a change without an answer", saveEdit, "Close", lost, `Changes to Ida Reed: ${UNREACHABLE}`],
    ["a change with status 502", saveEdit, "Close", () => answer(502, null), `Changes to Ida Reed: ${UNREACHABLE}`],
    ["a refused address", sendChannel, "Cancel", () => answer(409, {}), "Email ida@example.com for Ida Reed: This contact already has that email address."],
    ["an address without an answer", sendChannel, "Cancel", lost, `Email ida@example.com for Ida Reed: ${UNREACHABLE}`],
    ["an address with status 504", sendChannel, "Cancel", () => answer(504, null), `Email ida@example.com for Ida Reed: ${UNREACHABLE}`],
  ];

  it.each(LATE)("%s: the page says so once, until it is dismissed", async (_what, send, close, how, text) => {
    await send();
    await click(close);
    expect(notices()).toEqual([]);
    await reply(how);
    expect(notices()).toEqual([text]);
    // Another page keeps it.
    await show(createElement("p", null, "Another page"));
    expect(notices()).toEqual([text]);
    await click("Dismiss");
    expect(notices()).toEqual([]);
  });

  it.each(LATE)("%s: the page also says so when the form went with its page", async (_what, send, _close, how, text) => {
    await send();
    await show(createElement("p", null, "Another page"));
    await reply(how);
    expect(notices()).toEqual([text]);
  });

  it.each(LATE)("%s: while the form is open only the form says so", async (_what, send, close, how, text) => {
    await send();
    await reply(how);
    expect(notices()).toEqual([]);
    expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toBe(text.slice(text.indexOf(": ") + 2));
    await click(close);
    expect(notices()).toEqual([]);
  });

  it.each<[string, () => unknown, string]>([
    ["is refused", () => answer(413, { error: "The file is too large" }), "The contact is saved, but the picture is not: The file is too large. You can add a picture on the contact's page."],
    ["gets no answer", lost, "The contact is saved, but its picture may not be: Signals didn’t answer. Look on the contact's page."],
  ])("a picture that %s: the page says so, and links to the contact", async (_what, how, text) => {
    await saveContact(true);
    await click("Cancel");
    await reply(() => answer(201, { id: "contact-123" }));
    expect(notices()).toEqual([]);
    await reply(how);
    expect(notices()).toEqual([`New contact Ida: ${text}`]);
    const link = document.querySelector<HTMLAnchorElement>('[data-slot="late-notice"] a')!;
    expect([link.textContent, link.getAttribute("href")]).toEqual(["Open contact", "/dashboard/contacts/contact-123"]);
    await act(async () => link.click());
    expect(notices()).toEqual([]);
  });

  it("a change that was saved without one of its fields: the page names the field", async () => {
    await saveEdit();
    await click("Close");
    await reply(() => answer(200, { notStored: [{ field: "bio" }] }));
    expect(notices()).toEqual(["Changes to Ida Reed: Not saved: bio. This contact has no account to keep it on. Add one under Identities & Channels."]);
  });

  it("nothing is said about a save that worked", async () => {
    await saveContact(true);
    await click("Cancel");
    await reply(() => answer(201, { id: "contact-123" }));
    await reply(() => answer(201, { id: "asset-456" }));
    await reply(() => answer(201, {}));
    await sendAccount();
    await click("Close");
    await reply(() => answer(201, {}));
    await saveEdit();
    await click("Close");
    await reply(() => answer(200, {}));
    expect(notices()).toEqual([]);
  });

  it("two of them stand below each other and are dismissed one by one, and a form that was opened since keeps its text", async () => {
    await saveContact();
    await click("Cancel");
    await click("Add Contact");
    await type("#firstName", "Ada");
    await reply(() => answer(409, { error: "Taken" }));
    expect(document.querySelector('[role="dialog"] [role="alert"]')).toBeNull();
    expect(document.querySelector<HTMLInputElement>("#firstName")!.value).toBe("Ada");
    await click("Save Contact");
    await click("Cancel");
    await reply(() => answer(409, { error: "Taken" }));
    const [first, second] = ["Ida", "Ada"].map((name) => `New contact ${name}: Could not save the contact: Taken`);
    expect(notices()).toEqual([first, second]);
    await act(async () => document.querySelector<HTMLButtonElement>('[data-slot="late-notice"] button')!.click());
    expect(notices()).toEqual([second]);
  });

  it.each<[string, () => Promise<void>, string]>([
    ["a contact", saveContact, "Cancel"], ["an account", sendAccount, "Close"], ["an address", sendChannel, "Cancel"],
  ])("%s: a second save that works takes the notice away, and no other", async (_what, send, close) => {
    await saveContact(true);
    await click("Cancel");
    await reply(() => answer(201, { id: "contact-123" }));
    await reply(lost);
    const [picture] = notices();
    await send();
    await click(close);
    await reply(() => answer(400, { error: "Too long" }));
    expect(notices()).toEqual([picture, expect.stringContaining("Too long")]);
    await send();
    await reply(() => answer(201, { id: "contact-456" }));
    expect(notices()).toEqual([picture]);
  });

  it("a change of the same contact that works takes the notice away, and one of another contact doesn't", async () => {
    await saveEdit();
    await click("Close");
    await reply(() => answer(400, { error: "Too long" }));
    const [first] = notices();
    await click("Edit");
    await type("#lastName", "King");
    await click("Save changes");
    await reply(() => answer(200, {}));
    expect(notices()).toEqual([]);
    await click("Edit");
    await type("#lastName", "Queen");
    await click("Save changes");
    await click("Close");
    await reply(() => answer(400, { error: "Too long" }));
    await saveEdit();
    await reply(() => answer(200, {}));
    expect(notices()).toEqual([first]);
  });

  it("a contact that may be there twice stays named after a second save", async () => {
    await saveContact();
    await click("Cancel");
    await reply(lost);
    await saveContact();
    await reply(() => answer(201, { id: "contact-123" }));
    expect(notices()).toEqual([`New contact Ida: ${NO_ANSWER}`]);
  });

  it("three are shown, the oldest first, and the focus goes to the next one and then to the page", async () => {
    for (const name of ["a", "b", "c", "d", "e"]) {
      await sendChannel(`${name}@example.com`);
      await click("Cancel");
      await reply(() => answer(409, {}));
    }
    // A dialog that closes gives the focus back a moment later.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    const shown = () => notices().map((text) => text![6]).join("");
    const more = () => document.querySelector('[data-slot="late-notices-hidden"]')?.textContent;
    const buttons = () => [...document.querySelectorAll<HTMLButtonElement>('[data-slot="late-notice"] button')];
    expect([shown(), more(), buttons()[1]!.getAttribute("aria-label")]).toEqual(["abc", "And 2 more", "Dismiss: Email b@example.com for Ida Reed"]);
    const dismiss = async (index: number) => {
      await act(async () => buttons()[index]!.click());
      return [shown(), more(), buttons().indexOf(document.activeElement as HTMLButtonElement)];
    };
    expect(await dismiss(1)).toEqual(["acd", "And 1 more", 1]);
    expect(await dismiss(0)).toEqual(["cde", undefined, 0]);
    expect(await dismiss(2)).toEqual(["cd", undefined, 1]);
    expect(await dismiss(1)).toEqual(["c", undefined, 0]);
    expect(await dismiss(0)).toEqual(["", undefined, -1]);
    expect(document.activeElement?.id).toBe("page-content");
  });

  it("an address that is stored after its dialog was closed leaves the next dialog open", async () => {
    await sendChannel();
    await click("Cancel");
    await click("Add channel");
    await type('input[id$="-value"]', "b@example.com");
    refresh.mockClear();
    await reply(() => answer(201, {}));
    expect(document.querySelector<HTMLInputElement>('[role="dialog"] input[id$="-value"]')?.value).toBe("b@example.com");
    expect([refresh.mock.calls.length, notices()]).toEqual([1, []]);
  });

  it("is read out once, also while another form is open", async () => {
    await saveContact();
    // The place is there from the start: a screen reader reads what is added to it, and a dialog doesn't hide it.
    const place = document.querySelector('[aria-live="polite"]')!;
    await click("Cancel");
    await click("Add Contact");
    await reply(() => answer(409, { error: "Taken" }));
    const notice = document.querySelector('[data-slot="late-notice"]')!;
    expect(place.contains(notice)).toBe(true);
    expect(notice.closest('[aria-hidden="true"]')).toBeNull();
    // A second live region inside would be read out again.
    expect(notice.matches('[role="alert"], [role="status"]') || notice.querySelector('[role="alert"], [role="status"], [aria-live]')).toBeFalsy();
  });
});
