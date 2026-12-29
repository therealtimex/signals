import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { spawnSync } from "../../../scripts/lib/child-with-limit.mjs";

/**
 * The Snowball Seed Scout runs on the customer's Mac through plain `python3`,
 * which there is Apple's /usr/bin/python3, Python 3.9. Every piece of Python
 * the scout runs must therefore work on 3.9. `resolve.py` once imported
 * `datetime.UTC` (3.11+), and every scout run died at start.
 *
 * Two layers, because CI's ubuntu runner has no 3.9:
 *  - always: parse each source with the 3.9 grammar, and reject what the
 *    grammar can't see: newer standard-library names (through module aliases
 *    too, so dt.UTC is datetime.UTC), and runtime unions with None or of
 *    builtin and typing types (int | str, list[int] | None). A union of the
 *    scout's own classes is left to the 3.9 run;
 *  - when a 3.9 interpreter exists (SIGNALS_MIN_PYTHON, else /usr/bin/python3
 *    if it is 3.9): run resolve.py's self-test and compile every inline
 *    snippet under it.
 */

const SCOUT_DIR = join(process.cwd(), "scripts", "snowball-seed-scout");
const MIN_PYTHON = [3, 9] as const;

type PythonSource = { name: string; source: string };

/** Every file under `dir`, except Python bytecode caches (gitignored, never deployed). */
function scoutFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "__pycache__" ? [] : scoutFiles(path);
    return [path];
  });
}

const INLINE_C = /python3 -c '([^']*)'/g;
const INLINE_HEREDOC = /python3 - <<'PY'[^\n]*\n([\s\S]*?)\nPY\n/g;
const RESOLVE_CALL = /python3 "\$\{[A-Za-z_]+\}\/(?:lib\/)?resolve\.py"/g;

/**
 * Every Python source the scout runs: each `.py` file, and each `python3 -c`
 * or `python3 - <<'PY'` snippet in its shell scripts. Any other `python3`
 * call in a shell script is reported, and so is any file that is neither
 * `.py` nor `.sh`, so neither a new call form nor a new kind of file can
 * slip past.
 */
function collectScoutPython(dir = SCOUT_DIR): { sources: PythonSource[]; unrecognised: string[] } {
  const sources: PythonSource[] = [];
  const unrecognised: string[] = [];
  for (const path of scoutFiles(dir)) {
    const name = relative(process.cwd(), path);
    const text = readFileSync(path, "utf8");
    if (path.endsWith(".py")) {
      sources.push({ name, source: text });
      continue;
    }
    if (!path.endsWith(".sh")) {
      unrecognised.push(`${name}: not a .py or .sh file; teach this guard to read it`);
      continue;
    }
    let rest = text;
    for (const pattern of [INLINE_C, INLINE_HEREDOC]) {
      for (const match of text.matchAll(pattern)) {
        const line = text.slice(0, match.index).split("\n").length;
        sources.push({ name: `${name}:${line}`, source: match[1] });
        rest = rest.replace(match[0], "");
      }
    }
    rest = rest.replace(RESOLVE_CALL, "");
    rest.split("\n").forEach((line) => {
      if (/\bpython3?\b/.test(line)) unrecognised.push(`${name}: ${line.trim()}`);
    });
  }
  return { sources, unrecognised };
}

/**
 * Reads [{name, source}] as JSON on stdin; prints [{name, problem}].
 * Runs on any Python 3.8+, since `feature_version` emulates the 3.9 grammar.
 */
