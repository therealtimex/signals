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

check("declared tests follow go test's own rule: Unicode names, multi-line signatures, no Testfoo", () => {
  // The names `go test -list` printed for these files together (Go 1.26), Benchmark aside: Testfoo
  // and Testébc are not tests (vet rejects them as malformed), nor is TestMain(m *testing.M).
  const source = [
    "package cli",
    "",
    "import (",
    '\t"testing"',
    '\ttt "testing"',
    ")",
    "",
    "func TestPlain(t *testing.T) {}",
    "func TestÜnicode(t *testing.T) {}",
    "func Test日本(t *testing.T) {}",
    "func TestMultiLine(",
    "\tt *testing.T,",
    ") {",
    "}",
    "func TestMulti2(t *testing.",
    "\tT) {",
    "}",
    "func Testfoo(t *testing.T) {}",
    "func Testébc(t *testing.T) {}",
    "func Test(t *testing.T) {}",
    "func Test_under(t *testing.T) {}",
    "func Test1digit(t *testing.T) {}",
    "func TestUnnamed(*testing.T) {}",
    "func TestBlank(_ *testing.T) {}",
    "func TestAlias(t *tt.T) {}",
    "func TestSpaces( t  *testing.T ) {}",
    "func TestMain(m *testing.M) { m.Run() }",
    "func TestTwoParams(t *testing.T, n int) {}",
    "func (s suite) TestMethod(t *testing.T) {}",
    "func BenchmarkX(b *testing.B) {}",
  ].join("\n");
  // gofmt keeps a comment after an aliased import, alone or in a block; go test does not care
  // what the import is called, so neither may the runner.
  const aliasCommented = ["package cli", "", 'import tt "testing" // the testing package', "", "func TestAliasCommented(t *tt.T) {}"].join("\n");
  const aliasBlockComment = [
    "package cli",
    "",
    "import (",
    '\ttt "testing" // the testing package',
    ")",
    "",
    "func TestAliasBlockComment(t *tt.T) {}",
  ].join("\n");
  // Not gofmt's layout, but go test runs them, and CI does not run gofmt.
  const unformatted = [
    "package cli",
    "",
    'import (tt "testing"; "fmt")',
    "",
    "var _ = fmt.Sprint",
    "",
    "func TestAliasOneLineBlock(t *tt.T) {}",
    "func TestNoSpace(t*tt.T) {}",
    "  func TestIndented(t *tt.T) {}",
    "func",
    "TestNewlineAfterFunc(t *tt.T) {}",
    "var _ = 1; func TestAfterSemicolon(t *tt.T) {}",
  ].join("\n");
  assert.deepEqual([...runner.declaredTests([source, aliasCommented, aliasBlockComment, unformatted])].sort(), [
    "Test",
    "Test1digit",
    "TestAfterSemicolon",
    "TestAlias",
    "TestAliasBlockComment",
    "TestAliasCommented",
    "TestAliasOneLineBlock",
    "TestBlank",
    "TestIndented",
    "TestMulti2",
    "TestMultiLine",
    "TestNewlineAfterFunc",
    "TestNoSpace",
    "TestPlain",
    "TestSpaces",
    "TestUnnamed",
    "Test_under",
    "TestÜnicode",
    "Test日本",
  ]);
  const dotImport = ["package cli", 'import . "testing"', "func TestDot(t *T) {}"].join("\n");
  assert.deepEqual([...runner.declaredTests([dotImport])], ["TestDot"]);
});

check("a declared test that skips fails as skipped, not as never ran; a skip elsewhere is only counted", () => {
  assert.equal(typeof runner.declaredTestProblems, "function", "the runner does not tell a skip from a test that never ran");
  const summary = runner.summarize(
    events(
      { Action: "pass", Package: PKG, Test: "TestRan" },
      { Action: "skip", Package: PKG, Test: "TestSkipped" },
      { Action: "skip", Package: "signals-pp-cli/internal/client", Test: "TestOtherPackageSkip" },
    ),
  );
  assert.deepEqual(runner.declaredTestProblems(new Set(["TestRan", "TestSkipped", "TestGone"]), summary, PKG), {
    skipped: ["TestSkipped"],
    neverRan: ["TestGone"],
  });
  assert.deepEqual(runner.declaredTestProblems(new Set(["TestRan"]), summary, PKG), { skipped: [], neverRan: [] });
  assert.equal(summary.skipped.size, 2);
  assert.equal(runner.emptyRunProblem(summary), null);
});

check("the empty-run check counts every outcome, so an all-skipped run says it skipped", () => {
  assert.equal(typeof runner.emptyRunProblem, "function", "the runner checks only for passed tests");
  const allSkipped = runner.summarize(
    events(
      { Action: "skip", Package: PKG, Test: "TestA" },
      { Action: "skip", Package: "signals-pp-cli/internal/client", Test: "TestB" },
    ),
  );
  assert.equal(runner.emptyRunProblem(allSkipped), "all 2 tests skipped, so nothing was tested");
  assert.equal(runner.emptyRunProblem(runner.summarize("")), "no test ran, so nothing was tested");
  const onlyFailed = runner.summarize(events({ Action: "fail", Package: PKG, Test: "TestA" }));
  assert.equal(runner.emptyRunProblem(onlyFailed), null);
});

if (failures) {
  console.error(`signals-pp-cli Go test runner self-checks: ${failures} failed`);
  process.exit(1);
}
console.log("signals-pp-cli Go test runner self-checks: all passed");
