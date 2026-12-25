/**
 * Generated texts for `npm run contract:heartbeat`: YAML in every form, right and wrong, and
 * HEARTBEAT.md files that mix two and three forms Signals rarely meets. The same seed gives the
 * same texts.
 */

function random(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  return {
    pick: <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)],
    chance: (share: number) => next() < share,
    below: (limit: number) => Math.floor(next() * limit),
  };
}

const WORDS = [
  "a", "id", "name", "tasks", "b c", "it's", "x#y", "p # c", "1", "0x1F", "-0", "-000", "1_000", "0_1", "1e3", ".5",
  "-.inf", ".nan", "~", "null", "true", "False", "2026-12-23", "2026-12-23 10:11:12.5 +7", "<<", "a:b", ":a", "-a",
  "?a", "...", "---", "--- x", "caf\u00e9", "\u0085", "\u2028", "\ufeff", "a\\b", "@y", "`z", "\u0007", "0o17",
  "0b101", "+12", "1.", "-", "?", ":", "| x", ">", "\u00a0b", "__proto__",
];
const QUOTED = [
  '"x"', "'y'", "'it''s'", '"a\\n\\x41\\u00e9b"', '"a\n b"', "'a\n\n  b '", '"a \\\n  b"', '"a\\qb"', '"', "'", '"x',
  '"\\\\"', '"a\\\tb"', '"\t"', '"\u0007"', "''", '""', '"k" ', '"a\n---\nb"', '"a\r\nb"', '"\\U0001F600"', '"<<"',
];
const PROPERTIES = [
  "&a ", "&b ", "!!str ", "!!int ", "!!bool ", "!!null ", "!!seq ", "!!map ", "!!float ", "!!merge ", "!!timestamp ",
  "! ", "!x ", "!<tag:yaml.org,2002:str> ", "!!str &a ", "&a !!map ", "&a\n", "!!str\n  ", "!!int\n ", "!!foo ", "& ",
  "!!binary ", "!!omap ", "!!set ", "!!pairs ", "!e!x ", "!<> ", "!\n  &b\n  ", "&a !\n ", "!<!> ", "!!s%74r ",
];
const TEXT_MARKS = ["|", ">", "|-", "|+", ">-", ">+", "|2", "|1-", ">+1", "| # c", "|x", "|0", "|++", "|#c"];
const SLIPS = [
  " ", "\n", ":", "-", "#", "'", '"', "[", "}", ",", "&", "*", "!", "?", "\t", "|", "<<: *a", "\\", "\r", "{",
];

