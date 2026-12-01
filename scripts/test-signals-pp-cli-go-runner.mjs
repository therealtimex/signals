#!/usr/bin/env node
// Self-checks for scripts/test-signals-pp-cli-go.mjs that need no Go: which declared tests it
// requires, and what counts as having run them.
//
//   node scripts/test-signals-pp-cli-go-runner.mjs   (first step of npm run test:signals-pp-cli-go)
import assert from "node:assert/strict";
import * as runner from "./test-signals-pp-cli-go.mjs";

const PKG = "signals-pp-cli/internal/cli";
const events = (...list) => list.map((event) => JSON.stringify(event)).join("\n");
let failures = 0;

function check(name, fn) {
  try {
    fn();
    console.log(`ok: ${name}`);
  } catch (error) {
    failures++;
    console.error(`FAIL: ${name}\n${error?.stack ?? error}`);
  }
}

check("a test declared only inside a comment or a string literal is not required", () => {
  const source = [
    "package cli",
    'import "testing"',
    "",
    "func TestReal(t *testing.T) {}",
    "",
    "// func TestLineComment(t *testing.T) {}",
    "/*",
    "func TestBlockComment(t *testing.T) {}",
    "*/",
    "const fixture = `",
    "func TestRawString(t *testing.T) {}",
    "`",
    'const quoted = "\\nfunc TestQuoted(t *testing.T) {}"',
    "var r = '`'",
    "",
    "func TestAfterLiterals(tt *testing.T) {}",
    "func helper(t *testing.T) {}",
    "func BenchmarkX(b *testing.B) {}",
  ].join("\n");
  assert.deepEqual([...runner.declaredTests([source])].sort(), ["TestAfterLiterals", "TestReal"]);
});

check("a same-named test in another package does not stand in for an internal/cli one", () => {
  const { ran } = runner.summarize(
    events(
      { Action: "pass", Package: "signals-pp-cli/internal/client", Test: "TestShared" },
      { Action: "pass", Package: PKG, Test: "TestOwn" },
      { Action: "pass", Package: PKG, Test: "TestOwn/subtest" },
      { Action: "fail", Package: PKG, Test: "TestFailed" },
    ),
  );
  assert.equal(typeof runner.missingDeclaredTests, "function", "the runner has no package-aware check");
  assert.deepEqual(runner.missingDeclaredTests(new Set(["TestShared", "TestOwn", "TestFailed"]), ran, PKG), [
    "TestShared",
  ]);
});

check("the overlay package comes from the generated module's path", () => {
  assert.equal(typeof runner.goModulePath, "function", "the runner does not read the module path");
  assert.equal(runner.goModulePath("module signals-pp-cli\n\ngo 1.26.3\n"), "signals-pp-cli");
  assert.throws(() => runner.goModulePath("go 1.26.3\n"), /no module line/);
});

if (failures) {
  console.error(`signals-pp-cli Go test runner self-checks: ${failures} failed`);
  process.exit(1);
}
console.log("signals-pp-cli Go test runner self-checks: all passed");
