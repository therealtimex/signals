// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { AddContactDialog } from "@/components/add-contact-dialog";

const refresh = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh }),
}));

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function findButton(label: string, root: ParentNode = document.body) {
  return Array.from(root.querySelectorAll("button")).find((candidate) =>
    candidate.textContent?.includes(label),
  );
}

async function clickButton(label: string, root: ParentNode = document.body) {
  await act(async () => {
    const button = findButton(label, root);
    expect(button).toBeTruthy();
    button!.click();
  });
}

describe("AddContactDialog", () => {
  let container: HTMLDivElement;
  let root: Root;
  const fetchMock = vi.fn();
  const health = vi.fn();

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    fetchMock.mockReset();
    refresh.mockReset();
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ id: "contact-id" }),
    });
    health.mockReset().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => (url === "/api/health" ? health() : fetchMock(url, init)));
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    document.body.replaceChildren();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("does not attach canceled identity drafts to a later save", async () => {
    await act(async () => {
      root.render(createElement(AddContactDialog));
    });

    await clickButton("Add Contact");
    await clickButton("Add Identity");

    const identityInput = document.querySelector("#identity-user-id-0") as HTMLInputElement;
    expect(identityInput).toBeTruthy();
    await act(async () => {
      setInputValue(identityInput, "stale-user-id");
    });

    await clickButton("Cancel");
    await clickButton("Add Contact");

    const firstNameInput = document.querySelector("#firstName") as HTMLInputElement;
    expect(firstNameInput).toBeTruthy();
    await act(async () => {
      setInputValue(firstNameInput, "Fresh");
    });

    await clickButton("Save Contact");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, requestInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(requestInit.body));
    expect(body.name).toBe("Fresh");
    expect(body.identities).toBeUndefined();
  });

  it("omits identity rows without a user id from the save payload", async () => {
    await act(async () => {
      root.render(createElement(AddContactDialog));
    });

    await clickButton("Add Contact");
    await clickButton("Add Identity");

    const firstNameInput = document.querySelector("#firstName") as HTMLInputElement;
    expect(firstNameInput).toBeTruthy();
    await act(async () => {
      setInputValue(firstNameInput, "Partial");
    });

    await clickButton("Save Contact");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, requestInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(requestInit.body));
    expect(body.name).toBe("Partial");
    expect(body.identities).toBeUndefined();
  });

  it("clears draft after a successful save so the next contact starts fresh", async () => {
    await act(async () => {
      root.render(createElement(AddContactDialog));
    });

    await clickButton("Add Contact");
    await clickButton("Add Identity");

    const identityInput = document.querySelector("#identity-user-id-0") as HTMLInputElement;
    expect(identityInput).toBeTruthy();
    await act(async () => {
      setInputValue(identityInput, "first-user-id");
    });

    const firstNameInput = document.querySelector("#firstName") as HTMLInputElement;
    expect(firstNameInput).toBeTruthy();
    await act(async () => {
      setInputValue(firstNameInput, "First Contact");
    });

    await clickButton("Save Contact");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, firstRequest] = fetchMock.mock.calls[0] as [string, RequestInit];
    const firstBody = JSON.parse(String(firstRequest.body));
    expect(firstBody.name).toBe("First Contact");
    expect(firstBody.identities).toEqual([
      expect.objectContaining({ platformUserId: "first-user-id" }),
    ]);

    await clickButton("Add Contact");

    const secondFirstNameInput = document.querySelector("#firstName") as HTMLInputElement;
    expect(secondFirstNameInput).toBeTruthy();
    expect(secondFirstNameInput.value).toBe("");
    await act(async () => {
      setInputValue(secondFirstNameInput, "Second Contact");
    });

    await clickButton("Save Contact");

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [, secondRequest] = fetchMock.mock.calls[1] as [string, RequestInit];
    const secondBody = JSON.parse(String(secondRequest.body));
    expect(secondBody.name).toBe("Second Contact");
    expect(secondBody.identities).toBeUndefined();
    expect(secondBody.firstName).toBe("Second Contact");
    expect(secondBody.firstName).not.toBe("First Contact");
  });

  it("uploads and attaches an avatar after the contact is created", async () => {
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ id: "contact-123" }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ id: "asset-456" }),
      })
      .mockResolvedValueOnce({ ok: true });

    await act(async () => {
      root.render(createElement(AddContactDialog));
    });

    await clickButton("Add Contact");

    const firstNameInput = document.querySelector("#firstName") as HTMLInputElement;
    expect(firstNameInput).toBeTruthy();
    await act(async () => {
      setInputValue(firstNameInput, "Avatar");
    });

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    expect(fileInput).toBeTruthy();
    const file = new File(["avatar"], "avatar.png", { type: "image/png" });
    await act(async () => {
      Object.defineProperty(fileInput, "files", { value: [file] });
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    });

    await clickButton("Save Contact");

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const [createUrl, createInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(createUrl).toBe("/api/contacts");
    expect(JSON.parse(String(createInit.body)).name).toBe("Avatar");

    const [mediaUrl, mediaInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(mediaUrl).toBe("/api/media");
    expect(mediaInit.body).toBeInstanceOf(FormData);

    const [attachUrl, attachInit] = fetchMock.mock.calls[2] as [string, RequestInit];
    expect(attachUrl).toBe("/api/media/attachments");
    expect(JSON.parse(String(attachInit.body))).toEqual({
      mediaAssetId: "asset-456",
      parentType: "contact",
      parentId: "contact-123",
      role: "avatar",
    });
  });

  const answer = (status: number, body: unknown) => ({ ok: status < 300, status, json: async () => body });
  const alertText = () => document.querySelector('[role="alert"]')?.textContent;

  async function fillIn(onCreated: () => void, withPicture = false) {
    await act(async () => root.render(createElement(AddContactDialog as ComponentType<{ onCreated: () => void }>, { onCreated })));
    await clickButton("Add Contact");
    await act(async () => setInputValue(document.querySelector("#firstName") as HTMLInputElement, "Ida"));
    if (!withPicture) return;
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    await act(async () => {
      Object.defineProperty(fileInput, "files", { value: [new File(["a"], "a.png", { type: "image/png" })] });
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }

  it.each<[string, () => unknown, string]>([
    ["a sentence", async () => answer(409, { error: "This platform account is already on a contact or company in Signals." }),
      "Could not save the contact: This platform account is already on a contact or company in Signals."],
    ["the values that were refused", async () => answer(400, { error: [{ message: "Invalid email", path: ["email"] }] }),
      "Could not save the contact: Invalid email (email)"],
    ["no reason", async () => ({ ok: false, status: 500, json: async () => { throw new SyntaxError(); } }), "Could not save the contact. Try again."],
  ])("a save that fails with %s says so, keeps the form and can be repeated", async (_what, reply, message) => {
    const onCreated = vi.fn();
    fetchMock.mockImplementationOnce(reply as () => Promise<unknown>);
    await fillIn(onCreated);
    await clickButton("Save Contact");
    expect(alertText()).toBe(message);
    expect((document.querySelector("#firstName") as HTMLInputElement).value).toBe("Ida");
    expect(onCreated).not.toHaveBeenCalled();
    let finish!: (value: unknown) => void;
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await clickButton("Save Contact");
    expect([alertText(), document.querySelector("#firstName") !== null]).toEqual([undefined, true]);
    await act(async () => finish(answer(201, { id: "contact-123" })));
    expect([alertText(), document.querySelector("#firstName")]).toEqual([undefined, null]);
    expect(onCreated).toHaveBeenCalledTimes(1);
  });

  it.each<[string, () => unknown, string]>([
    ["refused", async () => answer(413, { error: "The file is too large" }), "The contact is saved, but the picture is not: The file is too large. You can add a picture on the contact's page."],
    ["refused with an empty reason", async () => answer(400, { error: "" }), "The contact is saved, but the picture is not: Upload failed. You can add a picture on the contact's page."],
    ["refused with a reason that isn't a text", async () => answer(400, { error: { message: "Too large" } }), "The contact is saved, but the picture is not: Upload failed. You can add a picture on the contact's page."],
    ["stored, and then refused without a reason for the contact", async () => {
      fetchMock.mockImplementationOnce(async () => answer(400, { error: "" }));
      return answer(201, { id: "asset-1" });
    }, "The contact is saved, but the picture is not: Failed to attach avatar. You can add a picture on the contact's page."],
    ["answered with an empty ID", async () => answer(201, { id: "" }), "The contact is saved, but its picture may not be: Signals didn’t answer. Look on the contact's page."],
    ["answered without an ID", async () => answer(201, null), "The contact is saved, but its picture may not be: Signals didn’t answer. Look on the contact's page."],
    ["answered with something else than JSON", async () => new Response("<html>"), "The contact is saved, but its picture may not be: Signals didn’t answer. Look on the contact's page."],
    ["not answered", async () => { throw new TypeError("fetch failed"); }, "The contact is saved, but its picture may not be: Signals didn’t answer. Look on the contact's page."],
    ["answered with status 502", async () => answer(502, null), "The contact is saved, but its picture may not be: Signals didn’t answer. Look on the contact's page."],
    ["stored, and then answered with status 502 for the contact", async () => {
      fetchMock.mockImplementationOnce(async () => answer(502, null));
      return answer(201, { id: "asset-1" });
    }, "The contact is saved, but its picture may not be: Signals didn’t answer. Look on the contact's page."],
  ])("a picture that was %s: the contact is saved, can't be saved a second time, and the page behind loads", async (_what, reply, text) => {
    const onCreated = vi.fn();
    fetchMock.mockResolvedValueOnce(answer(201, { id: "contact-123" })).mockImplementationOnce(reply as () => Promise<unknown>);
    await fillIn(onCreated, true);
    await clickButton("Save Contact");
    expect(alertText()).toBe(text);
    expect(findButton("Save Contact")).toBeUndefined();
    expect(document.querySelector('a[href="/dashboard/contacts/contact-123"]')?.textContent).toBe("Open contact");
    expect(onCreated).not.toHaveBeenCalled();
    // Signals can have stopped since, so it is asked before the page loads.
    health.mockRejectedValueOnce(new TypeError("fetch failed"));
    await clickButton("Close");
    expect([onCreated.mock.calls.length, refresh.mock.calls.length]).toEqual([0, 0]);
    await clickButton("Add Contact");
    await clickButton("Cancel");
    expect([alertText(), onCreated.mock.calls.length, health.mock.calls.length]).toEqual([undefined, 1, 2]);
    await clickButton("Add Contact");
    expect([alertText(), document.querySelector("#firstName") !== null]).toEqual([undefined, true]);
  });

  const NO_ANSWER = "Signals didn’t answer. Look in Contacts before you try again: the contact may have been created.";
  const NO_ANSWERS: [string, () => unknown][] = [
    ["no answer", async () => { throw new TypeError("fetch failed"); }],
    ["an answer that can't be read", async () => ({ ok: true, status: 201, json: async () => { throw new SyntaxError(); } })],
    ["an answer without a contact", async () => answer(201, { id: null })],
    ["an answer with an empty ID", async () => answer(201, { id: "" })],
    ...[502, 503, 504].map((status): [string, () => unknown] => [`status ${status}`, async () => answer(status, null)]),
  ];

  it.each(NO_ANSWERS)("%s: the form says that the contact may be there, keeps what was typed, and the page loads once it is closed and Signals is there", async (_what, reply) => {
    const onCreated = vi.fn();
    fetchMock.mockImplementationOnce(reply as () => Promise<unknown>);
    await fillIn(onCreated);
    await clickButton("Save Contact");
    expect([alertText(), (document.querySelector("#firstName") as HTMLInputElement).value]).toEqual([NO_ANSWER, "Ida"]);
    expect(health).not.toHaveBeenCalled();
    // Without Signals the page stays as it is, and the next form that closes asks again.
    for (const [there, loads] of [[null, 0], [{ ok: false }, 0], [{ ok: true }, 1], [{ ok: true }, 1]] as const) {
      health.mockImplementationOnce(async () => { if (!there) throw new TypeError("fetch failed"); return there; });
      await clickButton("Cancel");
      expect([onCreated.mock.calls.length, refresh.mock.calls.length]).toEqual([loads, loads]);
      await clickButton("Add Contact");
      expect(onCreated).toHaveBeenCalledTimes(loads);
    }
    expect(health).toHaveBeenCalledTimes(3);
  });

  it("a form that was opened while Signals was asked: the page waits for it", async () => {
    const onCreated = vi.fn();
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));
    await fillIn(onCreated);
    await clickButton("Save Contact");
    let finish!: (value: unknown) => void;
    health.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await clickButton("Cancel");
    await clickButton("Add Contact");
    await act(async () => finish({ ok: true }));
    expect(onCreated).not.toHaveBeenCalled();
    await clickButton("Cancel");
    expect([onCreated.mock.calls.length, refresh.mock.calls.length]).toEqual([1, 1]);
  });

  it("a picture that is stored after the form was closed: the page loads for the contact and again for its picture", async () => {
    const onCreated = vi.fn();
    let finish!: (value: unknown) => void;
    fetchMock.mockResolvedValueOnce(answer(201, { id: "contact-123" })).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await fillIn(onCreated, true);
    await clickButton("Save Contact");
    await clickButton("Cancel");
    expect(onCreated).toHaveBeenCalledTimes(1);
    await act(async () => finish(answer(201, { id: "asset-456" })));
    expect([onCreated.mock.calls.length, health.mock.calls.length]).toEqual([2, 0]);
  });

  it.each([...NO_ANSWERS.slice(0, 1), ["a contact", async () => answer(201, { id: "contact-123" })] as [string, () => unknown]])(
    "%s that comes when no form is open: the page loads at once", async (what, reply) => {
      const onCreated = vi.fn();
      let finish!: (value: unknown) => void;
      fetchMock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }).then(reply));
      await fillIn(onCreated);
      await clickButton("Save Contact");
      await clickButton("Cancel");
      expect(onCreated).not.toHaveBeenCalled();
      await act(async () => finish(undefined));
      expect(onCreated).toHaveBeenCalledTimes(1);
      expect(health).toHaveBeenCalledTimes(what === "a contact" ? 0 : 1);
    });

  it("the page behind also loads when the contact is opened from there", async () => {
    const onCreated = vi.fn();
    fetchMock.mockResolvedValueOnce(answer(201, { id: "contact-123" })).mockResolvedValueOnce(answer(413, { error: "The file is too large" }));
    await fillIn(onCreated, true);
    await clickButton("Save Contact");
    const link = document.querySelector<HTMLAnchorElement>('a[href="/dashboard/contacts/contact-123"]')!;
    await act(async () => link.click());
    expect([onCreated.mock.calls.length, refresh.mock.calls.length, alertText()]).toEqual([1, 1, undefined]);
  });

  const typeName = (field: "firstName" | "lastName", value: string) =>
    act(async () => setInputValue(document.querySelector(`#${field}`) as HTMLInputElement, value));
  const initials = () => document.querySelector('[role="dialog"] [data-slot="avatar-fallback"]')?.textContent;

  it.each<[string, ["firstName" | "lastName", string][], string, string]>([
    ["the first name first", [["firstName", "Ida"], ["lastName", "Reed"]], "Ida Reed", "IR"],
    ["the last name first", [["lastName", "Reed"], ["firstName", "Ida"]], "Ida Reed", "IR"],
    ["only a first name", [["firstName", "Ida"]], "Ida", "ID"],
    ["only a last name", [["lastName", "Reed"]], "Reed", "RE"],
    ["the last name taken out again", [["firstName", "Ida"], ["lastName", "Reed"], ["lastName", ""]], "Ida", "ID"],
    ["the first name taken out again", [["firstName", "Ida"], ["lastName", "Reed"], ["firstName", ""]], "Reed", "RE"],
    ["the first name changed last", [["firstName", "Ada"], ["lastName", "Reed"], ["firstName", "Ida"]], "Ida Reed", "IR"],
    ["spaces around and instead of a name", [["firstName", " Ida "], ["lastName", "  "]], "Ida", "ID"],
  ])("a contact gets the name that is in the form: %s", async (_what, typed, name, letters) => {
    await act(async () => root.render(createElement(AddContactDialog)));
    await clickButton("Add Contact");
    for (const [field, value] of typed) await typeName(field, value);
    expect(initials()).toBe(letters);
    await clickButton("Save Contact");
    const sent = JSON.parse(String(fetchMock.mock.calls[0][1].body));
    expect([sent.name, [sent.firstName, sent.lastName].filter(Boolean).join(" ")]).toEqual([name, name]);
  });

  it.each<[string, ["firstName" | "lastName", string][]]>([
    ["nothing typed", []],
    ["spaces only", [["firstName", " "], ["lastName", "  "]]],
    ["both names taken out again", [["firstName", "Ida"], ["lastName", "Reed"], ["lastName", ""], ["firstName", ""]]],
  ])("a contact without a name isn't sent, and the form asks for one: %s", async (_what, typed) => {
    await act(async () => root.render(createElement(AddContactDialog)));
    await clickButton("Add Contact");
    for (const [field, value] of typed) await typeName(field, value);
    await clickButton("Save Contact");
    expect([alertText(), fetchMock.mock.calls.length, findButton("Save Contact")!.disabled]).toEqual(["Enter a first or last name.", 0, false]);
    await typeName("lastName", "Reed");
    await clickButton("Save Contact");
    expect([alertText(), fetchMock.mock.calls.length]).toEqual([undefined, 1]);
  });

  it("without a name after a refused save, the form asks for the name instead of repeating the refusal", async () => {
    fetchMock.mockResolvedValueOnce(answer(409, { error: "Taken" }));
    await fillIn(vi.fn());
    await clickButton("Save Contact");
    expect(alertText()).toBe("Could not save the contact: Taken");
    await typeName("firstName", "");
    await clickButton("Save Contact");
    expect([alertText(), fetchMock.mock.calls.length]).toEqual(["Enter a first or last name.", 1]);
  });

  const typeIn = (selector: string, value: string) =>
    act(async () => setInputValue(document.querySelector(selector) as HTMLInputElement, value));
  const COMPANY = "Choose a company for role 1 from its list, or remove that role.";
  const USER_ID = "Enter the user ID of identity 1, or remove that identity.";

  it.each<[string, string, [string, string][], string, string]>([
    ["an account with only a handle", "Add Identity", [["#identity-handle-0", "ida_reed"]], USER_ID, "Remove identity 1"],
    ["an account with only an address", "Add Identity", [["#identity-url-0", "https://x.com/ida_reed"]], USER_ID, "Remove identity 1"],
    ["a role with only a title", "Add Role", [["#employment-row-0-title", "CEO"]], COMPANY, "Remove role 1"],
    ["a role whose company was typed, but not chosen", "Add Role", [["#employment-row-0-org", "Alder"]], COMPANY, "Remove role 1"],
  ])("%s isn't left out without a word: the form asks for the rest and sends nothing", async (_what, add, typed, message, remove) => {
    await fillIn(vi.fn());
    await clickButton(add);
    for (const [selector, value] of typed) await typeIn(selector, value);
    await clickButton("Save Contact");
    expect([alertText(), fetchMock.mock.calls.filter(([url]) => url === "/api/contacts").length]).toEqual([message, 0]);
    expect((document.querySelector(typed[0][0]) as HTMLInputElement).value).toBe(typed[0][1]);
    await act(async () => document.querySelector<HTMLButtonElement>(`button[aria-label="${remove}"]`)!.click());
    await clickButton("Save Contact");
    expect([alertText(), fetchMock.mock.calls.filter(([url]) => url === "/api/contacts").length]).toEqual([undefined, 1]);
  });

  it("everything that is missing is said at once, with the number of each row, and rows without text are left out", async () => {
    await act(async () => root.render(createElement(AddContactDialog)));
    await clickButton("Add Contact");
    for (const add of ["Add Identity", "Add Identity", "Add Role", "Add Role"]) await clickButton(add);
    await typeIn("#identity-handle-1", "ida_reed");
    await typeIn("#employment-row-1-title", "CEO");
    await clickButton("Save Contact");
    expect(alertText()).toBe("Enter a first or last name. Enter the user ID of identity 2, or remove that identity. Choose a company for role 2 from its list, or remove that role.");
    // Spaces are no text.
    await typeIn("#firstName", "Ida");
    await typeIn("#identity-handle-1", " ");
    await typeIn("#employment-row-1-title", " ");
    await clickButton("Save Contact");
    const sent = JSON.parse(String(fetchMock.mock.calls[0][1].body));
    expect([sent.name, sent.identities, sent.employments]).toEqual(["Ida", undefined, undefined]);
  });

  it("the question for a row goes when the rows change, and a refusal stays", async () => {
    await act(async () => root.render(createElement(AddContactDialog)));
    await clickButton("Add Contact");
    await typeIn("#firstName", "Ida");
    for (const add of ["Add Identity", "Add Identity", "Add Role", "Add Role"]) await clickButton(add);
    const remove = (row: string) => act(async () => document.querySelector<HTMLButtonElement>(`button[aria-label="Remove ${row}"]`)!.click());
    await typeIn("#identity-handle-1", "ida_reed");
    await clickButton("Save Contact");
    expect(alertText()).toBe("Enter the user ID of identity 2, or remove that identity.");
    await remove("identity 1");
    expect(alertText()).toBeUndefined();
    await remove("identity 1");
    await typeIn("#employment-row-1-title", "CEO");
    await clickButton("Save Contact");
    expect(alertText()).toBe("Choose a company for role 2 from its list, or remove that role.");
    await remove("role 1");
    expect(alertText()).toBeUndefined();
    await remove("role 1");
    fetchMock.mockResolvedValueOnce(answer(409, { error: "Taken" }));
    await clickButton("Save Contact");
    for (const add of ["Add Identity", "Add Role"]) await clickButton(add);
    await typeIn("#identity-handle-0", "ida_reed");
    expect(alertText()).toBe("Could not save the contact: Taken");
  });

  it("a user ID and a chosen company are sent, and the next form doesn't ask for what was missing in this one", async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockImplementation(async (url: string) => (url.startsWith("/api/orgs") ? answer(200, { data: [{ id: "org-1", name: "Alder" }] }) : answer(201, { id: "contact-123" })));
      await fillIn(vi.fn());
      await clickButton("Add Identity");
      await typeIn("#identity-handle-0", "ida_reed");
      await clickButton("Add Role");
      const company = document.querySelector("#employment-row-0-org") as HTMLInputElement;
      await act(async () => company.focus());
      await typeIn("#employment-row-0-org", "Al");
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      await clickButton("Save Contact");
      expect(alertText()).toBe(`${USER_ID} ${COMPANY}`);
      await typeIn("#identity-user-id-0", "42");
      await act(async () => document.querySelector<HTMLButtonElement>('[role="option"]')!.click());
      await clickButton("Save Contact");
      const saves = () => fetchMock.mock.calls.filter(([url]) => url === "/api/contacts").map(([, init]) => JSON.parse(String(init.body)));
      expect(saves()).toHaveLength(1);
      expect(saves()[0]).toMatchObject({ identities: [{ platformUserId: "42", platformHandle: "ida_reed" }], employments: [{ orgId: "org-1" }] });

      await clickButton("Add Contact");
      await clickButton("Add Role");
      await typeIn("#employment-row-0-title", "CEO");
      await clickButton("Cancel");
      await clickButton("Add Contact");
      await typeIn("#firstName", "Ada");
      await clickButton("Save Contact");
      expect([alertText(), saves().length]).toEqual([undefined, 2]);

      await clickButton("Add Contact");
      await typeIn("#firstName", "Eve");
      // A company that was taken out again, with the keyboard or the button for it, leaves nothing typed.
      for (const add of ["Add Role", "Add Role"]) await clickButton(add);
      for (const text of ["Al", ""]) await typeIn("#employment-row-0-org", text);
      await typeIn("#employment-row-1-org", "Al");
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      await act(async () => document.querySelector<HTMLButtonElement>('#employment-row-1-org ~ [role="listbox"] [role="option"]')!.click());
      await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Clear organization"]')!.click());
      expect((document.querySelector("#employment-row-1-org") as HTMLInputElement).value).toBe("");
      await clickButton("Save Contact");
      expect([alertText(), saves().length, saves()[2].employments]).toEqual([undefined, 3, undefined]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a company that is still being created when its form closes doesn't come into the next form", async () => {
    let created = (_org: unknown) => {};
    fetchMock.mockImplementation((url: string, init?: RequestInit) =>
      url === "/api/orgs" && init?.method === "POST" ? new Promise((resolve) => { created = (org) => resolve(answer(201, org)); })
        : Promise.resolve(url.startsWith("/api/orgs") ? answer(200, { data: [] }) : answer(201, { id: "contact-123" })));
    await fillIn(vi.fn());
    for (const add of ["Add Role", "Add Role"]) await clickButton(add);
    await typeIn("#employment-row-1-title", "CEO");
    await act(async () => (document.querySelector("#employment-row-0-org") as HTMLInputElement).focus());
    await typeIn("#employment-row-0-org", "Birch");
    await clickButton("Create “Birch”");
    await clickButton("Cancel");
    await clickButton("Add Contact");
    await typeIn("#firstName", "Ada");
    await act(async () => created({ id: "org-birch", name: "Birch" }));
    await clickButton("Save Contact");
    const saves = fetchMock.mock.calls.filter(([url]) => url === "/api/contacts").map(([, init]) => JSON.parse(String(init.body)));
    expect([alertText(), saves.map(({ name, employments }) => [name, employments])]).toEqual([undefined, [["Ada", undefined]]]);
  });

  it("the page behind hears when the form opens and closes", async () => {
    const onOpenChange = vi.fn();
    await act(async () => root.render(createElement(AddContactDialog as ComponentType<{ onOpenChange: (open: boolean) => void }>, { onOpenChange })));
    await clickButton("Add Contact");
    await clickButton("Cancel");
    expect(onOpenChange.mock.calls).toEqual([[true], [false]]);
  });

  it("a sentence is gone when the form opens again", async () => {
    fetchMock.mockResolvedValueOnce(answer(409, { error: "Taken" }));
    await fillIn(vi.fn());
    await clickButton("Save Contact");
    expect(alertText()).toBe("Could not save the contact: Taken");
    await clickButton("Cancel");
    await clickButton("Add Contact");
    expect(alertText()).toBeUndefined();
  });

  it("an answer that comes after the form was closed leaves the next form alone", async () => {
    const onCreated = vi.fn();
    const replies: ((value: unknown) => void)[] = [];
    fetchMock.mockImplementation(() => new Promise((resolve) => replies.push(resolve)));
    for (const [status, body] of [[409, { error: "Taken" }], [201, {}], [201, { id: "contact-123" }]] as const) {
      await fillIn(onCreated);
      await clickButton("Save Contact");
      await clickButton("Cancel");
      await clickButton("Add Contact");
      await act(async () => setInputValue(document.querySelector("#firstName") as HTMLInputElement, "Ada"));
      expect(findButton("Save Contact")!.disabled).toBe(false);
      await clickButton("Save Contact");
      const announced = onCreated.mock.calls.length;
      await act(async () => replies.at(-2)!(answer(status, body)));
      expect([alertText(), (document.querySelector("#firstName") as HTMLInputElement).value]).toEqual([undefined, "Ada"]);
      expect(findButton("Saving...")!.disabled).toBe(true);
      // The page behind can take the form away when it loads, so it waits.
      expect(onCreated).toHaveBeenCalledTimes(announced);
      await clickButton("Cancel");
      expect(onCreated).toHaveBeenCalledTimes(announced + (status === 201 ? 1 : 0));
    }
  });
});