/** YAML texts, many of them with a mistake. */
export function generateYamlTexts(count: number, seed: number): string[] {
  const { pick, chance, below } = random(seed);
  const pad = (width: number) => " ".repeat(Math.max(0, width));
  const property = () => (chance(0.1) ? pick(PROPERTIES) : "");
  const scalar = () => property() + (chance(0.5) ? pick(WORDS) : chance(0.7) ? pick(QUOTED) : pick(["*a", "*b", "*a ", "*c"]));
  const gap = () => pick(["", " ", " ", " ", "  ", "\n", "\n  ", "\n    ", " # c\n ", "\t", "\n\t", " \t "]);
  const behind = () => pick(["", "", "", "", "", " # c", "\n", "\n# c", "\n    # c", " ", "\t", "\r"]);
  const flow = (depth: number): string => {
    const isMap = chance(0.5);
    const inner = (share: number) => (depth > 0 && chance(share) ? flow(depth - 1) : scalar());
    let text = property() + (isMap ? "{" : "[");
    for (let left = below(4); left > 0; left -= 1) {
      text += gap() + (chance(0.07) ? "? " : "") + (chance(0.05) ? "<<" : inner(0.2));
      if (chance(isMap ? 0.75 : 0.2)) text += pick(["", "", " ", "\n"]) + ":" + pick([" ", " ", "", "\n "]) + inner(0.25);
      text += gap() + (left > 1 || chance(0.15) ? pick([",", ",", ",", ",,", ""]) : "");
    }
    return text + (chance(0.04) ? "" : isMap ? "}" : "]") + (chance(0.05) ? " x" : "");
  };
  const longText = (indent: number) => {
    const lines = Array.from({ length: below(4) }, () =>
      pick(["", pad(indent) + pick(WORDS), `${pad(indent + 2)}x`, `${pad(indent)}\ty`, "   ", `${pad(indent - 1)}z`, `${pad(indent)}# no`, `${pad(indent)}- a: b`]),
    );
    return [pick(TEXT_MARKS), ...lines, ""].join("\n");
  };
  const value = (indent: number, depth: number): string => {
    const kind = below(100);
    if (kind < 42) return ` ${scalar()}${chance(0.1) ? `\n${pad(indent + below(3))}${pick(WORDS)}` : ""}${behind()}\n`;
    if (kind < 55) return ` ${flow(2)}${behind()}\n`;
    if (kind < 66) return ` ${property()}${longText(indent + 2)}`;
    if (kind < 72) return `${behind()}\n`;
    if (depth <= 0) return " x\n";
    const block = chance(0.5) ? map(indent + pick([0, 1, 2, 2, 2, 4]), depth - 1) : list(indent + pick([0, 0, 2, 2, 1]), depth - 1);
    return `${chance(0.15) ? ` ${pick(PROPERTIES)}` : ""}${behind()}\n${block}`;
  };
  const key = () =>
    property() +
    (chance(0.05) ? "<<" : chance(0.05) ? "*a " : chance(0.04) ? flow(1) : chance(0.1) ? pick(QUOTED) : pick(["a", "b", "c", "id", "name", "d e", "k1", "k2", "k3", "k4", pick(WORDS)]));
  const entry = (indent: number, depth: number) =>
    chance(0.06)
      ? `${pad(indent)}?${value(indent, depth)}${chance(0.8) ? `${pad(indent)}:${value(indent, depth)}` : ""}`
      : `${pad(indent)}${key()}${chance(0.2) ? " " : ""}${chance(0.02) ? "" : ":"}${value(indent, depth)}`;
  const between = () => (chance(0.04) ? pick(["\n", "# c\n", "  # c\n", "\t\n", "...\n", "---\n", " x\n", "%A b\n", "\t# c\n"]) : "");
  function map(indent: number, depth: number): string {
    return Array.from({ length: 1 + below(3) }, () => entry(chance(0.03) ? indent + 1 : indent, depth) + between()).join("");
  }
  function list(indent: number, depth: number): string {
    return Array.from({ length: 1 + below(3) }, () => {
      const kind = depth > 0 ? below(100) : 100;
      const item =
        kind < 35 ? map(indent + 2, depth - 1).slice(indent + 1) : kind < 42 ? list(indent + 2, depth - 1).slice(indent + 1) : value(indent, depth);
      return `${pad(chance(0.03) ? indent - 1 : indent)}-${item}${between()}`;
    }).join("");
  }
  const spoil = (text: string) => {
    const at = below(text.length);
    return chance(0.5) ? text.slice(0, at) + text.slice(at + 1 + below(3)) : text.slice(0, at) + pick(SLIPS) + text.slice(at);
  };
  return Array.from({ length: count }, () => {
    let text = pick([() => map(0, 3), () => map(0, 3), () => list(0, 3), () => flow(3), () => map(below(3), 2), scalar])();
    if (chance(0.4)) text = spoil(chance(0.5) ? spoil(text) : text);
    if (chance(0.08)) text = text.replace(/\n/g, "\r\n");
    if (chance(0.03)) text = `\ufeff${text}`;
    return chance(0.1) ? text.replace(/\n$/, "") : text;
  });
}

