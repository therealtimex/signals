import { describe, expect, it } from "vitest";
import { readSkippedContactIds, readXHandle, readXOnlyPeople } from "./snowball-x-only";

describe("readXHandle (#756)", () => {
  it.each([
    ["ada_example", "ada_example"],
    [" @Ada_Example ", "Ada_Example"],
    ["https://x.com/ada_example", "ada_example"],
    ["https://twitter.com/@ada_example/?lang=en", "ada_example"],
    ["www.x.com/ada_example#top", "ada_example"],
  ])("reads %s", (account, handle) => expect(readXHandle(account)).toBe(handle));

  it.each([
    "", "@", "ada example", "a_name_longer_than_15", "none", "https://x.com/i/user/5", "https://x.com/home",
    "https://x.com.evil.example/ada", "https://evil.example/x.com/ada", "javascript:alert(1)", 5, null, undefined,
  ])("answers null for %s", (account) => expect(readXHandle(account)).toBeNull());
});

it("reads the stored list, and leaves out what isn't one of its entries (#756)", () => {
  const known = { name: "Ben", contactId: "c1", matchedByRun: true };
  const xOnlyPeople = [{ name: "Ada", xHandle: "ada" }, known, { name: "Cleo", contactId: "../x" }, { xHandle: "dora" }, null, 5];
  expect(readXOnlyPeople({ xOnlyPeople })).toEqual([{ name: "Ada", xHandle: "ada" }, known]);
  expect(readSkippedContactIds({ xOnlyPeople: [...xOnlyPeople, { name: "Eli", contactId: "c2" }] })).toEqual(["c1"]);
  for (const result of [{}, { xOnlyPeople: null }, { xOnlyPeople: "Ada" }]) expect(readXOnlyPeople(result)).toEqual([]);
});
