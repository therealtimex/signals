import { resolveMx } from "node:dns/promises";
import { describe, expect, it } from "vitest";

/** The guard as the unit project sets it up, checked from inside a test file. */
describe("a unit test that looks a name up", () => {
  // It fails as it should, in the check after the test: the test itself catches the error.
  it.fails("fails also when the code catches the error", async () => {
    await resolveMx("mail.example").catch(() => undefined);
  });

  it("doesn't fail the test after it", () => {
    expect(resolveMx).toBeTypeOf("function");
  });
});