/** Forms that few files have and RealTimeX accepts: an item of the list, or a setting above it. */
export const RARE_FORMS: Record<string, string> = {
  "flow, plain over lines": "- { name: x, prompt: do\n    more }\n",
  "flow ? key": "- { ? name : x, prompt: do }\n",
  "flow pair in list": "- name: x\n  prompt: p\n  skills: [a: b]\n",
  "tag str": "- name: !!str x\n  prompt: do\n",
  "tag int": "- name: x\n  timeout: !!int \"900\"\n  prompt: do\n",
  "tag bool": "- name: x\n  default: !!bool \"true\"\n  prompt: do\n",
  "tag set": "- name: x\n  runtime-options: !!set { a, b }\n  prompt: do\n",
  "tag omap": "- name: x\n  runtime-options: !!omap [ a: 1 ]\n  prompt: do\n",
  "tag bang": "- name: ! x\n  prompt: do\n",
  "tag bang date": "- name: x\n  model: ! 2026-01-01\n  prompt: do\n",
  "tag verbatim": "- name: !<tag:yaml.org,2002:str> x\n  prompt: do\n",
  "date": "- name: x\n  model: 2026-01-01\n  prompt: do\n",
  "date id twice": "- name: x\n  id: 2026-01-01\n  prompt: do\n",
  "prompt list": "- name: x\n  prompt: [a, b]\n",
  "prompt map": "- name: x\n  prompt: {a: b}\n",
  "prompt template": "- name: x\n  prompt: {{X}}\n",
  "interval list": "- name: x\n  interval: [1h]\n  prompt: do\n",
  "cron ?": "- name: x\n  cron: 0 8 ? * *\n  prompt: do\n",
  "cron #": "- name: x\n  cron: \"0 8 * * 1#1\"\n  prompt: do\n",
  "dash anchor map": "- &a\n  name: x\n  prompt: do\n",
  "alias key": "- name: &k cwd\n  prompt: do\n  *k : y\n",
  "alias name": "- name: &k x\n  prompt: *k\n",
  "alias redefinition": "- name: &k x\n  model: &k y\n  prompt: *k\n",
  "alias in flow tight": "- name: &k x\n  prompt: do\n  skills: [*k,*k]\n",
  "alias w/ colon": "- name: &k:1 x\n  prompt: *k:1\n",
  "merge list": "- name: x\n  owner: &m { pluginId: a }\n  prompt: do\n  runtime-options:\n    <<: [*m]\n",
  "merge override": "- name: x\n  <<: { name: y, prompt: z }\n  prompt: do\n",
  "merge twice": "- name: x\n  <<: { cwd: y }\n  <<: { model: y }\n  prompt: do\n",
  "explicit key": "- ? name\n  : x\n  ? prompt\n  : do\n",
  "explicit key same-line map": "- ? name\n  : x\n  prompt: do\n",
  "NEL": "- name: x\n  prompt: \"a\u0085b\"\n",
  "emoji escape": "- name: x\n  prompt: \"\\U0001F680\"\n",
  "quoted over lines": "- name: x\n  prompt: \"a\n\n    b \\\n    c\"\n",
  "quoted with trailing blank": "- name: x\n  prompt: \"a \n    b\"\n",
  "prompt blank": "- name: x\n  prompt: \" \"\n",
  "name list": "- name: [x]\n  prompt: do\n",
  "executor list": "- name: x\n  executor: [shell]\n  command: do\n",
  "zone list": "heartbeat:\n  enabled: true\n  timezone: [UTC]\n",
  "every list": "heartbeat:\n  enabled: true\n  every: [30m]\n",
  "hours list": "heartbeat:\n  enabled: true\n  active-hours: { start: [08:00] }\n",
  "tagged bool": "heartbeat:\n  enabled: !!bool true\n",
  "tagged bool quoted": "heartbeat:\n  enabled: !!bool \"true\"\n",
  "zone 0": "heartbeat:\n  enabled: true\n  timezone: 0\n",
  "zone false": "heartbeat:\n  enabled: true\n  timezone: false\n",
  "hb flow lines": "heartbeat: { enabled: true,\n  custom-instructions: do\n  more }\n",
  "mainTask flow lines": "main-task: { prompt: do\n  more }\n",
};

/** Texts that look like cron expressions, about half of them wrong. */
export function generateCronTexts(count: number, seed: number): string[] {
  const { pick, chance } = random(seed);
  const numbers = ["0", "1", "05", "7", "8", "12", "13", "23", "24", "29", "30", "31", "32", "59", "60", ""];
  const names = ["MON", "sun", "sat", "jan", "Feb", "dec", "abc", "L", "5L", "?", "x"];
  const one = () => (chance(0.8) ? pick(numbers) : pick(names));
  const part = () => {
    const range = chance(0.35) ? "*" : chance(0.25) ? `${one()}-${one()}` : one();
    return range + (chance(0.15) ? `/${pick(["2", "5", "0", "", "90", "*", "1/2"])}` : "");
  };
  const field = () => part() + (chance(0.12) ? `,${part()}` : "") + (chance(0.04) ? pick(["#2", "#0", "#6", "#1#2", "H", "#1.5"]) : "");
  const easy = () => pick(["*", "*", "0", "1", "2", "*/5", "1-5", "1,2"]);
  return Array.from({ length: count }, () => {
    if (chance(0.01)) return pick(["@daily", "@Daily", "@every", "@yearly", "constructor", "0 8 ? * *", "0 0 30 2 *", "0 0 L 2 *", "0 0 30 2,2 *"]);
    return Array.from({ length: pick([1, 3, 4, 5, 5, 5, 5, 6, 6, 7]) }, () => (chance(0.6) ? easy() : field())).join(pick([" ", " ", "  "]));
  });
}

const hex = (char: string) => `\\x${char.charCodeAt(0).toString(16)}`;