const CHECKER = String.raw`
import ast, json, sys

NEWER = {
    ("datetime", "UTC"): "3.11", ("enum", "StrEnum"): "3.11",
    ("itertools", "pairwise"): "3.10", ("asyncio", "TaskGroup"): "3.11",
    ("asyncio", "timeout"): "3.11",
}
for name in ("TypeAlias", "ParamSpec", "Concatenate", "TypeGuard", "Self",
             "LiteralString", "Never", "Required", "NotRequired", "Unpack",
             "TypeVarTuple", "assert_never", "reveal_type", "dataclass_transform",
             "override"):
    NEWER[("typing", name)] = "3.10+"
NEWER_MODULES = {"tomllib": "3.11"}
NEWER_BUILTINS = {"ExceptionGroup": "3.11", "BaseExceptionGroup": "3.11",
                  "aiter": "3.10", "anext": "3.10", "EncodingWarning": "3.10"}
BUILTIN_TYPES = {"int", "str", "float", "complex", "bool", "bytes", "bytearray",
                 "memoryview", "list", "dict", "set", "frozenset", "tuple", "type",
                 "object", "range", "slice"}
TYPING_MODULES = {"typing", "typing_extensions", "collections.abc"}

def problems(name, source):
    try:
        tree = ast.parse(source, filename=name, feature_version=(3, 9))
    except SyntaxError as error:
        return ["3.9 grammar: %s (line %s)" % (error.msg, error.lineno)]
    future_annotations = any(
        isinstance(node, ast.ImportFrom) and node.module == "__future__"
        and any(alias.name == "annotations" for alias in node.names)
        for node in tree.body)
    annotation_ids = set()
    for node in ast.walk(tree):
        found = []
        if isinstance(node, (ast.arg, ast.AnnAssign)) and node.annotation is not None:
            found.append(node.annotation)
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.returns is not None:
            found.append(node.returns)
        for annotation in found:
            annotation_ids.update(id(child) for child in ast.walk(annotation))
    # Local name -> the module it stands for: import X as Y, import a.b as c, from a import b as c.
    modules = {}
    # Names bound by from typing import X (as Y).
    typing_names = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.asname:
                    modules[alias.asname] = alias.name
                else:
                    modules[alias.name.split(".")[0]] = alias.name.split(".")[0]
        elif isinstance(node, ast.ImportFrom) and node.module:
            for alias in node.names:
                modules[alias.asname or alias.name] = node.module + "." + alias.name
                if node.module in TYPING_MODULES:
                    typing_names.add(alias.asname or alias.name)
    def module_of(name):
        return modules.get(name, name)
    def is_type(node):
        """A builtin type, a typing name, None, a subscript of one, or a | of them."""
        if isinstance(node, ast.Constant):
            return node.value is None
        if isinstance(node, ast.Name):
            return node.id in BUILTIN_TYPES or node.id in typing_names
        if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name):
            return module_of(node.value.id) in TYPING_MODULES
        if isinstance(node, ast.Subscript):
            return is_type(node.value)
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.BitOr):
            return is_type(node.left) and is_type(node.right)
        return False
    out = []
    def flag(node, what, version):
        out.append("line %s: %s needs Python %s" % (getattr(node, "lineno", "?"), what, version))
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name in NEWER_MODULES:
                    flag(node, "import " + alias.name, NEWER_MODULES[alias.name])
        elif isinstance(node, ast.ImportFrom):
            if node.module in NEWER_MODULES:
                flag(node, "from " + node.module, NEWER_MODULES[node.module])
            for alias in node.names:
                version = NEWER.get((node.module, alias.name))
                if version:
                    flag(node, "%s.%s" % (node.module, alias.name), version)
        elif isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name):
            module = module_of(node.value.id)
            version = NEWER.get((module, node.attr))
            if version:
                flag(node, "%s.%s" % (module, node.attr), version)
        elif isinstance(node, ast.Name) and node.id in NEWER_BUILTINS:
            flag(node, node.id, NEWER_BUILTINS[node.id])
        elif isinstance(node, ast.Call):
            func = node.func
            if isinstance(func, ast.Name) and func.id == "zip" and any(
                    keyword.arg == "strict" for keyword in node.keywords):
                flag(node, "zip(strict=)", "3.10")
            if isinstance(func, ast.Name) and func.id in ("isinstance", "issubclass") \
                    and len(node.args) == 2 and isinstance(node.args[1], ast.BinOp) \
                    and isinstance(node.args[1].op, ast.BitOr):
                flag(node, func.id + "(x, A | B)", "3.10")
        elif isinstance(node, ast.BinOp) and isinstance(node.op, ast.BitOr):
            in_annotation = id(node) in annotation_ids
            if in_annotation and not future_annotations:
                flag(node, "an X | Y annotation without from __future__ import annotations", "3.10")
            elif not in_annotation and any(
                    isinstance(side, ast.Constant) and side.value is None
                    for side in (node.left, node.right)):
                flag(node, "a runtime X | None union", "3.10")
            elif not in_annotation and is_type(node.left) and is_type(node.right):
                flag(node, "a runtime union of types", "3.10")
    return out

result = []
for item in json.load(sys.stdin):
    for problem in problems(item["name"], item["source"]):
        result.append({"name": item["name"], "problem": problem})
print(json.dumps(result))
`;

