/** The rule table for a profile value on an account (#754), row by row and in all combinations. */
import { describe, expect, it } from "vitest";
import { publicPlatformData, resolveProfileValues } from "@/lib/db/identity-profile-values";
import type { ContactIdentity } from "@/lib/db/types";

const KEY = "signalsProfile";
const row = (columns: Partial<ContactIdentity>, data: Record<string, unknown> | string = {}) => ({
  platform: "x", headline: null, bio: null, location: null, websiteUrl: null, avatarUrl: null,
  platformData: typeof data === "string" ? data : JSON.stringify(data), ...columns,
}) as ContactIdentity;

/** What a write leaves: the value, and the note (undefined = none). */
function write(stored: ContactIdentity, ...args: [Parameters<typeof resolveProfileValues>[1], ["bio"]?]) {
  const result = resolveProfileValues(stored, ...args);
  const data = JSON.parse(result.platformData ?? stored.platformData!) as Record<string, Record<string, unknown> | undefined>;
  return { bio: (result.bio === undefined ? stored.bio : result.bio) || null, note: data[KEY]?.bio };
}

describe("a value that the platform sends", () => {
  // One line for each kind of row: what is stored and noted, then the result for nothing, A and B.
  const kinds = [
    ["empty, not known", null, undefined, [null, undefined], ["A", "A"], ["B", "B"]],
    ["A, not known", "A", undefined, ["A", undefined], ["A", "A"], ["A", undefined]],
    ["A, from the platform", "A", "A", ["A", "A"], ["A", "A"], ["B", "B"]],
    ["A, set here", "A", null, ["A", null], ["A", null], ["A", null]],
    ["cleared here", null, null, [null, null], [null, null], [null, null]],
    ["changed here without a note", "A", "X", ["A", null], ["A", null], ["A", null]],
    ["cleared here without a note", null, "X", [null, null], [null, null], [null, null]],
  ] as const;
  const ways = {
    "in the column": (sent: string | null) => [{ bio: sent }, ["bio"]] as const,
    "in the data": (sent: string | null) => [{ platformData: JSON.stringify({ bio: sent, seen: 1 }) }, undefined] as const,
  };
  const cases = kinds.flatMap(([name, bio, note, ...results]) =>
    Object.entries(ways).flatMap(([way, send]) =>
      [null, "  ", "A", "B"].map((sent) => {
        const [value, noted] = results[sent?.trim() ? (sent === "A" ? 1 : 2) : 0];
        return { name, way, send, sent, bio, note, expected: { bio: value, note: noted } };
      })));

  it.each(cases)("$name; $sent $way", ({ send, sent, bio, note, expected }) => {
    const stored = row({ bio }, note === undefined ? {} : { [KEY]: { bio: note } });
    const [data, from] = send(sent);
    expect(write(stored, data, from && ["bio"])).toEqual(expected);
  });

  it.each([
    ["the same", "A", "B", { bio: "B", note: "B" }],
    ["another text", "T", "B", { bio: "T", note: null }],
    ["nothing", null, "B", { bio: null, note: null }],
    ["nothing, and the platform sends nothing", null, null, { bio: null, note: null }],
  ])("reads the data of an earlier version: beside A in the data the column has %s", (_name, bio, sent, expected) => {
    expect(write(row({ bio }, { bio: "A" }), { bio: sent }, ["bio"])).toEqual(expected);
  });

  it("is no news when the stored data is only written back", () => {
    const stored = row({ bio: "B" }, { bio: "A", [KEY]: { bio: "B" } });
    expect(write(stored, { platformData: JSON.stringify({ bio: "A", seen: 1 }) })).toEqual({ bio: "B", note: "B" });
    expect(write(stored, { platformData: JSON.stringify({ bio: "C" }) })).toEqual({ bio: "C", note: "C" });
    // In the column it is what the platform sends now.
    expect(write(stored, { bio: "A" }, ["bio"])).toEqual({ bio: "A", note: "A" });
  });

  it("follows an old picture on the platform's own host only", () => {
    const next = "https://pbs.twimg.com/new.png";
    const after = (avatarUrl: string) =>
      resolveProfileValues(row({ avatarUrl }), { avatarUrl: next }, ["avatarUrl"]).avatarUrl;
    expect(after("https://pbs.twimg.com/old.png")).toBe(next);
    expect(after("https://eviltwimg.com/old.png")).toBeUndefined();
    expect(after("https://example.com/twimg.com.png")).toBeUndefined();
  });
});

describe("a value that is set here", () => {
  it.each([
    ["typed", "T", { bio: "T", note: null }],
    ["cleared", "", { bio: null, note: null }],
    ["cleared with spaces", "  ", { bio: null, note: null }],
    ["sent back unchanged", "A", { bio: "A", note: "A" }],
  ])("%s", (_name, bio, expected) => {
    expect(write(row({ bio: "A" }, { [KEY]: { bio: "A" } }), { bio })).toEqual(expected);
  });

  it("wins over the value in the data of the same call", () => {
    expect(write(row({ bio: "A" }), { bio: "T", platformData: JSON.stringify({ bio: "B" }) }))
      .toEqual({ bio: "T", note: null });
  });
});

describe("the note in platform_data", () => {
  it("outlives new data, and one that a caller sends is ignored", () => {
    const stored = row({ bio: "T" }, { old: 1, [KEY]: { bio: null } });
    const sent = { fresh: 1, [KEY]: { bio: "T", headline: null } };
    expect(JSON.parse(resolveProfileValues(stored, { platformData: JSON.stringify(sent) }).platformData!))
      .toEqual({ fresh: 1, [KEY]: { bio: null } });
  });

  it("leaves data it cannot read as it is", () => {
    for (const data of ["not json", "[1]"]) {
      expect(resolveProfileValues(row({}, data), { bio: "New" })).toEqual({ bio: "New", platformData: data });
    }
  });

  it("is kept where the data was JSON null", () => {
    expect(write(row({ bio: "A" }, "null"), { bio: "" })).toEqual({ bio: null, note: null });
    expect(resolveProfileValues(undefined, { platformData: "null" })).toEqual({ platformData: "null" });
  });

  it("writes no data when nothing changed", () => {
    expect(resolveProfileValues(row({ bio: "A" }), { bio: "A" })).toEqual({ bio: "A" });
  });

  it("is taken out for everybody else", () => {
    expect(publicPlatformData(JSON.stringify({ a: 1, [KEY]: {} }))).toBe('{"a":1}');
    expect(publicPlatformData('{"a":1,"signals\\u0050rofile":{"bio":null}}')).toBe('{"a":1}');
    for (const data of [null, undefined, "{}", "null", '{"a":"\\u00e9"}', "not json", `not json ${KEY}`]) expect(publicPlatformData(data)).toBe(data);
  });
});
