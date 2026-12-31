/**
 * Guard (#734): no text tells an agent or a user to run the bare `signals-pp-cli`. Signals doesn't
 * put that name on PATH, so the command fails for everybody who didn't install the CLI themselves.
 *
 * How it tells an instruction from a mention:
 * - In the app's code every string counts as an instruction: prompts, briefs, seeded templates, tool
 *   descriptions, error messages and page texts are all built from strings. Comments don't count.
 *   The one exception is the binary's file name in metadata.ts.
 * - In skills, the workspace guide, flows and the user guide, a bare name counts as an instruction
 *   unless the sentence is listed in MENTIONS. A listed text can never be a command: one where a
 *   subcommand or flag follows the name is refused.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { signalsCliCommand } from "@/lib/signals-pp-cli/command";

const ROOT = process.cwd();
const LAUNCHER_FILE = ".claude/skills/realtimex-signals/scripts/run-signals-pp-cli.sh";

/** Texts that only talk about the CLI. An unlisted bare name fails, so a new one gets classified. */
const MENTIONS: readonly { file: string; text: string }[] = [
  { file: ".claude/skills/realtimex-signals/SKILL.md", text: "it runs the `signals-pp-cli` bundled with the Signals app" },
  { file: ".claude/skills/realtimex-signals/SKILL.md", text: "do not trust a stale global `signals-pp-cli` on `PATH`" },
  { file: ".claude/skills/realtimex-signals/SKILL.md", text: "help and hints write `signals-pp-cli …`; run those through the launcher too" },
  { file: ".claude/skills/realtimex-signals/SKILL.md", text: "the binary's `--version` prints `signals-pp-cli <version>`" },
  { file: LAUNCHER_FILE, text: "# Run signals-pp-cli for the Signals app that answers /api/health" },
  { file: LAUNCHER_FILE, text: "# stale global `signals-pp-cli` on PATH." },
  { file: LAUNCHER_FILE, text: String.raw`bundled_pattern='[/\\]tools[/\\]signals-pp-cli[/\\]bin[/\\][a-z0-9]+-[a-z0-9]+[/\\]signals-pp-cli(\.exe)?$'` },
  { file: LAUNCHER_FILE, text: '== "signals-pp-cli $CLI_BINARY_VERSION"' },
  { file: "tools/signals-pp-cli/npm/README.md", text: "Do not rely on a stale global `signals-pp-cli` on `PATH`" },
];

/** The subcommands of the CLI that a text may use after the launcher. */
const SUBCOMMANDS: Record<string, readonly string[] | null> = {
  health: null,
  doctor: null,
  reconcile: null,
  "agent-tools": ["list", "invoke"],
  import: ["contacts"],
  niche: ["export"],
  targets: ["list", "show", "prepare", "release"],
  workflows: ["complete"],
};

/** The name on its own: not part of a path, a package name, a script or a file name. */
const BARE_NAME = /(?<![\w/@-])signals-pp-cli(?![\w/@-]|\.(?:exe|sh|cjs|mjs|js|json)\b)/g;
const BARE_COMMAND = new RegExp(
  String.raw`${BARE_NAME.source}[\s"'\x60]+(?:-|(?:${Object.keys(SUBCOMMANDS).join("|")})\b)`,
);

function listFiles(dir: string): string[] {
  return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const file = `${dir}/${entry.name}`;
    if (entry.name === "node_modules") return [];
    return entry.isDirectory() ? listFiles(file) : [file];
  });
}

const read = (file: string) => fs.readFileSync(path.join(ROOT, file), "utf8");

/** Every string literal, template part and JSX text of a source file. */
function stringsIn(file: string, source: string): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) || ts.isJsxText(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) {
      found.push(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS));
  return found;
}

/** The bare names in the code's strings. */
function bareNamesInCode(file: string, source: string): string[] {
  return stringsIn(file, source).filter(
    (text) =>
      [...text.matchAll(BARE_NAME)].length > 0 &&
      !(file === "src/lib/signals-pp-cli/metadata.ts" && text === "signals-pp-cli"),
  );
}

/** The bare names in a text file, without the listed mentions. */
function bareNamesInText(file: string, source: string): string[] {
  let rest = source;
  for (const mention of MENTIONS) if (mention.file === file) rest = rest.replace(mention.text, "");
  return [...rest.matchAll(BARE_NAME)].map((match) => rest.slice(match.index, match.index + 80));
}

const CODE_FILES = listFiles("src").filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file));
const TEXT_FILES = [
  ...[".claude/skills", "realtimex-plugin/templates", "flows", "guide"]
    .flatMap(listFiles)
    .filter((file) => /\.(?:md|sh|cjs|mjs|js|json|py|txt|ya?ml)$/.test(file)),
  "tools/signals-pp-cli/npm/README.md",
];

