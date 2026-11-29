#!/usr/bin/env node
/** GOPROXY composition for the vanished github.com/enetx/http3 fallback (build-signals-pp-cli.mjs). */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_GOPROXY,
  GOPROXY_FALLBACK_DIR,
  composeGoProxy,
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

// The default fallback directory is the committed one, and its bytes are the ones whose
// zip hash matches sum.golang.org (see its README).
assert.equal(GOPROXY_FALLBACK_DIR, path.join(root, "tools", "signals-pp-cli", "goproxy-fallback"));
const expectedSha256 = {
  list: "cc5e332c7c29133db3c97f81740a55b6ec7e9826d1b856b13a21b71ff37c09fa",
  "v1.0.7.info": "474b6bf6c01e41a9c44382804e879a8506945f16fe3d8b6c896773e7fba855e8",
  "v1.0.7.mod": "372356d40464660badc2cbbc1814e86be88aaaa7ff575f9113c9ad4196cab086",
  "v1.0.7.zip": "5d171af8604f2948d00fd6a497641b22dd31f0fe31bd3f3be6cae8f00db82cc1",
};
const moduleDir = path.join(GOPROXY_FALLBACK_DIR, "github.com", "enetx", "http3", "@v");
assert.deepEqual(fs.readdirSync(moduleDir).sort(), Object.keys(expectedSha256).sort());
for (const [file, sha256] of Object.entries(expectedSha256)) {
  const actual = crypto.createHash("sha256").update(fs.readFileSync(path.join(moduleDir, file))).digest("hex");
  assert.equal(actual, sha256, file);
}

// Line endings. sum.golang.org hashes the .mod byte for byte, so a checkout that turns LF
// into CRLF (core.autocrlf=true, the Windows default) fails the release with
// "verifying go.mod: checksum mismatch". .gitattributes must mark the folder -text.
const textFiles = ["list", "v1.0.7.info", "v1.0.7.mod"];
for (const file of textFiles) {
  assert.ok(!fs.readFileSync(path.join(moduleDir, file)).includes(0x0d), `${file} must have no CR in the checkout`);
}
// Go's go.mod hash (dirhash Hash1 over the single file "go.mod"), as sum.golang.org records it.
const modSha256 = crypto.createHash("sha256").update(fs.readFileSync(path.join(moduleDir, "v1.0.7.mod"))).digest("hex");
const modH1 = `h1:${crypto.createHash("sha256").update(`${modSha256}  go.mod\n`).digest("base64")}`;
assert.equal(modH1, "h1:sqpVGZ9F1/wCiW6sjBUS2errKAh3SUYn6VlWE7LL6KM=", "go.mod h1 must match sum.golang.org");

let gitAttributesChecked = false;
const insideGit = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: root, encoding: "utf8" });
if (insideGit.status !== 0) {
  console.log("skip: git attribute check (not a git checkout)");
} else {
  const relDir = path.relative(root, GOPROXY_FALLBACK_DIR).split(path.sep).join("/");
  const tracked = spawnSync("git", ["ls-files", "-z", "--", relDir], { cwd: root, encoding: "utf8" })
    .stdout.split("\0")
    .filter(Boolean);
  assert.ok(tracked.length >= 5, `expected the fallback files to be tracked, got ${tracked.length}`);
  const attrs = spawnSync("git", ["check-attr", "-z", "text", "--", ...tracked], { cwd: root, encoding: "utf8" });
  assert.equal(attrs.status, 0, attrs.stderr);
  const fields = attrs.stdout.split("\0");
  for (let i = 0; i + 2 < fields.length; i += 3) {
    assert.equal(fields[i + 2], "unset", `${fields[i]} must be -text in .gitattributes, got text: ${fields[i + 2]}`);
  }
  for (const file of textFiles) {
    const blob = spawnSync("git", ["cat-file", "blob", `:${relDir}/github.com/enetx/http3/@v/${file}`], { cwd: root });
    assert.equal(blob.status, 0, String(blob.stderr));
    assert.ok(!blob.stdout.includes(0x0d), `${file} must have no CR in the index`);
  }
  gitAttributesChecked = true;
}

// The build script must never switch checksum verification off.
const buildScript = fs.readFileSync(path.join(root, "scripts", "build-signals-pp-cli.mjs"), "utf8");
for (const forbidden of ["GONOSUMDB", "GONOSUMCHECK", "GOSUMDB", "-insecure", "GOINSECURE"]) {
  assert.ok(!buildScript.includes(forbidden), `build-signals-pp-cli.mjs must not mention ${forbidden}`);
}
assert.ok(buildScript.includes("composeGoProxy("), "build-signals-pp-cli.mjs must compose GOPROXY");

console.log(
  `signals-pp-cli GOPROXY fallback ok (${cases.length + 1} compositions, LF and go.mod h1, git -text: ${
    gitAttributesChecked ? "checked" : "skipped"
  })`
);