/** Ways to write `key: value` in a task; `at` keeps the anchors of a file apart. */
export const ENTRY_FORMS: Array<(key: string, value: string, at: number) => string> = [
  (key, value) => `${key}: ${value}`,
  (key, value) => `${key}: ${value} # c`,
  (key, value) => `"${key}": ${value}`,
  (key, value) => `'${key}' : ${value}`,
  (key, value) => `"${hex(key[0])}${key.slice(1)}": ${value}`,
  (key, value, at) => `&k${at} ${key}: ${value}`,
  (key, value) => `!!str ${key}: ${value}`,
  (key, value) => `? ${key}\n  : ${value}`,
  (key, value) => `? ${key}\n  :\n    ${value}`,
  (key, value) => `? "${key}"\n  : ${value}`,
  (key, value) => `? !!str ${key} # c\n  # d\n  : ${value}`,
  (key, value) => `? |-\n    ${key}\n  : ${value}`,
  (key, value) => `? [${key}]\n  : ${value}`,
  (key, value, at) => `agent-type: &q${at} ${key}\n  *q${at} : ${value}`,
  (key, value) => `${key}: '${value}'`,
  (key, value) => `${key}: "${hex(value[0])}${value.slice(1)}"`,
  (key, value) => `${key}: "${value.slice(0, 4)}\\\n    ${value.slice(4)}"`,
  (key, value) => `${key}: "\n    ${value}"`,
  (key, value) => `${key}:\n    ${value}`,
  (key, value) => `${key}: # c\n    ${value}`,
  (key, value) => `${key}: >-\n    ${value}`,
  (key, value) => `${key}: |\n    ${value}`,
  (key, value) => `${key}: [${value}]`,
  (key, value) => `${key}:\n  - ${value}`,
  (key, value, at) => `${key}: &w${at} ${value}`,
  (key, value) => `${key}: !!str "${value}"`,
  (key, value) => `${key}: !<tag:yaml.org,2002:str>\n    ${value}`,
  (key, value, at) => `model: &v${at} ${value}\n  ${key}: *v${at}`,
  (key, value) => `<<: { ${key}: ${value} }`,
  (key, value) => `<<: [{ cwd: x }, { ${key}: ${value} }]`,
  (key, value) => `!!merge <<: { ${key}: ${value} }`,
];

/** Lines of a task that RealTimeX reads although they are rare; `NAME` is the scout's name. */
export const RARE_LINES = [
  "skills: [ name: a ]", "skills: [a: b]", "skills: [ a\n    b, c ]", "skills: [a,\nb]", "skills: !!seq [a]",
  "skills: !!omap [ a: b ]", "skills: !!set { a }", "owner: { pluginId: x, ? k : v }", "owner: { pluginId: x, ? k }",
  'owner: {pluginId: x, "a":b}', "runtime-options: { ? [a, b] : c }",
  "runtime-options: &o { a: 1 }\n  runtime-option-values: *o", "runtime-options: { __proto__: 1 }",
  'default: !!bool "true"', 'timeout: !!int "900"', "timeout: !!str 5", "timeout: !!null ''", "timeout: &e", "timeout: ! x",
  "cwd: 2026-12-23", "cwd: 0x10", "cwd: .nan", "cwd: {{X}}", 'cwd: "a\\\n    b"', "cwd: a\u0085b", "cwd:\tm", "cwd: ...",
  'cwd: "a\n\ntasks:\n- name: NAME\n  id: z"', "cwd: 'tasks:\n- name: NAME'", 'cwd: "\n# c\n- x"', "cwd: |\n    tasks:\n    - name: NAME",
  "cwd: |+\n    a\n\n", "cwd: |2-\n     a\n    b", "cwd: x\n   y\n    z", "cwd: a#b\n    # NAME", "? provider\n  : m", "? provider",
  "agent: @x", "agent:\n    terminal: { provider: y }", '"provider" : m', 'cron: ""',
];
const BROKEN_LINES = ["color: red", "timeout: a: b", "provider m", "provider: 'a' b", "skills: [a"];

