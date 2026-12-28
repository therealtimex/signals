import { describe, expect, it } from "vitest";
import { buildWritingUnits, mergeContentWriting } from "@/lib/writing/content-writing";
import { getContentRowActionKinds, getOpenPlatformLabel, isFromWritingWorkflow, isMoreThanText } from "./content-row-actions";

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

describe("a post of the writing workflow (#823)", () => {
  it("has no Retry, which would always be refused, and a draft keeps Edit", () => {
    const options = { ...base, hasRetryPayload: true, hasJob: true, fromWritingWorkflow: true };
    expect(getContentRowActionKinds({ status: "failed", ...options })).toEqual(["mark-failed"]);
    expect(getContentRowActionKinds({ status: "draft", ...options, editorLosesPart: true })).toEqual(["edit"]);
  });

  it("is known by its record", () => {
    const record = mergeContentWriting({}, {
      schemaVersion: 1, surface: "x/post", capability: { publish: "direct" }, units: buildWritingUnits(["Hello"]),
    });
    expect(isFromWritingWorkflow(record)).toBe(true);
    expect(isFromWritingWorkflow('{"writing":null}')).toBe(true);
    for (const other of [null, undefined, "", "not JSON", "[]", "null", '{"threadTexts":["Two"]}']) {
      expect(isFromWritingWorkflow(other)).toBe(false);
    }
  });
});

describe("getOpenPlatformLabel", () => {
  it("names the destination when known", () => {
    expect(getOpenPlatformLabel("X")).toBe("Open on X");
    expect(getOpenPlatformLabel(null)).toBe("Open on platform");
  });
});
