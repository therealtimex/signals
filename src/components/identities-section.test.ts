// @vitest-environment happy-dom

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IdentitiesSection } from "@/components/identities-section";

const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

let root: Root;
const fetchMock = vi.fn();
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  vi.stubGlobal("fetch", fetchMock.mockReset());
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
it.each<[string, () => unknown, string]>([
  ["refused", async () => ({ ok: false, json: async () => ({ error: TAKEN }) }), `Could not add the account: ${TAKEN}`],
  ["not sent", async () => { throw new TypeError("fetch failed"); }, "Could not reach Signals. Check that it is running and try again."],
])("an account that was %s: the form says so and keeps what was typed", async (_what, reply, message) => {
  await act(async () => root.render(createElement(IdentitiesSection, { contactId: "ida", identities: [] })));
  await click("Add identity");
  const input = document.querySelector<HTMLInputElement>('input[placeholder="Platform user ID"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "ida-reed");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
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
  expect([alertText(), document.querySelector('[role="dialog"]'), refresh.mock.calls.length]).toEqual([undefined, null, 1]);
});