const LIST_KEYS = [
  "tasks:", "tasks:", "tasks:", "tasks:", "tasks: # c", "tasks :", "tasks:\t", '"tasks":', "'tasks' :", "? tasks\n:", "&l tasks:", "tasks: &l",
  "tasks: !!seq", "!!str tasks:",
];
const ON = "heartbeat:\n  enabled: true\n";
const SETTINGS = [
  "", ON, ON, 'heartbeat:\n  enabled: !!bool "true"\n', "heartbeat:\n  enabled: false\n", `${ON}  timezone: [UTC]\n`, `${ON}  timezone: 0\n`,
  `${ON}  every: [30m]\n`, `${ON}  active-hours: { start: [08:00] }\n`, "heartbeat: { enabled: true }\n", '"heartbeat":\n  enabled: true\n',
  "? heartbeat\n:\n  enabled: true\n", "heartbeat: &h\n  enabled: true\n", "heartbeat:\n  <<: { enabled: true }\n",
  "heartbeat:\n  ? enabled\n  : true\n", 'heartbeat:\n  "enabled": !!bool "false"\n', `${ON}  custom-instructions: "a\ntasks:\n- name: NAME\n"\n`,
  `${ON}  custom-instructions: |\n    tasks:\n    - name: x\n`, "main-task: x\n", "main-task: &x { a: b }\n", `main-task: x\n${ON}`,
];
const GAPS = ["", "# later\n", "# later\n", "#\n", "\n", "\n# c\n\n", "  # in\n", "    # deep\n", "## Head\n", "# NAME\n"];
const DASHES = ["- ", "- ", "- ", "- &m\n  ", "- !!map\n  ", "-\n  ", "- # c\n  ", "-   # x\n\n  "];
const TOPS = ["", "", "# H\n\n", "Text *a* & b.\n\n", "\ufeff", "# H\n\n**M** : x\n\n"];
const ENDS = ["", "", "", "\n## Notes\n\nText.\n", "\n## N\n\ntasks:\n- name: later\n  prompt: p\n", "## N\nNAME\n", "...\n", "...\n# c\n"];
const FRAMES: Array<(top: string, setting: string, list: string, end: string) => string> = [
  (top, setting, list, end) => top + setting + list + end,
  (top, setting, list, end) => top + setting + list + end,
  (top, setting, list, end) => top + list + setting + end,
  (_top, setting, list, end) => `---\n${setting}${list}---\n${end}`,
  (_top, setting, list, end) => `---\n${setting || "{}\n"}---\n${list}${end}`,
  (_top, _setting, list) => `---\n# c\n---\n${list}`,
];

/**
 * Every way to write an id beside every rare line, with the scout's name as that id and with
 * another one. Around them, by chance, stand a third form, an old entry of the scout in any
 * spelling, unindented comments, headings, front matter and settings.
 */
export function generateRareFiles(name: string, seed: number): string[] {
  const { pick, chance } = random(seed);
  let at = 0;
  const entry = (key: string, value: string) => {
    at += 1;
    return chance(0.75) ? `${key}: ${value}` : pick(ENTRY_FORMS)(key, value, at);
  };
  const task = (lines: string[]) => {
    const mixed = lines.map((line) => ({ line, order: chance(0.5) })).sort((a, b) => Number(a.order) - Number(b.order));
    return `${pick(DASHES)}${mixed.map(({ line }) => line).join("\n  ")}\n`;
  };
  const oldScout = () =>
    task([entry("name", name), `command: ${pick(["bash old.sh", "&c x", '"a\nb"', "|\n    x"])}`, "executor: shell", "interval: 1h", ...(chance(0.2) ? [pick(RARE_LINES)] : [])]);
  const inBraces = () => {
    const id = chance(0.7) ? `, ${pick(["id: ", '"id":', "? id : ", "\n    id: "])}${pick([name, "z"])}` : "";
    return `- ${pick(["", "&t ", "!!map ", "\n  "])}{ ${pick(["name: ", '"name": ', "? name : ", "'name':\n    "])}c, prompt: p${id} }\n`;
  };
  const files: string[] = [];
  for (const form of ENTRY_FORMS) {
    for (const rare of RARE_LINES) {
      for (const id of [name, "other", pick([`${name}-2`, `my ${name}`])]) {
        at += 1;
        const last = chance(0.08) ? pick(BROKEN_LINES) : pick(RARE_LINES);
        const items = [
          task([entry("name", "a"), form("id", id, at), rare, "prompt: do", "interval: 1h"]),
          chance(0.2) ? inBraces() : task([entry("name", "b"), "prompt: p", ...(chance(0.4) ? [last] : []), "interval: 2h"]),
        ];
        if (chance(0.3)) items.reverse();
        if (chance(0.4)) items.splice(pick([0, 1, 2]), 0, oldScout());
        const list = pick(GAPS) + items.map((item) => item + pick(GAPS)).join("");
        const block = `${pick(LIST_KEYS)}\n${chance(0.12) ? list.replace(/^(?=.)/gm, "  ") : list}`;
        const file = pick(FRAMES)(pick(TOPS), pick(SETTINGS), block, pick(ENDS)).replaceAll("NAME", name);
        files.push(file, file.replace(/\n/g, "\r\n"));
      }
    }
  }
  return files;
}
