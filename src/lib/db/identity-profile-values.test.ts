/** The rule table for a profile value on an account (#754), row by row and in all combinations. */
import { describe, expect, it } from "vitest";
import { publicPlatformData, resolveProfileValues } from "@/lib/db/identity-profile-values";
import type { ContactIdentity } from "@/lib/db/types";

const KEY = "signalsProfile";
const TEXT_KEY = "signalsProfileData";
/** Raw data that can't take a key: it is accepted, so an edit must be noted beside it. */
const NO_OBJECT = ["[1]", ' [ {"bio":"In a list"} ] ', "42", '"text"', "true", "null", "", "not json", '{"bio":"cut', `[{"${KEY}":{"bio":"x"}}]`, `not json ${KEY}`];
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

  it.each(NO_OBJECT)("is kept beside data that is no JSON object: %j", (data) => {
    // Nothing to note: the data stays as it was sent.
    expect(resolveProfileValues(undefined, { platformData: data })).toEqual({ platformData: data });
    expect(publicPlatformData(data)).toBe(data);

    const edit = (columns: Partial<ContactIdentity>, stored: string, change: Partial<ContactIdentity>) =>
      resolveProfileValues(row(columns, stored), change).platformData!;
    const edited = edit({ bio: "A" }, data, { bio: "" });
    expect(JSON.parse(edited)).toEqual({ [TEXT_KEY]: data, [KEY]: { bio: null } });
    expect(publicPlatformData(edited)).toBe(data);

    // A second edit keeps the first text, and the cleared field stays empty.
    const again = edit({}, edited, { location: "Hue" });
    expect(JSON.parse(again)).toEqual({ [TEXT_KEY]: data, [KEY]: { bio: null, location: null } });
    expect(write(row({}, again), { bio: "B" }, ["bio"])).toEqual({ bio: null, note: null });
  });

  it.each(NO_OBJECT)("outlives new data that is no JSON object: %j", (data) => {
    for (const old of [{ old: 1, [KEY]: { bio: null } }, { [TEXT_KEY]: "[0]", [KEY]: { bio: null } }]) {
      const { platformData } = resolveProfileValues(row({}, old), { platformData: data });
      expect(JSON.parse(platformData!)).toEqual({ [TEXT_KEY]: data, [KEY]: { bio: null } });
      expect(publicPlatformData(platformData)).toBe(data);
    }
  });

  it("drops the old text when new data is an object", () => {
    const stored = row({}, { [TEXT_KEY]: "[0]", [KEY]: { bio: null } });
    const { platformData } = resolveProfileValues(stored, { platformData: '{"bio":"B"}' });
    expect(JSON.parse(platformData!)).toEqual({ bio: "B", [KEY]: { bio: null } });
  });

  it("ignores the second internal key too when a caller sends it", () => {
    const stored = row({}, { old: 1, [KEY]: { bio: null } });
    for (const sent of [{ [TEXT_KEY]: "[9]", extra: 1 }, { [TEXT_KEY]: "[9]", [KEY]: { bio: "B" }, extra: 1 }]) {
      const text = JSON.stringify(sent);
      expect(resolveProfileValues(undefined, { platformData: text })).toEqual({ platformData: '{"extra":1}' });
      expect(JSON.parse(resolveProfileValues(stored, { platformData: text }).platformData!))
        .toEqual({ extra: 1, [KEY]: { bio: null } });
    }
    // Stored by an earlier version, which didn't know the key: the rest of the data is kept.
    expect(publicPlatformData(JSON.stringify({ a: 1, [TEXT_KEY]: "[9]" }))).toBe('{"a":1}');
  });

  // Numbers that JavaScript would write differently, and text that looks like the end of a value.
  const VALUES = ["12345678901234567890", "-0", "1.0", "1E400", "0.12345678901234567890", '"a,}]\\"{["', '"\\\\"',
    '{"id":12345678901234567890,"signalsProfile":1}', '[[12345678901234567890],{"a":{}}]', "{}", "[]", "null", " true "];
  const objects = [
    "{}",
    ...VALUES.map((value) => `{"id":${value}}`),
    ...VALUES.map((value, index) => `{ "" : ${value},\n "a\\"b,}": ${VALUES[(index + 1) % VALUES.length]} , "id":${value} }`),
    '{"id":12345678901234567890,"id":12345678901234567891}',
  ];

  it.each(objects)("leaves the text of the data as it was sent: %s", (text) => {
    expect(publicPlatformData(text)).toBe(text);
    let stored = row({ bio: "A" }, text);
    const changes: Partial<ContactIdentity>[] = [{ bio: "B" }, { bio: "" }, { location: "Hue" }];
    for (const change of changes) {
      const { platformData, ...columns } = resolveProfileValues(stored, change);
      stored = { ...stored, ...columns, platformData: platformData ?? stored.platformData };
      expect(stored.platformData).toContain(KEY);
      expect(publicPlatformData(stored.platformData)).toBe(text);
    }
    expect(JSON.parse(stored.platformData!)).toEqual({ ...JSON.parse(text), [KEY]: { bio: null, location: null } });
    // New data over the note keeps its text too.
    const { platformData } = resolveProfileValues(row({}, { old: 1, [KEY]: { bio: null } }), { platformData: text });
    expect(publicPlatformData(platformData)).toBe(text);
  });

  it.each(objects)("cuts the internal keys out of what a caller sends, wherever they stand: %s", (text) => {
    const inner = text.slice(1, -1);
    const members = inner ? [inner] : [];
    for (const key of [KEY, TEXT_KEY, "signals\\u0050rofile"]) {
      const internal = `"${key}":{"bio":[1,"}"]}`;
      for (const sent of [[internal, ...members], [...members, internal], [internal, ...members, internal]]) {
        expect(resolveProfileValues(undefined, { platformData: `{${sent.join(",")}}` })).toEqual({ platformData: text });
      }
    }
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
