// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionToast } from "@/components/action-toast";

describe("ActionToast", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  });

  /** A parent that passes a new function on every render, as ActionCards does. */
  function render(onDismiss: () => void, key = "one") {
    act(() =>
      root.render(
        createElement(ActionToast, {
          key,
          message: "Imported",
          actionLabel: "View in Runs",
          onAction: () => {},
          onDismiss: () => onDismiss(),
        })
      )
    );
  }

  it("closes 10 seconds after it appeared when the parent renders again", () => {
    const first = vi.fn();
    const latest = vi.fn();
    render(first);
    act(() => vi.advanceTimersByTime(6_000));
    render(latest);
    act(() => vi.advanceTimersByTime(3_999));
    expect(latest).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));

    expect(latest).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
  });

  it("gives a new toast its own 10 seconds", () => {
    const onDismiss = vi.fn();
    render(onDismiss);
    act(() => vi.advanceTimersByTime(6_000));
    render(onDismiss, "two");
    act(() => vi.advanceTimersByTime(9_999));
    expect(onDismiss).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("does not close after it is gone", () => {
    const onDismiss = vi.fn();
    render(onDismiss);
    act(() => root.render(null));
    act(() => vi.advanceTimersByTime(20_000));
    expect(onDismiss).not.toHaveBeenCalled();
  });
});
