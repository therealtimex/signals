#!/usr/bin/env node
/** GOPROXY composition for the vanished github.com/enetx/http3 and enetx/http fallback (build-signals-pp-cli.mjs). */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_GOPROXY,
  GOPROXY_FALLBACK_DIR,
  composeGoProxy,
  GoProxyReadError,
  readConfiguredGoProxy,
} from "./lib/goproxy-fallback.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const posixDir = "/work/signals/tools/signals-pp-cli/goproxy-fallback";
const posixUrl = "file:///work/signals/tools/signals-pp-cli/goproxy-fallback";

const cases = [
  ["unset", { existing: undefined }, `${DEFAULT_GOPROXY},${posixUrl}`],
  ["empty", { existing: "  " }, `${DEFAULT_GOPROXY},${posixUrl}`],
  ["set", { existing: "https://goproxy.example" }, `https://goproxy.example,${posixUrl}`],
  [
    "set, two proxies with |",
    { existing: "https://a.example|https://b.example" },
    `https://a.example|https://b.example,${posixUrl}`,
  ],
  // Go stops reading the list at `direct`, so the fallback must precede it.
  ["Go default", { existing: "https://proxy.golang.org,direct" }, `https://proxy.golang.org,${posixUrl},direct`],
  ["| before direct", { existing: "https://a.example|direct" }, `https://a.example|${posixUrl},direct`],
  ["direct only", { existing: "direct" }, `${posixUrl},direct`],
  ["off", { existing: "off" }, "off"],
  ["contains off", { existing: "https://proxy.golang.org,off" }, "https://proxy.golang.org,off"],
  // `off` is a list entry, not a substring.
  [
    "host containing off",
    { existing: "https://goproxy.office.example" },
    `https://goproxy.office.example,${posixUrl}`,
  ],
  [
    "already present",
    { existing: `${DEFAULT_GOPROXY},${posixUrl}` },
    `${DEFAULT_GOPROXY},${posixUrl}`,
  ],
];

for (const [name, input, expected] of cases) {
  const actual = composeGoProxy({ ...input, fallbackDir: posixDir, windows: false });
  assert.equal(actual, expected, name);
}

// Windows: Go reads file:///C:/… as a drive path (cmd/go/internal/web/url_windows.go).
assert.equal(
  composeGoProxy({
    existing: undefined,
    fallbackDir: "C:\\a\\signals\\tools\\signals-pp-cli\\goproxy-fallback",
    windows: true,
  }),
  `${DEFAULT_GOPROXY},file:///C:/a/signals/tools/signals-pp-cli/goproxy-fallback`,
  "windows path"
);

// Which GOPROXY is the base: the env var, else a `go env -w` setting, else none.
const goEnvReturning = (stdout) => {
  const calls = [];
  const read = (env) => {
    calls.push(env);
    return stdout;
  };
  return { calls, read };
};
{
  const seam = goEnvReturning('{"GOPROXY": "https://mirror.example,direct"}');
  assert.equal(
    readConfiguredGoProxy({ env: { GOPROXY: "https://a.example" }, readGoEnvChanged: seam.read }),
    "https://a.example",
    "env var wins over go env -w"
  );
  assert.equal(seam.calls.length, 0, "go env is not consulted when the env var is set");
}
assert.equal(
  readConfiguredGoProxy({
    env: { GOPROXY: "https://proxy.golang.org,direct" },
    readGoEnvChanged: goEnvReturning("{}").read,
  }),
  "https://proxy.golang.org,direct",
  "an explicit env var keeps its direct, even when it equals Go's default"
);
assert.equal(
  readConfiguredGoProxy({
    env: { GOPROXY: "  " },
    readGoEnvChanged: goEnvReturning('{"GOPROXY": "https://mirror.example,direct"}').read,
  }),
  "https://mirror.example,direct",
  "go env -w applies when the env var is blank"
);
assert.equal(
  readConfiguredGoProxy({ env: {}, readGoEnvChanged: goEnvReturning('{"GOPROXY": "off"}').read }),
  "off",
  "go env -w off"
);
// A successful read that finds nothing changed means "not configured".
for (const [name, stdout] of [
  ["go default (-changed reports nothing)", "{}"],
  ["blank value", '{"GOPROXY": ""}'],
]) {
  assert.equal(readConfiguredGoProxy({ env: {}, readGoEnvChanged: goEnvReturning(stdout).read }), undefined, name);
}
// A read that fails, or can't be parsed, must fail closed: guessing would turn a
// `go env -w GOPROXY=off` into proxy.golang.org.
const goEnvThrowing = () => {
  throw new GoProxyReadError("simulated go env failure");
};
assert.throws(
  () => readConfiguredGoProxy({ env: {}, readGoEnvChanged: goEnvThrowing }),
  GoProxyReadError,
  "a failed go env read propagates"
);
for (const [name, stdout] of [
  ["empty output", ""],
  ["unparseable output", "GOPROXY='x'"],
  ["null", "null"],
  ["array", "[]"],
]) {
  assert.throws(
    () => readConfiguredGoProxy({ env: {}, readGoEnvChanged: goEnvReturning(stdout).read }),
    GoProxyReadError,
    `${name} must fail, not count as unconfigured`
  );
}
assert.equal(
  readConfiguredGoProxy({ env: { GOPROXY: "https://a.example" }, readGoEnvChanged: goEnvThrowing }),
  "https://a.example",
  "an explicit env var needs no go env read, so a failing go doesn't matter"
);
assert.equal(
  composeGoProxy({
    existing: readConfiguredGoProxy({
      env: {},
      readGoEnvChanged: goEnvReturning('{"GOPROXY": "https://mirror.example,direct"}').read,
    }),
    fallbackDir: posixDir,
    windows: false,
  }),
  `https://mirror.example,${posixUrl},direct`,
  "go env -w mirror keeps the mirror, fallback before direct"
);
assert.equal(
  composeGoProxy({
    existing: readConfiguredGoProxy({ env: {}, readGoEnvChanged: goEnvReturning('{"GOPROXY": "off"}').read }),
    fallbackDir: posixDir,
    windows: false,
  }),
  "off",
  "go env -w off stays off"
);

