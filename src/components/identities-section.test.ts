// @vitest-environment happy-dom

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IdentitiesSection } from "@/components/identities-section";

const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

let root: Root;
const fetchMock = vi.fn();
const health = vi.fn();
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  fetchMock.mockReset();
  health.mockReset().mockResolvedValue({ ok: true });
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => (url === "/api/health" ? health() : fetchMock(url, init)));
  refresh.mockReset();
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const alertText = () => document.querySelector('[role="alert"]')?.textContent;
const click = (label: string) => act(async () => {
  [...document.querySelectorAll("button")].filter((button) => button.textContent?.trim() === label).at(-1)!.click();
});

const TAKEN = "This platform account is already on a contact or company in Signals.";
async function type(value: string) {
  const input = document.querySelector<HTMLInputElement>('input[placeholder="Platform user ID"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return input;
}

it.each<[string, () => unknown, string]>([
  ["refused", async () => ({ ok: false, json: async () => ({ error: TAKEN }) }), `Could not add the account: ${TAKEN}`],
  ["not sent", async () => { throw new TypeError("fetch failed"); }, "Could not reach Signals. Check that it is running and try again."],
  ["answered with status 502", async () => ({ ok: false, status: 502, json: async () => null }), "Could not reach Signals. Check that it is running and try again."],
])("an account that was %s: the form says so and keeps what was typed", async (what, reply, message) => {
  await act(async () => root.render(createElement(IdentitiesSection, { contactId: "ida", identities: [] })));
  await click("Add identity");
  const input = await type("ida-reed");
  let finish!: (value: unknown) => void;
  const refuse = reply as () => Promise<unknown>;
  fetchMock.mockImplementationOnce(refuse).mockImplementationOnce(refuse).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  await click("Add Identity");
  expect([alertText(), input.value, refresh.mock.calls.length]).toEqual([message, "ida-reed", 0]);
  await click("Close");
  await click("Add identity");
  expect(alertText()).toBeUndefined();
  await click("Add Identity");
  expect(alertText()).toBe(message);
  await click("Add Identity");
  expect(alertText()).toBeUndefined();
  await act(async () => finish({ ok: true }));
  // After a request without an answer, the page also loads when the form is closed: the account can be there.
  expect([alertText(), document.querySelector('[role="dialog"]'), refresh.mock.calls.length]).toEqual([undefined, null, what === "refused" ? 1 : 2]);
  // The page has loaded after the answer, so the next form that closes loads nothing.
  await click("Add identity");
  await click("Close");
  expect([refresh.mock.calls.length, health.mock.calls.length]).toEqual(what === "refused" ? [1, 0] : [2, 1]);
});

it("an answer that comes after the form was closed leaves the next form alone", async () => {
  await act(async () => root.render(createElement(IdentitiesSection, { contactId: "ida", identities: [] })));
  const replies: { resolve: (value: unknown) => void; reject: (error: Error) => void }[] = [];
  fetchMock.mockImplementation(() => new Promise((resolve, reject) => replies.push({ resolve, reject })));
  for (const settle of [
    () => replies.at(-2)!.resolve({ ok: false, json: async () => ({ error: TAKEN }) }),
    () => replies.at(-2)!.reject(new TypeError("fetch failed")),
    () => replies.at(-2)!.resolve({ ok: true }),
  ]) {
    await click("Add identity");
    await type("ida-reed");
    await click("Add Identity");
    await click("Close");
    await click("Add identity");
    const input = await type("ada-king");
    await click("Add Identity");
    expect(replies.length % 2).toBe(0);
    await act(async () => settle());
    expect([alertText(), input.isConnected, input.value]).toEqual([undefined, true, "ada-king"]);
    expect([...document.querySelectorAll("button")].find((button) => button.textContent === "Adding...")!.disabled).toBe(true);
    await click("Close");
  }
});

it.each(["is open", "was closed"])("a request without an answer, when the form %s: the page loads once no form is open and Signals is there", async (when) => {
  await act(async () => root.render(createElement(IdentitiesSection, { contactId: "ida", identities: [] })));
  let fail!: (error: Error) => void;
  fetchMock.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
  health.mockRejectedValueOnce(new TypeError("fetch failed")).mockResolvedValueOnce({ ok: false });
  await click("Add identity");
  await type("ida-reed");
  await click("Add Identity");
  if (when === "was closed") await click("Close");
  await act(async () => fail(new TypeError("fetch failed")));
  if (when === "is open") {
    expect(health).not.toHaveBeenCalled();
    await click("Close");
  }
  expect([health.mock.calls.length, refresh.mock.calls.length]).toEqual([1, 0]);
  await click("Add identity");
  await click("Close");
  expect([health.mock.calls.length, refresh.mock.calls.length]).toEqual([2, 0]);
  // A form that was opened while Signals was asked: the page waits for it.
  let finish!: (value: unknown) => void;
  health.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  await click("Add identity");
  await click("Close");
  await click("Add identity");
  await act(async () => finish({ ok: true }));
  expect(refresh).not.toHaveBeenCalled();
  for (let round = 1; round <= 2; round++) {
    await click("Close");
    expect([health.mock.calls.length, refresh.mock.calls.length]).toEqual([4, 1]);
    await click("Add identity");
  }
});

it("an account that was added after the form was closed isn't in the next form", async () => {
  await act(async () => root.render(createElement(IdentitiesSection, { contactId: "ida", identities: [] })));
  let finish!: (value: unknown) => void;
  fetchMock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  await click("Add identity");
  await type("ida-reed");
  await click("Add Identity");
  await click("Close");
  await act(async () => finish({ ok: true }));
  expect(refresh).toHaveBeenCalledTimes(1);
  await click("Add identity");
  expect(document.querySelector<HTMLInputElement>('input[placeholder="Platform user ID"]')!.value).toBe("");
});

it.each([
  ["the same account: it goes", undefined, ""],
  ["an account that was typed since: it stays", "ada-king", "ada-king"],
])("an account that was added after its form was closed, and the form that was opened since has %s", async (_what, typed, shown) => {
  await act(async () => root.render(createElement(IdentitiesSection, { contactId: "ida", identities: [] })));
  let finish!: (value: unknown) => void;
  fetchMock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const field = () => document.querySelector<HTMLInputElement>('input[placeholder="Platform user ID"]')!.value;
  await click("Add identity");
  await type("ida-reed");
  await click("Add Identity");
  await click("Close");
  await click("Add identity");
  expect(field()).toBe("ida-reed");
  if (typed) await type(typed);
  // The form with another account is closed when the answer comes, and keeps its text for the next time.
  if (typed) await click("Close");
  await act(async () => finish({ ok: true }));
  if (typed) await click("Add identity");
  expect([field(), refresh.mock.calls.length]).toEqual([shown, 1]);
});
