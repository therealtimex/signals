// Resolve the static dependency closure once in the coordinator, outside the workers.
// Dynamic loading, subprocesses, unknown packages, and cycles retain full DB setup.
import { existsSync, globSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import ts from "typescript";

const safeImports = new Set([
  "vitest", "zod", "node:assert", "node:assert/strict", "node:buffer",
  "node:crypto", "node:events", "node:fs", "node:fs/promises", "node:os",
  "node:path", "node:url", "node:util",
]);

// Inspect call expressions so comments and newlines between the loader and "(" are trivia.
function hasRuntimeLoader(node: ts.Node): boolean {
  if (ts.isCallExpression(node)) {
    const callee = node.expression;
    if (callee.kind === ts.SyntaxKind.ImportKeyword
      || (ts.isIdentifier(callee) && callee.text === "require")
      || (ts.isPropertyAccessExpression(callee) && callee.name.text === "require")) return true;
  }
  return ts.forEachChild(node, child => hasRuntimeLoader(child) || undefined) === true;
}

export function dbFreeUnitFiles(root: string): string[] {
  const cache = new Map<string, boolean>();

  function isDbFree(file: string): boolean {
    const known = cache.get(file);
    if (known !== undefined) return known;
    cache.set(file, false);
    const source = readFileSync(file, "utf8");
    // Keep the existing conservative fast path before parsing the dependency graph.
    if (/\b(?:require|import)\s*\(|import\.meta\.glob|\b(?:eval|createRequire|importActual|importMock)\b/.test(source)) return false;

    // Match source positions, since the same module can have type and value imports.
    const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
    if (hasRuntimeLoader(ast)) return false;
    const erased = new Set<number>();
    for (const node of ast.statements) {
      if ((ts.isImportDeclaration(node) && node.importClause?.isTypeOnly)
        || (ts.isExportDeclaration(node) && node.isTypeOnly && node.moduleSpecifier)) {
        erased.add(node.moduleSpecifier!.getStart(ast));
      }
    }
    const imports = ts.preProcessFile(source, true, true).importedFiles;
    const safe = imports.every(({ fileName, pos }) => {
      if (erased.has(pos)) return true;
      if (safeImports.has(fileName)) return true;
      if (!fileName.startsWith("@/") && !fileName.startsWith(".")) return false;
      const base = fileName.startsWith("@/")
        ? resolve(root, "src", fileName.slice(2))
        : resolve(dirname(file), fileName);
      const path = [base + ".ts", base + ".tsx", join(base, "index.ts"), join(base, "index.tsx")]
        .find(existsSync);
      return path !== undefined && isDbFree(path);
    });
    cache.set(file, safe);
    return safe;
  }

  return globSync("src/**/*.test.ts", { cwd: root })
    .map((file) => resolve(root, file))
    .filter(isDbFree);
}