// Through the real build script, with a fake `go` first on PATH. The fake answers
// `go version` so the build would carry on, and answers anything that isn't `go env` or
// `go version` with a marker and a failure, so no real install or download can happen.
// POSIX only (the fake is a sh script); Windows has no CI job for this test.
let buildScriptChecked = false;
if (process.platform !== "win32") {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "signals-goproxy-build-"));
  try {
    const fakeGo = (dir, envAnswer) => {
      fs.mkdirSync(dir, { recursive: true });
      const goPath = path.join(dir, "go");
      fs.writeFileSync(
        goPath,
        `#!/bin/sh\ncase "$1" in\n  env) ${envAnswer} ;;\n  version) echo "go version go1.26.11 fake"; exit 0 ;;\n  *) echo "FAKE GO REACHED $*" >&2; exit 3 ;;\nesac\n`
      );
      fs.chmodSync(goPath, 0o755);
      return dir;
    };
    const runBuild = (pathDir) => {
      const env = { ...process.env, PATH: pathDir, GOENV: "off" };
      delete env.GOPROXY;
      delete env.GOTOOLCHAIN;
      const result = spawnSync(process.execPath, [path.join(root, "scripts", "build-signals-pp-cli.mjs")], {
        cwd: root,
        encoding: "utf8",
        env,
        timeout: 60_000,
      });
      return { status: result.status, out: `${result.stdout}\n${result.stderr}` };
    };

    // go env fails: the build stops before composing GOPROXY or running any other go command.
    const failing = runBuild(fakeGo(path.join(tmp, "failing"), 'echo "go: simulated go env failure" >&2; exit 2'));
    assert.equal(failing.status, 1, `failed go env read must stop the build:\n${failing.out}`);
    assert.match(failing.out, /could not read the go env GOPROXY setting .*simulated go env failure/);
    assert.doesNotMatch(failing.out, /GOPROXY=/, "no GOPROXY may be composed after a failed read");
    assert.doesNotMatch(failing.out, /FAKE GO REACHED/, "no go command may run after a failed read");

    // go not on PATH: the same early stop, with a plain message.
    const missing = runBuild(path.join(tmp, "empty-path"));
    assert.equal(missing.status, 1, `missing go must stop the build:\n${missing.out}`);
    assert.match(missing.out, /`go` was not found on PATH/);
    assert.doesNotMatch(missing.out, /GOPROXY=/);

    // Controls: when the read succeeds the build composes GOPROXY and carries on (to the
    // fake's install, which fails on purpose).
    const unconfigured = runBuild(fakeGo(path.join(tmp, "unconfigured"), "echo '{}'; exit 0"));
    assert.match(unconfigured.out, /\[signals-pp-cli\] GOPROXY=https:\/\/proxy\.golang\.org,file:\/\//);
    assert.match(unconfigured.out, /FAKE GO REACHED install/);
    const off = runBuild(fakeGo(path.join(tmp, "off"), `echo '{"GOPROXY": "off"}'; exit 0`));
    assert.match(off.out, /\[signals-pp-cli\] GOPROXY=off\n/);
    buildScriptChecked = true;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
} else {
  console.log("skip: build-script GOPROXY read check (POSIX fake go)");
}

// The same against a real go, with a throwaway GOENV file so no user setting is read or
// written. GOTOOLCHAIN=local keeps it offline; skipped without a go that has -changed.
const goEnvProbe = spawnSync("go", ["env", "-changed", "-json", "GOPROXY"], {
  encoding: "utf8",
  env: { ...process.env, GOENV: "off", GOTOOLCHAIN: "local" },
});
let realGoChecked = false;
if (goEnvProbe.error || goEnvProbe.status !== 0) {
  console.log("skip: real go env -changed check (go missing or older than 1.23)");
} else {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "signals-goproxy-test-"));
  try {
    const goEnvFile = path.join(tmp, "env");
    const baseEnv = { ...process.env, GOENV: goEnvFile, GOTOOLCHAIN: "local" };
    delete baseEnv.GOPROXY;
    assert.equal(readConfiguredGoProxy({ env: baseEnv }), undefined, "real go: default is not configured");
    const write = spawnSync("go", ["env", "-w", "GOPROXY=https://mirror.example,direct"], {
      encoding: "utf8",
      env: baseEnv,
    });
    assert.equal(write.status, 0, `go env -w failed: ${write.stderr}`);
    assert.equal(
      readConfiguredGoProxy({ env: baseEnv }),
      "https://mirror.example,direct",
      "real go: go env -w is read"
    );
    assert.equal(
      readConfiguredGoProxy({ env: { ...baseEnv, GOPROXY: "https://a.example" } }),
      "https://a.example",
      "real go: env var beats go env -w"
    );
    // The build sets GOTOOLCHAIN=<min>+auto before this read. An uncached toolchain must not
    // be fetched to answer it: through `off` or an unreachable mirror that fetch fails, and
    // the caller's setting would be lost. go1.999.0 is never cached, the module cache is
    // empty, and both proxies below fail locally, so this stays offline.
    const switchEnv = {
      ...baseEnv,
      GOTOOLCHAIN: "go1.999.0",
      GOMODCACHE: path.join(tmp, "modcache"),
      GOPATH: path.join(tmp, "gopath"),
    };
    for (const configured of ["off", `file://${path.join(tmp, "no-such-mirror").split(path.sep).join("/")}`]) {
      fs.writeFileSync(goEnvFile, `GOPROXY=${configured}\n`);
      assert.equal(
        readConfiguredGoProxy({ env: switchEnv }),
        configured,
        `real go: go env -w ${configured} survives an uncached GOTOOLCHAIN`
      );
    }
    assert.equal(
      composeGoProxy({ existing: readConfiguredGoProxy({ env: switchEnv }), fallbackDir: posixDir, windows: false }),
      `file://${path.join(tmp, "no-such-mirror").split(path.sep).join("/")},${posixUrl}`,
      "real go: the mirror is extended, not replaced"
    );
    fs.writeFileSync(goEnvFile, "GOPROXY=off\n");
    assert.equal(
      composeGoProxy({ existing: readConfiguredGoProxy({ env: switchEnv }), fallbackDir: posixDir, windows: false }),
      "off",
      "real go: go env -w off stays off under an uncached GOTOOLCHAIN"
    );
    realGoChecked = true;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// The default fallback directory is the committed one, and its bytes are the ones whose
// zip hash matches sum.golang.org (see its README).
assert.equal(GOPROXY_FALLBACK_DIR, path.join(root, "tools", "signals-pp-cli", "goproxy-fallback"));
// One entry per module the fallback serves: each file's sha256, and the go.mod h1 that
// sum.golang.org records (lookup/<module>@<version>).
const fallbackModules = [
  {
    module: "github.com/enetx/http3",
    version: "v1.0.7",
    sha256: {
      list: "cc5e332c7c29133db3c97f81740a55b6ec7e9826d1b856b13a21b71ff37c09fa",
      "v1.0.7.info": "474b6bf6c01e41a9c44382804e879a8506945f16fe3d8b6c896773e7fba855e8",
      "v1.0.7.mod": "372356d40464660badc2cbbc1814e86be88aaaa7ff575f9113c9ad4196cab086",
      "v1.0.7.zip": "5d171af8604f2948d00fd6a497641b22dd31f0fe31bd3f3be6cae8f00db82cc1",
    },
    modH1: "h1:sqpVGZ9F1/wCiW6sjBUS2errKAh3SUYn6VlWE7LL6KM=",
  },
  {
    module: "github.com/enetx/http",
    version: "v1.0.28",
    sha256: {
      list: "2bf0c52f1ad2adfc03a153d7b92c841aa044ab225ca9ca60957a9782ad451e01",
      "v1.0.28.info": "afc6356f3269a12d8aac0aa806fd7e85c7356d284a72efd50964bf8f6672e0d5",
      "v1.0.28.mod": "b725a871f1324b493d10796c72819c2a77c6c404af499b80736841b31a25365f",
      "v1.0.28.zip": "59333c182043a446680c7bf4bc1028a02d5223bce485dcf86b429500437120df",
    },
    modH1: "h1:1f4mytfF/SfjATEJnynpwGS6aa1ALjb8DtmYgFVblY0=",
  },
];
const enetxDir = path.join(GOPROXY_FALLBACK_DIR, "github.com", "enetx");
assert.deepEqual(
  fs.readdirSync(enetxDir).sort(),
  fallbackModules.map(({ module }) => module.split("/").pop()).sort(),
  "the fallback must hold exactly the listed modules"
);
const moduleDirOf = (module) => path.join(GOPROXY_FALLBACK_DIR, ...module.split("/"), "@v");
const textFilesOf = (version) => ["list", `${version}.info`, `${version}.mod`];
for (const { module, version, sha256: expectedSha256, modH1: expectedModH1 } of fallbackModules) {
  const moduleDir = moduleDirOf(module);
  assert.deepEqual(fs.readdirSync(moduleDir).sort(), Object.keys(expectedSha256).sort(), module);
  for (const [file, sha256] of Object.entries(expectedSha256)) {
    const actual = crypto.createHash("sha256").update(fs.readFileSync(path.join(moduleDir, file))).digest("hex");
    assert.equal(actual, sha256, `${module} ${file}`);
  }

  // Line endings. sum.golang.org hashes the .mod byte for byte, so a checkout that turns LF
  // into CRLF (core.autocrlf=true, the Windows default) fails the release with
  // "verifying go.mod: checksum mismatch". .gitattributes must mark the folder -text.
  for (const file of textFilesOf(version)) {
    assert.ok(!fs.readFileSync(path.join(moduleDir, file)).includes(0x0d), `${module} ${file} must have no CR in the checkout`);
  }
  // Go's go.mod hash (dirhash Hash1 over the single file "go.mod"), as sum.golang.org records it.
  const modSha256 = crypto.createHash("sha256").update(fs.readFileSync(path.join(moduleDir, `${version}.mod`))).digest("hex");
  const modH1 = `h1:${crypto.createHash("sha256").update(`${modSha256}  go.mod\n`).digest("base64")}`;
  assert.equal(modH1, expectedModH1, `${module} go.mod h1 must match sum.golang.org`);
}

/**
 * Reads `git rev-parse --is-inside-work-tree` (run with LC_ALL=C). Returns "inside" for a
 * work tree and "not-a-repo" only for git's own "not a git repository (or any of the
 * parent directories)" answer, which is the one case the git checks may skip: a source
 * tarball. Anything else (git missing, a broken GIT_DIR, dubious ownership, running from
 * inside .git) throws, so the attribute and index checks can't be skipped by accident.
 */
function classifyGitCheckout(result) {
  if (result.error) throw new Error(`git rev-parse could not run: ${result.error.message}`);
  const stderr = String(result.stderr ?? "");
  if (result.status === 0) {
    const answer = String(result.stdout ?? "").trim();
    if (answer === "true") return "inside";
    throw new Error(`git rev-parse --is-inside-work-tree answered ${JSON.stringify(answer)}, expected "true"`);
  }
  if (result.status === 128 && /^fatal: not a git repository \(or any of the parent directories\)/m.test(stderr)) {
    return "not-a-repo";
  }
  throw new Error(`git rev-parse failed (${result.status}): ${stderr.trim()}`);
}

const gitEnv = { ...process.env, LC_ALL: "C" };
assert.equal(classifyGitCheckout({ status: 0, stdout: "true\n", stderr: "" }), "inside");
assert.equal(
  classifyGitCheckout({
    status: 128,
    stdout: "",
    stderr: "fatal: not a git repository (or any of the parent directories): .git\n",
  }),
  "not-a-repo"
);
for (const [name, result] of [
  ["git missing", { error: Object.assign(new Error("spawnSync git ENOENT"), { code: "ENOENT" }), status: null }],
  ["broken GIT_DIR", { status: 128, stdout: "", stderr: "fatal: not a git repository: '/nonexistent'\n" }],
  [
    "dubious ownership",
    { status: 128, stdout: "", stderr: "fatal: detected dubious ownership in repository at '/w'\n" },
  ],
  ["inside .git", { status: 0, stdout: "false\n", stderr: "" }],
  ["other exit code", { status: 1, stdout: "", stderr: "error: something else\n" }],
]) {
  assert.throws(() => classifyGitCheckout(result), undefined, `${name} must fail the test, not skip it`);
}
// The real git's answer outside any repository is the one the skip matches.
{
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "signals-not-a-repo-"));
  try {
    const env = { ...gitEnv, GIT_CEILING_DIRECTORIES: path.dirname(outside) };
    delete env.GIT_DIR;
    delete env.GIT_WORK_TREE;
    const result = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: outside, encoding: "utf8", env });
    if (!result.error) assert.equal(classifyGitCheckout(result), "not-a-repo", "real git outside a repository");
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
  }
}

