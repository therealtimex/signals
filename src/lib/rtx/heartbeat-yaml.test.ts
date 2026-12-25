import { describe, expect, it } from "vitest";

import { describeYaml, readYaml, YamlRejected, YamlUnknown } from "@/lib/rtx/heartbeat-yaml";

/**
 * What js-yaml 4.1.0 in RealTimeX makes of each text, captured there; null when it rejects the
 * text. `npm run contract:heartbeat` compares many more with the library itself.
 */
const CAPTURED: Array<[string, string | null]> = [
  ["- !\n  &b\n  x\n- *b", '["x",{},]'],
  ["a: !<> x", null],
  ["a: !!set { b, c }", '{"a":{"b":null,"c":null,},}'],
  ["a: !!set { b: 1 }", null],
  ["a: !!omap [b: c, d: e]", '{"a":[{"b":"c",},{"d":"e",},],}'],
  ["a: !!omap [b: c, b: e]", null],
  ["a: !!pairs [b: c, b: e]", '{"a":[["b","c",],["b","e",],],}'],
  ["", "null"],
  ["a: b", '{"a":"b",}'],
  ["a: 1\nb: 0x1F\nc: 1_000\nd: .5\ne: -0\nf: 0o17\ng: 1e3", '{"a":1,"b":31,"c":1000,"d":0.5,"e":0,"f":15,"g":1000,}'],
  ["a: ~\nb: null\nc:\nd: True\ne: yes", '{"a":null,"b":null,"c":null,"d":true,"e":"yes",}'],
  ["a: 2026-12-23\nb: 2026-12-23 10:11:12.5 +7", '{"a":date 1797984000000,"b":date 1797995472500,}'],
  ["[ name: a, {b}, c ]", '[{"name":"a",},{"b":null,},"c",]'],
  ["{ ? k : v, ? x, \"q\":1 }", '{"k":"v","x":null,"q":1,}'],
  ["? id\n:\n  x", '{"id":"x",}'],
  ["? [a]\n: b", '{"a":"b",}'],
  ["- - a\n  - b\n-\n  c: d", '[["a","b",],{"c":"d",},]'],
  ["a: &x 1\nb: *x", '{"a":1,"b":1,}'],
  ["a: &m { c: 1 }\nb:\n  <<: *m\n  d: 2", '{"a":{"c":1,},"b":{"c":1,"d":2,},}'],
  ["a:\n  <<: [{ x: 1 }, { x: 2, y: 3 }]", '{"a":{"x":1,"y":3,},}'],
  ["!!str a: !!int \"5\"\nb: !!bool \"true\"\nc: !!null ''", null],
  ["a: \"x\\x41\\\n  y\\u00e9\\n\"", "{\"a\":\"xAyé\\n\",}"],
  ["a: 'it''s\n\n  two'", "{\"a\":\"it's\\ntwo\",}"],
  ["a: one\n  two\n\n  three", "{\"a\":\"one two\\nthree\",}"],
  ["a: |2-\n   x\n  y\n\n", "{\"a\":\" x\\ny\",}"],
  ["a: >+\n  x\n  y\n\n    z\n\n", "{\"a\":\"x y\\n\\n  z\\n\\n\",}"],
  ["a: |\n  # no\n  t: x\nb: 1", "{\"a\":\"# no\\nt: x\\n\",\"b\":1,}"],
  ["a: b # c\n# d\n...\n# e", '{"a":"b",}'],
  ["a: b#c\nb: '#'", '{"a":"b#c","b":"#",}'],
  ["\ufeffa: b\r\nc: d\r\n", '{"a":"b","c":"d",}'],
  ["a:\n- b\nc: d", '{"a":["b",],"c":"d",}'],
  ["a: b: c", null],
  ["a b", '"a b"'],
  ["a: b\n c: d", null],
  ["a: 1\na: 2", null],
  ["a:\n\tb: c", null],
  ["a: \"x\" y", null],
  ["a: %x", null],
  ["a: `x`", null],
  ["a: @x", null],
  ["a: *x", null],
  ["a: \"x", null],
  ["a: [b", null],
  ["a: \"\\q\"", null],
  ["a: !!int x", null],
  ["a: !x y", null],
  ["a: b\n---\nc: d", null],
  ["- a\nb: c", null],
  ["a: \u0007", null],
  ["a: |x\n  y", null],
  ["*a : b", null],
  ["a: &x &y b", null],
];

