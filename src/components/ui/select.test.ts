// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { opensList } from "@/test/opens-list";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./select";

describe("the list of a choice", () => {
  let container: HTMLDivElement;
  let root: Root;

  const trigger = () => container.querySelector<HTMLElement>('[data-slot="select-trigger"]')!;
  const show = (isLocked: boolean, select: ComponentProps<typeof Select> = {}, props: ComponentProps<typeof SelectTrigger> = {}) => act(async () => root.render(
    createElement("fieldset", { disabled: isLocked },
      createElement(Select, { defaultValue: "north", ...select },
        createElement(SelectTrigger, props, createElement(SelectValue)),
        createElement(SelectContent, null, createElement(SelectItem, { value: "north" }, "North"), createElement(SelectItem, { value: "south" }, "South")))),
  ));

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("stays closed while the fieldset around it is disabled, and opens once it isn't", async () => {
    await show(true);
    expect([await opensList(trigger()), trigger().textContent]).toEqual([false, "North"]);
    await show(false);
    expect([await opensList(trigger()), trigger().textContent]).toEqual([true, "North"]);
  });

  it("stays closed when the choice itself is disabled", async () => {
    await show(false, { disabled: true });
    expect(await opensList(trigger())).toBe(false);
  });

  it.each([true, false])("the press reaches the handler of the caller, in a disabled fieldset: %s", async (isLocked) => {
    const onPointerDown = vi.fn();
    await show(isLocked, {}, { onPointerDown });
    expect([await opensList(trigger()), onPointerDown.mock.calls.length]).toEqual([!isLocked, 1]);
  });

  it("stays closed when the handler of the caller prevents it", async () => {
    await show(false, {}, { onPointerDown: (event) => event.preventDefault() });
    expect(await opensList(trigger())).toBe(false);
  });
});