function checkSources(sources: PythonSource[]) {
  const result = spawnSync("python3", ["-I", "-c", CHECKER], {
    input: JSON.stringify(sources),
    encoding: "utf8",
  });
  if (result.error) throw new Error(`Failed to run python3: ${result.error.message}`);
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as Array<{ name: string; problem: string }>;
}

function pythonVersion(executable: string): [number, number] | null {
  const result = spawnSync(executable, ["-c", "import sys; print(*sys.version_info[:2])"], {
    encoding: "utf8",
  });
  if (result.error || result.status !== 0) return null;
  const [major, minor] = result.stdout.trim().split(" ").map(Number);
  return [major, minor];
}

/** The 3.9 interpreter to run the scout's Python under, or why there is none. */
function findMinimumPython(): { executable: string } | { reason: string } {
  const configured = process.env.SIGNALS_MIN_PYTHON?.trim();
  if (configured) {
    const version = pythonVersion(configured);
    if (!version || version[0] !== MIN_PYTHON[0] || version[1] !== MIN_PYTHON[1]) {
      throw new Error(
        `SIGNALS_MIN_PYTHON=${configured} must be a Python ${MIN_PYTHON.join(".")} interpreter; it reports ${version ? version.join(".") : "no version"}`,
      );
    }
    return { executable: configured };
  }
  const system = "/usr/bin/python3";
  if (!existsSync(system)) {
    return { reason: `no ${system} and SIGNALS_MIN_PYTHON is not set` };
  }
  const version = pythonVersion(system);
  if (version && version[0] === MIN_PYTHON[0] && version[1] === MIN_PYTHON[1]) {
    return { executable: system };
  }
  return {
    reason: `${system} is Python ${version ? version.join(".") : "unknown"}, not ${MIN_PYTHON.join(".")}, and SIGNALS_MIN_PYTHON is not set`,
  };
}

const COLLECTED = collectScoutPython();
const MINIMUM = findMinimumPython();

function skipWithoutMinimumPython(skip: (note?: string) => void) {
  if ("executable" in MINIMUM) return MINIMUM.executable;
  const note = `Python ${MIN_PYTHON.join(".")} run skipped: ${MINIMUM.reason}`;
  if (process.env.CI === "true") console.warn(`warning: ${note}`);
  skip(note);
  return "";
}