/** The value, or null for a text that is not read. */
function read(text: string): string | null {
  try {
    return describeYaml(readYaml(text));
  } catch (error) {
    if (error instanceof YamlRejected || error instanceof YamlUnknown) return null;
    throw error;
  }
}

describe("readYaml", () => {
  it.each(CAPTURED)("reads %j as RealTimeX does", (text, value) => {
    expect(read(text)).toBe(value);
  });

  it.each([
    ["a: b: c", 0, "a text has a colon with a blank behind it"],
    ["d: &x 1\na: b: c", 1, "a text has a colon with a blank behind it"],
    ["a: b\nc", 1, "there is a text where RealTimeX expects a field"],
    ["a: b\na: c", 1, "the field `a` stands twice"],
    ["a: 1\nb: [c\nd: e", 2, "a list in brackets or braces is not right"],
    ["a: 1\nb: [c,\n", 1, "a bracket or brace opens there and isn't closed"],
    ['a: 1\nb: "c\n\nd', 1, "a quote opens there and isn't closed"],
    ['a: "\\q"', 0, "a text in double quotes has a backslash"],
    ["a: b\n\tc: d", 1, "a line is indented with a tab"],
    ["a:\n- b\nc: *d", 2, "a text begins with `*`"],
    ["a: b\n<<: c", 1, "`<<:` needs a mapping"],
  ])("says at which line RealTimeX rejects %j, and why", (text, line, message) => {
    let error: unknown;
    try {
      readYaml(text);
    } catch (thrown) {
      error = thrown;
    }
    expect(error).toBeInstanceOf(YamlRejected);
    expect(error).toMatchObject({ line, begin: null, message: expect.stringContaining(message) });
  });

  it("says where a text begins that goes on until the mistake", () => {
    expect(() => readYaml("a: b\nc: x\n  - d\n  e: f")).toThrow(expect.objectContaining({ line: 3, begin: 1 }));
  });

  it("notes a quote that may have been left open", () => {
    const lineOf = (text: string) => {
      let found: number | null = null;
      readYaml(text, (line) => (found = line));
      return found;
    };
    expect(lineOf('a: 1\nb: "x\n  c:d"')).toBeNull();
    expect(lineOf('a: 1\nb: "x\n  c: y"')).toBe(1);
    expect(lineOf("a: 1\nb: 'x\n  - '")).toBe(1);
    expect(lineOf('a: 1\nb: "one\n  two"\nc: "d: e"')).toBeNull();
  });

  it("leaves out what HEARTBEAT.md has no use for", () => {
    for (const text of ["%YAML 1.2\n---\na: b", "a: !!binary aGk=", "a: { __proto__: 1 }"]) {
      expect(() => readYaml(text), text).toThrow(YamlUnknown);
    }
  });

  it("gives up on values that nest too deep", () => {
    const nested = (depth: number) => readYaml(`a: ${"[".repeat(depth)}${"]".repeat(depth)}`);
    expect(describeYaml(nested(400))).toContain("[".repeat(400));
    expect(() => describeYaml(nested(600))).toThrow(YamlUnknown);
  });

  it("gives up on aliases that stand for too much", () => {
    let text = "a0: &a0 [x, x]\n";
    for (let at = 1; at < 60; at += 1) text += `a${at}: &a${at} [*a${at - 1}, *a${at - 1}]\n`;
    expect(() => describeYaml(readYaml(text))).toThrow(YamlUnknown);
  });
});