let gitAttributesChecked = false;
const gitCheckout = classifyGitCheckout(
  spawnSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: root, encoding: "utf8", env: gitEnv })
);
if (gitCheckout === "not-a-repo") {
  console.log("skip: git attribute check (not a git checkout)");
} else {
  const relDir = path.relative(root, GOPROXY_FALLBACK_DIR).split(path.sep).join("/");
  const listed = spawnSync("git", ["ls-files", "-z", "--", relDir], { cwd: root, encoding: "utf8", env: gitEnv });
  assert.equal(listed.status, 0, listed.stderr);
  const tracked = listed.stdout.split("\0").filter(Boolean);
  const expectedTracked = 1 + fallbackModules.reduce((n, { sha256 }) => n + Object.keys(sha256).length, 0);
  assert.equal(tracked.length, expectedTracked, `expected the README and every fallback file to be tracked, got ${tracked.length}`);
  const attrs = spawnSync("git", ["check-attr", "-z", "text", "--", ...tracked], { cwd: root, encoding: "utf8" });
  assert.equal(attrs.status, 0, attrs.stderr);
  const fields = attrs.stdout.split("\0");
  for (let i = 0; i + 2 < fields.length; i += 3) {
    assert.equal(fields[i + 2], "unset", `${fields[i]} must be -text in .gitattributes, got text: ${fields[i + 2]}`);
  }
  for (const { module, version } of fallbackModules) {
    for (const file of textFilesOf(version)) {
      const blob = spawnSync("git", ["cat-file", "blob", `:${relDir}/${module}/@v/${file}`], { cwd: root });
      assert.equal(blob.status, 0, String(blob.stderr));
      assert.ok(!blob.stdout.includes(0x0d), `${module} ${file} must have no CR in the index`);
    }
  }
  gitAttributesChecked = true;
}

// The build script must never switch checksum verification off.
const buildScript = fs.readFileSync(path.join(root, "scripts", "build-signals-pp-cli.mjs"), "utf8");
for (const forbidden of ["GONOSUMDB", "GONOSUMCHECK", "GOSUMDB", "-insecure", "GOINSECURE"]) {
  assert.ok(!buildScript.includes(forbidden), `build-signals-pp-cli.mjs must not mention ${forbidden}`);
}
assert.ok(buildScript.includes("composeGoProxy("), "build-signals-pp-cli.mjs must compose GOPROXY");
assert.ok(
  buildScript.includes("readConfiguredGoProxy()"),
  "build-signals-pp-cli.mjs must take the base from readConfiguredGoProxy (env var or go env -w)"
);

console.log(
  `signals-pp-cli GOPROXY fallback ok (${cases.length + 1} compositions, configured-GOPROXY cases, real go env: ${
    realGoChecked ? "checked" : "skipped"
  }, build-script read: ${buildScriptChecked ? "checked" : "skipped"}, LF and go.mod h1, git -text: ${
    gitAttributesChecked ? "checked" : "skipped"
  })`
);