describe("the Signals CLI in instructions", () => {
  it("is never the bare name in the app's strings", () => {
    expect(CODE_FILES.length).toBeGreaterThan(300);
    const found = CODE_FILES.flatMap((file) => {
      const source = read(file);
      return source.includes("signals-pp-cli")
        ? bareNamesInCode(file, source).map((text) => `${file}: ${text.slice(0, 200)}`)
        : [];
    });
    expect(found, "Build the command with signalsCliCommand()").toEqual([]);
  });

  it("is never the bare name in skills, the workspace guide, flows and the user guide", () => {
    expect(TEXT_FILES).toContain(".claude/skills/signals-publish/SKILL.md");
    expect(TEXT_FILES).toContain("realtimex-plugin/templates/signals/AGENTS.md");
    const found = TEXT_FILES.flatMap((file) => bareNamesInText(file, read(file)).map((text) => `${file}: ${text}`));
    expect(found, "Name the launcher, run-signals-pp-cli.sh, or list a mere mention in MENTIONS").toEqual([]);
  });

  it("lists only mentions that exist and give no command", () => {
    for (const { file, text } of MENTIONS) {
      expect(read(file), file).toContain(text);
      expect(text).not.toMatch(BARE_COMMAND);
    }
  });

  it("recognizes the instructions it was written for, and lets the rest pass", () => {
    for (const text of [
      "Run `signals-pp-cli targets prepare <targetId>`",
      "commit with signals-pp-cli import contacts --file contacts.csv",
      "Submit it with signals-pp-cli.",
      "`signals-pp-cli` --version",
      "signals-pp-cli\n  import contacts",
    ]) {
      expect(bareNamesInText("guide/new.md", text), text).toHaveLength(1);
      expect(bareNamesInCode("src/new.ts", `const brief = ${JSON.stringify(text)};`), text).toHaveLength(1);
    }
    expect(bareNamesInCode("src/new.ts", "const a = `Run signals-pp-cli targets get ${id}`;")).toHaveLength(1);
    expect(bareNamesInCode("src/new.ts", "const a = `${id}: signals-pp-cli health`;")).toHaveLength(1);
    expect(bareNamesInCode("src/new.tsx", "const a = <p>Import with signals-pp-cli import {id}.</p>;")).toHaveLength(1);
    expect(bareNamesInCode("src/new.ts", "// signals-pp-cli mirrors this\nconst a = 1;")).toEqual([]);
    for (const text of [
      signalsCliCommand("health"),
      "npx @realtimex/signals-pp-cli@0.2.38 health",
      "tools/signals-pp-cli/bin/win32-x64/signals-pp-cli.exe",
    ]) {
      expect(bareNamesInText("guide/new.md", text), text).toEqual([]);
    }
  });

  it("runs the launcher with bash, from a path that exists, with a subcommand the CLI has", () => {
    expect(fs.existsSync(path.join(ROOT, LAUNCHER_FILE))).toBe(true);
    const calls: { where: string; before: string; words: string[] }[] = [];
    const collect = (where: string, text: string) => {
      for (const match of text.matchAll(/([^\n]*?)run-signals-pp-cli\.sh((?:[ \t]+[a-z][a-z-]*){1,2})/g)) {
        calls.push({ where, before: match[1]!, words: match[2]!.trim().split(/\s+/) });
      }
    };
    for (const file of TEXT_FILES) if (file !== LAUNCHER_FILE) collect(file, read(file));
    // In code, the arguments of signalsCliCommand() are the calls.
    for (const file of CODE_FILES) {
      for (const match of read(file).matchAll(/signalsCliCommand\(\s*["'`]((?:[a-z][a-z-]*\s*){1,2})/g)) {
        calls.push({ where: file, before: signalsCliCommand("").split("run-signals")[0]!, words: match[1]!.trim().split(/\s+/) });
      }
      expect(stringsIn(file, read(file)).filter((text) => /run-signals-pp-cli\.sh\s+[a-z]/.test(text)), file).toEqual([]);
    }
    expect(calls.length).toBeGreaterThan(30);
    for (const { where, before, words } of calls) {
      expect(before, where).toMatch(
        /bash (?:\.claude\/skills\/realtimex-signals|<skill>|<signals-skill>)\/scripts\/$/,
      );
      const [command, subcommand] = words as [string, string?];
      expect(Object.keys(SUBCOMMANDS), `${where}: ${words.join(" ")}`).toContain(command);
      const allowed = SUBCOMMANDS[command];
      if (allowed) expect(allowed, `${where}: ${words.join(" ")}`).toContain(subcommand);
    }
  });

  it("pins a call to one Signals when it is given a URL", () => {
    expect(signalsCliCommand("health")).toBe(`bash ${LAUNCHER_FILE} health`);
    expect(signalsCliCommand("health", { baseUrl: "http://localhost:3010" })).toBe(
      `SIGNALS_BASE_URL="http://localhost:3010" bash ${LAUNCHER_FILE} health`,
    );
  });
});
