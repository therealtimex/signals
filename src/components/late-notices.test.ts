// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ContactDetailClient } from "@/app/dashboard/contacts/[id]/contact-detail-client";
import DashboardLayout from "@/app/dashboard/layout";
import { AddContactDialog } from "@/components/add-contact-dialog";
import { ContactAvatarUpload } from "@/components/contact-avatar-upload";
import { ContactChannelsSection } from "@/components/contact-channels-section";
import { IdentitiesSection } from "@/components/identities-section";
import { createContactChannel, listContactChannels } from "@/lib/db/queries/contact-channels";
import { getContactExploreCard } from "@/lib/db/queries/contact-explore";
import { createContact, getContactById } from "@/lib/db/queries/contacts";
import type { ContactChannel } from "@/lib/db/types";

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
  let contactPage: ReactNode;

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
  /** Answers the last save, or an earlier one: -2 is the one before it. */
  const reply = (how: () => unknown, which = -1) => act(async () => settle.at(which)!(how));
  const click = (label: string) => act(async () => {
    const isIt = (one: Element) => one.textContent?.trim() === label || one.getAttribute("aria-label")?.split(":")[0] === label;
    [...document.querySelectorAll("button")].filter(isIt).at(-1)!.click();
  });
  const type = (selector: string, value: string) => act(async () => {
    const input = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const choosePicture = (content = "a") => act(async () => {
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", { value: [new File([content], "a.png", { type: "image/png", lastModified: 123 })] });
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  async function saveContact(withPicture = false) {
    await show(createElement(AddContactDialog));
    await click("Add Contact");
    await type("#firstName", "Ida");
    if (withPicture) await choosePicture();
    await click("Save Contact");
  }
  async function changeAgain(selector: string, value: string) {
    await click("Edit");
    await type(selector, value);
    await click("Save changes");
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
    contactPage = createElement(ContactDetailClient, { contact: getContactById(id)!, tasks: [], explore: getContactExploreCard(id)! });
    await show(contactPage);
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

  it("a change: only a later one with every field of it takes the notice away", async () => {
    await saveEdit();
    await click("Close");
    await reply(() => answer(400, { error: "Too long" }));
    const [first] = notices();
    await changeAgain("#location", "Oslo");
    await reply(() => answer(200, {}));
    expect(notices()).toEqual([first]);
    // Sent, but not stored.
    await changeAgain("#lastName", "King");
    await click("Close");
    await reply(() => answer(200, { notStored: [{ field: "lastName" }] }));
    expect(notices()).toEqual([first, expect.stringContaining("Not saved: lastName")]);
    await changeAgain("#lastName", "Queen");
    await reply(() => answer(200, {}));
    expect(notices()).toEqual([]);
  });

  it("an address: a change of another field leaves the notice, and one of the same field takes it away", async () => {
    const channel = { id: "channel-1", contactId: "ida", channelType: "email", value: "ida@example.com", valueNormalized: "ida@example.com", label: null, isPrimary: false, isVerified: false } as ContactChannel;
    await show(createElement(ContactChannelsSection, { contactId: "ida", contactName: "Ida Reed", channels: [channel] }));
    const toggle = async (index: number) => {
      await click("Edit ida@example.com");
      await act(async () => document.querySelectorAll<HTMLButtonElement>('[role="dialog"] [role="switch"]')[index]!.click());
      await act(async () => document.querySelector("form")!.requestSubmit());
    };
    await toggle(0);
    await click("Cancel");
    await reply(() => answer(400, { error: "Too long" }));
    const [first] = notices();
    await toggle(1);
    await reply(() => answer(200, {}));
    expect([first, notices()]).toEqual([expect.stringContaining("Too long"), [first]]);
    await toggle(0);
    await reply(() => answer(200, {}));
    expect(notices()).toEqual([]);
  });

  it("a new contact: one of the same name with other data, or with another picture, leaves the notice", async () => {
    await saveContact();
    await click("Cancel");
    await reply(() => answer(400, { error: "Too long" }));
    const [first] = notices();
    await click("Add Contact");
    await type("#firstName", "Ida");
    await type("#location", "Oslo");
    await click("Save Contact");
    await reply(() => answer(201, { id: "contact-2" }));
    await saveContact(true);
    await reply(() => answer(201, { id: "contact-3" }));
    await reply(() => answer(201, { id: "asset-3" }));
    await reply(() => answer(201, {}));
    expect([first, notices()]).toEqual([expect.stringContaining("Too long"), [first]]);
  });

  it.each<[string, () => Promise<void>, string]>([
    ["a contact", saveContact, "Cancel"], ["an account", sendAccount, "Close"], ["an address", sendChannel, "Cancel"],
  ])("%s: the order of the two answers doesn't matter", async (_what, send, close) => {
    for (const isLaterFirst of [true, false]) {
      await send();
      await click(close);
      await send();
      await click(close);
      const answers = [() => settle.at(-1)!(() => answer(201, { id: "contact-2" })), () => settle.at(-2)!(() => answer(400, { error: "Too long" }))];
      for (const give of isLaterFirst ? answers : answers.reverse()) await act(async () => give());
      expect(notices()).toEqual([]);
      // The refused one is the later one now: its notice stays, whatever comes first.
      await send();
      await click(close);
      await send();
      await click(close);
      const others = [() => settle.at(-2)!(() => answer(201, { id: "contact-3" })), () => settle.at(-1)!(() => answer(400, { error: "Too long" }))];
      for (const give of isLaterFirst ? others : others.reverse()) await act(async () => give());
      expect(notices()).toEqual([expect.stringContaining("Too long")]);
      await click("Dismiss");
    }
  });

  it("a change of a contact: the order of the two answers doesn't matter", async () => {
    await saveEdit();
    // On the same page a second save has to wait for the first answer. Another page and back is a new one.
    await show(createElement("p", null, "Another page"));
    await show(contactPage);
    await changeAgain("#lastName", "Queen");
    expect(settle.length).toBe(2);
    await reply(() => answer(200, {}));
    await act(async () => settle.at(-2)!(() => answer(400, { error: "Too long" })));
    expect(notices()).toEqual([]);
  });

  const TOO_LONG = () => answer(400, { error: "Too long" });
  const SAVED = () => answer(200, {});
  /** Opens the edit form of the contact on the page, types these fields, sends them and closes the form or leaves the page. */
  async function change(fields: Record<string, string>, then: "Close" | "leave" | "stay" = "Close") {
    const sent = settle.length;
    await click("Edit");
    for (const [field, value] of Object.entries(fields)) await type(`#${field}`, value);
    await click("Save changes");
    expect(settle.length).toBe(sent + 1);
    if (then === "Close") await click("Close");
    // On the same page a second save has to wait for the first answer. Another page and back is a new one.
    if (then === "leave") for (const page of [createElement("p", null, "Another page"), contactPage]) await show(page);
  }
  async function showIda() {
    const { id } = createContact({ name: "Ida Reed", company: "Acme", title: "CEO" });
    contactPage = createElement(ContactDetailClient, { contact: getContactById(id)!, tasks: [], explore: getContactExploreCard(id)! });
    await show(contactPage);
  }

  it("a refused change stays named until a later save stored every field of it", async () => {
    await showIda();
    await change({ lastName: "King", tags: "a" });
    await reply(TOO_LONG);
    const refused = notices();
    expect(refused).toHaveLength(1);
    for (const fields of [{ tags: "b" }, { lastName: "King" }, { firstName: "Ada", tags: "b" }] as Record<string, string>[]) {
      await change(fields);
      await reply(SAVED);
      expect(notices(), Object.keys(fields).join()).toEqual(refused);
    }
    await change({ tags: "c", website: "example.com", lastName: "Queen" });
    await reply(SAVED);
    expect(notices()).toEqual([]);
  });

  it("the roles are a field of a change, too", async () => {
    await showIda();
    const sendRole = async (title: string) => {
      await click("Edit");
      await type('input[id$="-title"]', title);
      await click("Save changes");
      await click("Close");
    };
    await sendRole("CTO");
    await reply(TOO_LONG);
    await change({ lastName: "King" });
    await reply(SAVED);
    expect(notices()).toHaveLength(1);
    await sendRole("Chair");
    await reply(SAVED);
    expect(notices()).toEqual([]);
  });

  it("a field that a later save couldn't store either is still missing", async () => {
    const NO_BIO = () => answer(200, { notStored: [{ field: "bio" }] });
    await showIda();
    await change({ bio: "Writes", tags: "a" });
    await reply(TOO_LONG);
    await change({ bio: "Writes", tags: "a" });
    await reply(NO_BIO);
    expect(notices()).toEqual([expect.stringContaining("Too long"), expect.stringContaining("Not saved: bio.")]);
    await change({ tags: "b" });
    await reply(SAVED);
    expect(notices()).toHaveLength(2);
    // The second notice is only about the bio.
    await change({ bio: "Writes" });
    await reply(SAVED);
    expect(notices()).toEqual([expect.stringContaining("Too long")]);
    // The same when the later save is answered first.
    await click("Dismiss");
    await change({ bio: "Writes", tags: "a" }, "leave");
    await change({ bio: "Reads" });
    await reply(SAVED);
    await reply(NO_BIO, -2);
    expect(notices()).toEqual([]);
  });

  it("only a save that was sent later counts, whichever is answered first", async () => {
    await showIda();
    await change({ lastName: "King" }, "leave");
    await change({ tags: "a" }, "leave");
    await change({ lastName: "Queen" }, "leave");
    await change({ website: "example.com" });
    for (const which of [-2, -1]) await reply(SAVED, which);
    await reply(TOO_LONG, -4);
    expect(notices()).toEqual([]);
    await reply(TOO_LONG, -3);
    expect(notices()).toHaveLength(1);
    await click("Dismiss");
    // The first one is saved, and the later one, with another name, isn't.
    for (const isFirstAnsweredFirst of [true, false]) {
      await change({ lastName: "King" }, "leave");
      await change({ lastName: "Queen" });
      if (isFirstAnsweredFirst) await reply(SAVED, -2);
      await reply(TOO_LONG);
      if (!isFirstAnsweredFirst) await reply(SAVED, -2);
      expect(notices(), `${isFirstAnsweredFirst}`).toHaveLength(1);
      await click("Dismiss");
    }
  });

  it("a save that was refused in its open form leaves nothing behind", async () => {
    await showIda();
    await change({ lastName: "King" }, "stay");
    await reply(TOO_LONG);
    await click("Close");
    await change({ tags: "a" });
    await reply(SAVED);
    expect(notices()).toEqual([]);
  });

  async function sendNew(fields: [string, string][], picture?: string) {
    await click("Add Contact");
    for (const [field, value] of fields) await type(`#${field}`, value);
    if (picture) await choosePicture(picture);
    await click("Save Contact");
    await click("Cancel");
  }
  const IDA: [string, string][] = [["firstName", "Ida"], ["location", "Rome"]];

  it("a refused new contact stays named until the same is saved, not one with the same name", async () => {
    await show(createElement(AddContactDialog));
    await sendNew(IDA);
    await reply(TOO_LONG);
    const refused = notices();
    expect(refused).toHaveLength(1);
    for (const other of [[["firstName", "Ida"], ["location", "Oslo"]], [["firstName", "Ida"]], [...IDA, ["website", "example.com"]]] as [string, string][][]) {
      await sendNew(other);
      await reply(() => answer(201, { id: "contact-123" }));
      expect(notices()).toEqual(refused);
    }
    // In another order, and with a field and a tag that were typed and taken out again.
    await sendNew([["location", "Rome"], ["website", "x"], ["website", ""], ["tags", "a"], ["tags", ""], ["firstName", "Ida"]]);
    await reply(() => answer(201, { id: "contact-456" }));
    expect(notices()).toEqual([]);
  });

  it("a refused new contact isn't named when the same was sent again and saved before the refusal came", async () => {
    await show(createElement(AddContactDialog));
    await sendNew(IDA);
    await sendNew(IDA);
    await reply(() => answer(201, { id: "contact-123" }));
    await reply(TOO_LONG, -2);
    expect(notices()).toEqual([]);
    // Without an answer it can be there twice.
    await sendNew(IDA);
    await sendNew(IDA);
    await reply(() => answer(201, { id: "contact-456" }));
    await reply(lost, -2);
    expect(notices()).toEqual([`New contact Ida: ${NO_ANSWER}`]);
  });

  it.each<[string, () => Promise<void>, () => Promise<void>]>([
    ["a text of two brackets, then without it", () => sendNew([...IDA, ["bio", "[]"]]), () => sendNew(IDA)],
    ["a picture, then another one with the same name, size and time", () => sendNew(IDA, "a"), () => sendNew(IDA, "b")],
    ["a picture, then without one", () => sendNew(IDA, "a"), () => sendNew(IDA)],
    ["no picture, then one", () => sendNew(IDA), () => sendNew(IDA, "a")],
  ])("a refused new contact with %s: the notice stays, whichever is answered first", async (_what, first, second) => {
    await show(createElement(AddContactDialog));
    for (const isLaterFirst of [true, false]) {
      await first();
      await second();
      const at = settle.length;
      const answers = [() => settle[at - 1]!(() => answer(201, { id: "contact-123" })), () => settle[at - 2]!(TOO_LONG)];
      for (const give of isLaterFirst ? answers : answers.reverse()) await act(async () => give());
      // The picture of the one that is saved, if it has one.
      for (const how of [() => answer(201, { id: "asset-1" }), SAVED]) if (settle.length > at) await reply(how);
      expect(notices()).toEqual(["New contact Ida: Could not save the contact: Too long"]);
      await click("Dismiss");
    }
  });

  it("Set as primary: the button takes away the notice on an edit that lacked only this", async () => {
    const { id } = createContact({ name: "Ida Reed", email: "ida@example.com" });
    for (const value of ["home@example.com", "work@example.com"]) createContactChannel({ contactId: id, channelType: "email", value, source: "test" });
    await show(createElement(ContactChannelsSection, { contactId: id, contactName: "Ida Reed", channels: listContactChannels(id) }));
    const sent = () => JSON.parse((fetchMock.mock.calls.at(-1) as [string, RequestInit])[1].body as string) as unknown;
    const row = (value: string) => [...document.querySelectorAll("li")].find((one) => one.textContent!.includes(value))!;
    const setAsPrimary = (value: string) => act(async () => [...row(value).querySelectorAll("button")].find((one) => one.textContent!.trim() === "Set as primary")!.click());
    const refuse = async (from: string, to?: string) => {
      await click(`Edit ${from}`);
      if (to) await type('input[id$="-value"]', to);
      await act(async () => document.querySelector<HTMLButtonElement>('[role="dialog"] [role="switch"]')!.click());
      await act(async () => document.querySelector("form")!.requestSubmit());
      expect(sent()).toEqual({ ...(to ? { value: to } : {}), isPrimary: true });
      await click("Cancel");
      await reply(TOO_LONG);
    };
    await refuse("home@example.com");
    const home = [expect.stringContaining("home@example.com")];
    await setAsPrimary("work@example.com");
    await reply(SAVED);
    expect(notices()).toEqual(home);
    await setAsPrimary("home@example.com");
    await reply(TOO_LONG);
    expect(notices()).toEqual(home);
    await setAsPrimary("home@example.com");
    expect(sent()).toEqual({ isPrimary: true });
    await reply(SAVED);
    expect(notices()).toEqual([]);

    // The address itself is still missing then.
    await refuse("home@example.com", "home@example.org");
    await setAsPrimary("home@example.com");
    await reply(SAVED);
    expect(notices()).toEqual([expect.stringContaining("home@example.org")]);
  });

  it("a picture that wasn't stored is named until one is stored on the page of the contact", async () => {
    await saveContact(true);
    await click("Cancel");
    await reply(() => answer(201, { id: "contact-123" }));
    await reply(() => answer(413, { error: "The file is too large" }));
    expect(notices()).toHaveLength(1);
    const onPageOf = async (contactId: string) => {
      await show(createElement(ContactAvatarUpload, { key: contactId, contactId, currentAvatarUrl: null, name: "Ida" }));
      await choosePicture();
    };
    await onPageOf("contact-456");
    await reply(() => answer(201, { id: "asset-1" }));
    await reply(() => answer(201, {}));
    expect(notices()).toHaveLength(1);
    await onPageOf("contact-123");
    await reply(() => answer(413, { error: "The file is too large" }));
    expect(notices()).toHaveLength(1);
    await onPageOf("contact-456");
    await onPageOf("contact-123");
    await reply(() => answer(201, { id: "asset-2" }));
    expect(notices()).toHaveLength(1);
    await reply(() => answer(201, {}));
    expect(notices()).toEqual([]);
  });

  it("the saved change of another address, or another new address or account, leaves the notice", async () => {
    const { id } = createContact({ name: "Ida Reed", email: "ida@example.com" });
    createContactChannel({ contactId: id, channelType: "email", value: "home@example.com", source: "test" });
    await show(createElement(ContactChannelsSection, { contactId: id, contactName: "Ida Reed", channels: listContactChannels(id) }));
    const edit = async (from: string, value: string) => {
      await click(`Edit ${from}`);
      await type('input[id$="-value"]', value);
      await act(async () => document.querySelector("form")!.requestSubmit());
      await click("Cancel");
    };
    await edit("ida@example.com", "ida@example.org");
    await reply(TOO_LONG);
    await edit("home@example.com", "home@example.org");
    await reply(SAVED);
    expect(notices()).toHaveLength(1);
    await edit("ida@example.com", "ida@example.net");
    await reply(SAVED);
    expect(notices()).toEqual([]);

    await sendChannel("a@example.com");
    await click("Cancel");
    await reply(TOO_LONG);
    await sendChannel("b@example.com");
    await reply(() => answer(201, {}));
    const sendAccountOf = async (user: string) => {
      await show(createElement(IdentitiesSection, { contactId: "ida", contactName: "Ida Reed", identities: [] }));
      await click("Add identity");
      await type('input[placeholder="Platform user ID"]', user);
      await click("Add Identity");
    };
    await sendAccountOf("ida-reed");
    await click("Close");
    await reply(TOO_LONG);
    await sendAccountOf("ida-king");
    await reply(() => answer(201, {}));
    expect(notices()).toEqual([expect.stringContaining("a@example.com"), expect.stringContaining("ida-reed")]);
  });

  it.each(["blur", "pointerdown"])("the page can hold the focus only after the last notice, until the next %s", async (event) => {
    await sendChannel();
    await click("Cancel");
    const page = document.getElementById("page-content")!;
    await reply(() => answer(409, {}));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(page.hasAttribute("tabindex")).toBe(false);
    await click("Dismiss");
    expect([document.activeElement, page.getAttribute("tabindex")]).toEqual([page, "-1"]);
    await act(async () => { page.dispatchEvent(new Event(event)); });
    expect(page.hasAttribute("tabindex")).toBe(false);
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
    const page = document.getElementById("page-content")!;
    expect(page.hasAttribute("tabindex")).toBe(false);
    expect(await dismiss(0)).toEqual(["", undefined, -1]);
    expect(document.activeElement).toBe(page);
    // Only while it has the focus: a click on its text would take it, too.
    await act(async () => page.blur());
    expect(page.hasAttribute("tabindex")).toBe(false);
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
