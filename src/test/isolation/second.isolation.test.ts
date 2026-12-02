import { describe, it } from "vitest";
import { expectOwnFreshDataDir } from "./own-data-dir";

// One of three files the `isolation` project runs in one process (see vitest.config.ts).
describe("isolation project: second file", () => {
  it("gets a new data dir of its own, directly in the run root", () => {
    expectOwnFreshDataDir("second.marker");
  });
});
