import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const sources = readdirSync("src", { recursive: true, encoding: "utf8" })
  .filter((name) => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name))
  .map((name) => path.join("src", name));
/** The name says how to read it: `<A>` is a type in .ts and a tag in .tsx. */
const parse = (text: string, name = "file.tsx") => ts.createSourceFile(name, text, ts.ScriptTarget.Latest);

function isForBrowser(text: string): boolean {
  const [first] = parse(text).statements;
  return Boolean(first && ts.isExpressionStatement(first) && ts.isStringLiteral(first.expression) && first.expression.text === "use client");
}

/** What the file loads, also later with `import()`. Without `import type` and braces with only types: the build leaves these out. */
function importsOf(text: string, file?: string): string[] {
  const names: string[] = [];
  const add = (from?: ts.Node) => { if (from && ts.isStringLiteralLike(from)) names.push(from.text); };
  const onlyTypes = (list: readonly { isTypeOnly: boolean }[]) => list.length > 0 && list.every((one) => one.isTypeOnly);
  (function look(node: ts.Node) {
    if (ts.isImportDeclaration(node)) {
      const what = node.importClause;
      const named = what?.namedBindings;
      if (!what?.isTypeOnly && !(what && !what.name && named && ts.isNamedImports(named) && onlyTypes(named.elements))) add(node.moduleSpecifier);
    } else if (ts.isExportDeclaration(node)) {
      if (!node.isTypeOnly && !(node.exportClause && ts.isNamedExports(node.exportClause) && onlyTypes(node.exportClause.elements))) add(node.moduleSpecifier);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) add(node.arguments[0]);
    ts.forEachChild(node, look);
  })(parse(text, file));
  return names;
}

function fileOf(name: string, from: string): string | undefined {
  if (!/^(@\/|\.)/.test(name)) return undefined;
  const base = name.startsWith("@/") ? path.join("src", name.slice(2)) : path.join(path.dirname(from), name);
  return [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts"), path.join(base, "index.tsx")].find((one) => /\.tsx?$/.test(one) && existsSync(one));
}

/** The files on the way from one of these to a database package. */
function waysToDatabase(entries: string[]): string[] {
  const seen = new Set<string>();
  const found: string[] = [];
  function follow(file: string, way: string[]) {
    if (seen.has(file)) return;
    seen.add(file);
    for (const name of importsOf(readFileSync(file, "utf8"), file)) {
      const next = fileOf(name, file);
      if (next) follow(next, [...way, file]);
      else if (/^(drizzle-orm|better-sqlite3)(\/|$)/.test(name)) found.push([...way, file, name].join(" > "));
    }
  }
  for (const entry of entries) follow(entry, []);
  return found;
}

describe("database code (#935)", () => {
  it("stays out of the files that run in the browser", () => {
    const browser = sources.filter((file) => isForBrowser(readFileSync(file, "utf8")));
    expect(browser).toContain(path.join("src", "components", "tag-filter-menu.tsx"));
    expect(waysToDatabase([...browser, path.join("src", "lib", "search-text.ts")])).toEqual([]);
  });

  it("is found where there is some", () => {
    expect(waysToDatabase([path.join("src", "lib", "db", "search-fold.ts")]).join()).toContain("drizzle-orm");
  });

  it.each([
    `import { a } from "x";`, `import { a } from 'x';`, `import "x";`, `import a from "x";`, `import * as a from "x";`, `import a, { type B } from "x";`,
    `import { type A, b } from "x";`, `import {\n  a, // it's "a"; not b\n  b,\n} from "x";`, `/* first */ import { a } from "x";`, `export * from "x";`, `export { a } from "x";`,
    `const a = () => import("x");`,
  ])("finds the import in %s", (text) => expect(importsOf(text)).toEqual(["x"]));

  it("reads a file by its name", () => expect(importsOf(`const a = <A>(b: A) => b;\nconst c = () => import("x");`, "file.ts")).toEqual(["x"]));

  it.each([`import type { A } from "x";`, `import type A from "x";`, `import { type A, type B } from "x";`, `export type { A } from "x";`, `type A = import("x").A;`, `// import { a } from "x";`, `const a = 'import { a } from "x"';`])(
    "leaves out %s", (text) => expect(importsOf(text)).toEqual([]));

  it.each([[`"use client";`, true], [`'use client'`, true], [`// It's for the list.\n/* and more */\n"use client";\nimport "x";`, true], [`import "x";`, false], [`const a = "use client";`, false]])(
    "sees whether a file is for the browser: %s", (text, isIt) => expect(isForBrowser(text)).toBe(isIt));
});