describe("snowball seed scout Python runs on Python 3.9", () => {
  it("finds the scout's Python, and no python3 call it doesn't recognise", () => {
    expect(COLLECTED.unrecognised).toEqual([]);
    const names = COLLECTED.sources.map((source) => source.name);
    expect(names).toContain("scripts/snowball-seed-scout/lib/resolve.py");
    expect(names.filter((name) => name.includes(".sh:")).length).toBeGreaterThan(0);
  });

  it("reports a scout file that is neither .py nor .sh, and an unrecognised python3 call (the check itself)", () => {
    const dir = mkdtempSync(join(process.env.SIGNALS_DATA_DIR ?? tmpdir(), "scout-python39-"));
    try {
      mkdirSync(join(dir, "lib", "__pycache__"), { recursive: true });
      writeFileSync(join(dir, "lib", "__pycache__", "resolve.cpython-39.pyc"), "");
      writeFileSync(join(dir, "lib", "helper.bash"), "python3 -c \"import tomllib\"\n");
      writeFileSync(join(dir, "scout.sh"), "python3 -c 'import json'\npython3 -c \"import tomllib\"\n");
      const found = collectScoutPython(dir);
      // readdir order differs by filesystem, so compare sorted.
      expect(found.unrecognised.map((line) => line.replace(`${relative(process.cwd(), dir)}/`, "")).sort()).toEqual([
        "lib/helper.bash: not a .py or .sh file; teach this guard to read it",
        'scout.sh: python3 -c "import tomllib"',
      ]);
      expect(found.sources.map((source) => source.source)).toEqual(["import json"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses only Python 3.9 syntax and standard library", () => {
    expect(checkSources(COLLECTED.sources)).toEqual([]);
  });

  it("reports newer syntax and names (the check itself)", () => {
    const found = checkSources([
      { name: "utc", source: "from datetime import UTC, datetime\n" },
      { name: "utc-attr", source: "import datetime\ndatetime.UTC\n" },
      { name: "match", source: "match x:\n    case 1:\n        pass\n" },
      { name: "tomllib", source: "import tomllib\n" },
      { name: "zip", source: "zip(a, b, strict=True)\n" },
      { name: "isinstance", source: "isinstance(x, int | str)\n" },
      { name: "union", source: "T = int | None\n" },
      { name: "annotation", source: "def f(x: int | None): pass\n" },
      {
        name: "deferred",
        source: "from __future__ import annotations\ndef f(x: int | None) -> dict | None: pass\n",
      },
      // Runtime unions of types, not only with None: builtins, typing names, subscripts of them.
      { name: "union-types", source: "Alias = str | int\n" },
      { name: "union-generic", source: "Pair = list[int] | dict[str, int]\n" },
      { name: "union-typing", source: "import typing as t\nfrom typing import Any\nX = t.List[int] | Any\n" },
      { name: "union-chain", source: "Key = int | str | bytes\n" },
      // Module aliases resolve to the module: dt.UTC is datetime.UTC.
      { name: "alias-attr", source: "import datetime as dt\ndt.UTC\n" },
      { name: "alias-from", source: "from datetime import UTC as utc\n" },
      { name: "alias-typing", source: "import typing as t\nt.TypeGuard\n" },
      // Not unions of types: | on values stays allowed.
      {
        name: "bit-or",
        source: "MASK = 4\nflags = 3 | MASK\nmerged = {1} | {2}\nboth = a | b\nopts = set() | other\n",
      },
      { name: "alias-unrelated", source: "import datetime as dt\ndt.timezone.utc\n" },
    ]);
    expect([...new Set(found.map((item) => item.name))].sort()).toEqual(
      [
        "alias-attr",
        "alias-from",
        "alias-typing",
        "annotation",
        "isinstance",
        "match",
        "tomllib",
        "union",
        "union-chain",
        "union-generic",
        "union-types",
        "union-typing",
        "utc",
        "utc-attr",
        "zip",
      ],
    );
  });

  it("passes resolve.py's self-test under Python 3.9", ({ skip }) => {
    const executable = skipWithoutMinimumPython(skip);
    const result = spawnSync(
      executable,
      [join(SCOUT_DIR, "lib", "resolve.py"), "self-test"],
      { encoding: "utf8" },
    );
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    expect(result.status, output).toBe(0);
    expect(output, output).toContain("OK");
  });

  it("compiles every inline snippet under Python 3.9", ({ skip }) => {
    const executable = skipWithoutMinimumPython(skip);
    const result = spawnSync(
      executable,
      [
        "-I",
        "-c",
        "import json, sys\nfor item in json.load(sys.stdin):\n    compile(item['source'], item['name'], 'exec')\nprint('compiled')",
      ],
      { input: JSON.stringify(COLLECTED.sources), encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("compiled");
  });
});
