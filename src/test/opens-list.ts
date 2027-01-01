import { act } from "react";

/** Presses the mouse on a choice and says whether its list opened, which it closes again. `pointerdown` reaches the button also in a disabled fieldset, as in Chromium. */
export async function opensList(trigger: HTMLElement): Promise<boolean> {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  // In a browser :disabled knows the fieldset around a button, in happy-dom it doesn't.
  const matches = trigger.matches.bind(trigger);
  trigger.matches = (selector: string) => matches(selector) || (selector === ":disabled" && trigger.closest("fieldset[disabled]") !== null);
  try {
    await act(async () => { trigger.dispatchEvent(new PointerEvent("pointerdown", { button: 0, pointerType: "mouse", bubbles: true, cancelable: true })); await settle(); });
  } finally {
    Reflect.deleteProperty(trigger, "matches");
  }
  const isOpen = document.querySelector('[role="listbox"]') !== null;
  if (isOpen) await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); await settle(); });
  return isOpen;
}
