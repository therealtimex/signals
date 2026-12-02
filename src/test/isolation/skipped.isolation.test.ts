import { describe, it } from "vitest";

// Every test here is skipped, so Vitest runs no `afterAll` for this file, while setup-env has
// already made its data dir. `scripts/test-test-isolation.mjs` checks the run removes it anyway.
describe.skip("isolation project: a fully skipped file", () => {
  it("never runs", () => {
    throw new Error("unreachable");
  });
});
