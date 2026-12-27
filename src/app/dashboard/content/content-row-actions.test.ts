import { describe, expect, it } from "vitest";
import { getContentRowActionKinds, getOpenPlatformLabel, isMoreThanText } from "./content-row-actions";

const base = {
  hasRetryPayload: false,
  hasThread: false,
  hasPlatformUrl: false,
  stale: false,
  hasJob: false,
};

describe("getContentRowActionKinds", () => {
  it.each([
    ["draft", { ...base }, ["edit"]],
    ["queued", { ...base, hasThread: true }, ["open-thread"]],
    ["publishing", { ...base, hasThread: true }, ["open-thread"]],
    ["published", { ...base, hasThread: true, hasPlatformUrl: true }, ["open-thread", "open-platform"]],
    ["imported", { ...base, hasPlatformUrl: true }, ["open-platform"]],
    ["failed", { ...base, hasRetryPayload: true, hasThread: true, hasJob: true }, ["retry", "open-thread", "mark-failed"]],
    ["unconfirmed", { ...base, hasRetryPayload: true, hasThread: true, hasJob: true }, ["open-thread"]],
    ["published", { ...base, stale: true, hasJob: true }, ["mark-failed"]],
  ])("returns the %s action contract", (status, options, expected) => {
    expect(getContentRowActionKinds({ status, ...options })).toEqual(expected);
  });

  it("keeps the platform affordance independent from lifecycle status", () => {
    expect(
      getContentRowActionKinds({ status: "draft", ...base, hasPlatformUrl: true })
    ).toEqual(["edit", "open-platform"]);
  });
});

describe("a draft whose last job failed (#823)", () => {
  it("has Retry instead of Edit when the editor would send only a part of it", () => {
    const draft = { status: "draft", ...base, hasRetryPayload: true, hasJob: true };
    expect(getContentRowActionKinds({ ...draft, editorLosesPart: true })).toEqual(["retry"]);
    expect(getContentRowActionKinds(draft)).toEqual(["edit"]);
  });

  it.each([
    [{ kind: "quote" }, true],
    [{ kind: "repost" }, true],
    [{ kind: "original", threadTexts: ["Two"] }, true],
    [{ kind: "original", threadTexts: [] }, false],
    [{ kind: "original" }, false],
    [{}, false],
    [undefined, false],
  ])("knows what the editor has of %j", (payload, expected) => {
    expect(isMoreThanText(payload)).toBe(expected);
  });
});

describe("getOpenPlatformLabel", () => {
  it("names the destination when known", () => {
    expect(getOpenPlatformLabel("X")).toBe("Open on X");
    expect(getOpenPlatformLabel(null)).toBe("Open on platform");
  });
});
