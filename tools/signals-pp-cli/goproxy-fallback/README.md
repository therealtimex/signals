# Go module fallback proxy

A [module-proxy](https://go.dev/ref/mod#goproxy-protocol) directory holding the six
`github.com/enetx` modules that the CLI generator needs, one version each.
`scripts/build-signals-pp-cli.mjs` adds it to `GOPROXY` (after the last proxy, before
`direct`) for every `go` command it runs, so CI, `release.yml` and local builds all use it.

| Module | Version | Why it is here | zip h1 | go.mod h1 |
|---|---|---|---|---|
| `github.com/enetx/http3` | `v1.0.7` | proxy 404 | `h1:daFhveKBtv8rRallCjaHErzzSHIrq07ovoSvVkvhcMM=` | `h1:sqpVGZ9F1/wCiW6sjBUS2errKAh3SUYn6VlWE7LL6KM=` |
| `github.com/enetx/http` | `v1.0.28` | proxy 404 | `h1:IaNSSDFlAVVdHnYhNIR9wAN7GY4TWL/kkvYC3jOaueY=` | `h1:1f4mytfF/SfjATEJnynpwGS6aa1ALjb8DtmYgFVblY0=` |
| `github.com/enetx/http2` | `v1.0.26` | proxy 404 | `h1:wy3lYGVwnIUY4Q+gyPPQCJ1a+BMXD1B7Unpyc/Csrxc=` | `h1:t54ex5HIS8V1+2j6cvEOv6umlrHsbUPFKQ54nYB58Nk=` |
| `github.com/enetx/g` | `v1.0.224` | repo gone, proxy still served on 2026-12-08 | `h1:H/uonguFE4qG8YCn5bSpZX5Wh+wTSb+jgf3I2ZM25XM=` | `h1:lxhby3LjP8jOTGbxJ/PCd+2Zq1gYiSBbtL/llPhAg5c=` |
| `github.com/enetx/iter` | `v0.0.0-20250912135656-f1583323588f` | repo gone, proxy still served on 2026-12-08 | `h1:GUW+4AWfECIEJ9oAxgEAVGCpaozMCjRiUYnuR6Q0bCQ=` | `h1:oMZN8hGLUpi7QBlMEUqailocNy0NFAO/7Lu+Nwh9HMM=` |
| `github.com/enetx/surf` | `v1.0.199` | repo gone, proxy still served on 2026-12-08 | `h1:RtqcwlyLM8O4U+43laNnNJwx5hALkH5cJRxDX1F2VjM=` | `h1:c6g53gi273RBiZFO4THWIqpn5n9RLC6vw5WpUwHrT4U=` |

- **proxy 404:** proxy.golang.org still lists the version in `@v/list` but answers 404 for
  its `.info`, `.mod` and `.zip`, and the GitHub repository is gone. A cold build fails
  without this directory.
- **repo gone, proxy still served on 2026-12-08:** the GitHub repository is gone, but
  proxy.golang.org still served the files on 2026-12-08. They are here so that the build
  keeps working when the proxy drops them too, as it did for the other three.

The zip h1 and go.mod h1 are the hashes sum.golang.org records
(`https://sum.golang.org/lookup/github.com/enetx/<module>@<version>`).

## Why it exists

The CLI generator pinned in the build script, `cli-printing-press@v4.20.1`, depends on
`github.com/enetx/surf@v1.0.199`, which brings in the other five enetx modules above. In
November 2026 the `enetx` repositories disappeared from GitHub, and proxy.golang.org has
been dropping their files since: `enetx/http3` went first (late November), `enetx/http`
followed on 2 December 2026 and `enetx/http2` on 8 December 2026. When the proxy answers
404, Go's next step, `git ls-remote`, asks for credentials, so a build with a cold module
cache could not install the generator. cli-printing-press v4.36.1, the latest when
`enetx/http3` went, still needs that module.

## Where the bytes came from

They were copied from a Go module cache that had downloaded the modules from
proxy.golang.org before they went missing. Nothing in them was rebuilt or edited. For `g`,
`iter` and `surf`, the same bytes were downloaded from proxy.golang.org again on
2026-12-08 and compared.

| File | sha256 |
|---|---|
| `github.com/enetx/http3/@v/list` | `cc5e332c7c29133db3c97f81740a55b6ec7e9826d1b856b13a21b71ff37c09fa` |
| `github.com/enetx/http3/@v/v1.0.7.info` | `474b6bf6c01e41a9c44382804e879a8506945f16fe3d8b6c896773e7fba855e8` |
| `github.com/enetx/http3/@v/v1.0.7.mod` | `372356d40464660badc2cbbc1814e86be88aaaa7ff575f9113c9ad4196cab086` |
| `github.com/enetx/http3/@v/v1.0.7.zip` | `5d171af8604f2948d00fd6a497641b22dd31f0fe31bd3f3be6cae8f00db82cc1` |
| `github.com/enetx/http/@v/list` | `2bf0c52f1ad2adfc03a153d7b92c841aa044ab225ca9ca60957a9782ad451e01` |
| `github.com/enetx/http/@v/v1.0.28.info` | `afc6356f3269a12d8aac0aa806fd7e85c7356d284a72efd50964bf8f6672e0d5` |
| `github.com/enetx/http/@v/v1.0.28.mod` | `b725a871f1324b493d10796c72819c2a77c6c404af499b80736841b31a25365f` |
| `github.com/enetx/http/@v/v1.0.28.zip` | `59333c182043a446680c7bf4bc1028a02d5223bce485dcf86b429500437120df` |
| `github.com/enetx/http2/@v/list` | `b5aa8f33003aaaabe1a615d3e03700e9233c5af0d483b1cee59b1115296be413` |
| `github.com/enetx/http2/@v/v1.0.26.info` | `0ad68c468cc92f4b03b8d4a03d2b0f5f3ef2634d1eb32a3cff6fdf78fb785396` |
| `github.com/enetx/http2/@v/v1.0.26.mod` | `aa733875c972122f017fe04d51c1fbba5104bd21dd2968674adac9619ff39e44` |
| `github.com/enetx/http2/@v/v1.0.26.zip` | `6ac14ceacaff0d547470f8d60d28bf44eb6f58c98dfdbede6d22e311e8e35856` |
| `github.com/enetx/g/@v/list` | `7fc0b2b43f3108786fdf4508c5aeb214493c738272f2615f2e048623f12b1a27` |
| `github.com/enetx/g/@v/v1.0.224.info` | `7cbb57c8ef571a4d1d7ac539541ee9d3ae8fd0fb4eb55cda0f0ff1452deae9c8` |
| `github.com/enetx/g/@v/v1.0.224.mod` | `c1f11398a412f1f731555aad725fd8fa5cc5db718e154178b175fb9f8c1e499b` |
| `github.com/enetx/g/@v/v1.0.224.zip` | `5713f5821c6d039a8aa4be4afb380552e27be07ca187b6f7fd1320cbd2c6f406` |
| `github.com/enetx/iter/@v/list` | `5928329c7f00ef6a7f07d569b27b2a4624d83e5a9bcf06ed741f0b1c282df6e2` |
| `github.com/enetx/iter/@v/v0.0.0-20250912135656-f1583323588f.info` | `458b0ac742577542abdf6023c14f8cbf3e6931d05ac25cfaf836fc16950ee3de` |
| `github.com/enetx/iter/@v/v0.0.0-20250912135656-f1583323588f.mod` | `1f0855174d789881c9b937b153b19c0b62e55f56e15f5a4f1cdff8facd82c655` |
| `github.com/enetx/iter/@v/v0.0.0-20250912135656-f1583323588f.zip` | `f0186b7dce35969306928ae812d677b62a253b67c33b373bf1cb41e9945fd608` |
| `github.com/enetx/surf/@v/list` | `bf9d525ce2756e1f8a7da9fc5f208bff6bb4b8001972d87d002167947e8a06be` |
| `github.com/enetx/surf/@v/v1.0.199.info` | `bad3e91915216a19aff6fd00cf04c526a20c983b5b8544e4da84eced696cc572` |
| `github.com/enetx/surf/@v/v1.0.199.mod` | `7fd01c6502bb84654d5203a245787675988c933e236a31704cf4491f1cddf27d` |
| `github.com/enetx/surf/@v/v1.0.199.zip` | `f5617396760503b74cd57627b4d6d7c53bb92f885f72a4644edacc60eeca39ab` |

Each `list` names only the version this directory holds. The `.info`, `.mod` and `.zip` are
the cached bytes unchanged.

## Why it is safe

- The fallback joins your proxy list after the last proxy and before `direct`. It has to
  come before `direct`, because Go stops reading the list there.
- When the list has no `direct`, the fallback is appended with a comma, so Go consults it
  only after a 404 or 410 from the last proxy. This is the case for the build's default,
  `https://proxy.golang.org`.
- When the list has a `direct`, the fallback goes in just before it and takes over the
  separator that preceded `direct`, and `direct` follows it with a comma. After a comma
  (`https://a.example,direct`), Go consults the fallback only after a 404 or 410 from the
  proxy before it. After a `|` (`https://a.example|direct`), Go tries it after any error
  from that proxy.
- `GOSUMDB` is left alone. Go checks each zip and go.mod against the checksum database,
  which records the h1 hashes in the table above. A changed file fails the build with a
  checksum mismatch rather than being used.
- The build script never sets `GONOSUMDB`, `GONOSUMCHECK`, `GOSUMDB=off` or `-insecure`, and
  leaves `GOPROXY` alone when it contains `off`.
- It ships nowhere. The npm package, the `@realtimex/signals-pp-cli` packages, the plugin zip
  and the standalone artifacts stage only `tools/signals-pp-cli/bin` or `npm/`.

## Which GOPROXY it extends

The build takes a base list and inserts the fallback into it as described above. A base
containing `off` is left unchanged, so nothing is downloaded.

- **A `GOPROXY` environment variable** is the base list, `direct` included. go isn't
  consulted.
- **Otherwise, a `go env -w GOPROXY=…` setting** is the base list, read with
  `go env -changed -json GOPROXY`. That reports only values that differ from Go's
  default, so a setting equal to `https://proxy.golang.org,direct` counts as none.
  - The read uses the installed go (`GOTOOLCHAIN=local`), which must be Go 1.23 or later.
  - If the read fails, or `go` isn't on PATH, the build stops with an error before any
    download. It doesn't guess, because a guess would turn a `go env -w GOPROXY=off` into
    proxy.golang.org. Setting `GOPROXY` in the environment skips the read.
- **Otherwise, `https://proxy.golang.org`, with no trailing `direct`.** The build script
  uses `https://proxy.golang.org,<fallback>` and not Go's default
  `https://proxy.golang.org,direct`. Every module this build needs is on proxy.golang.org
  or in this directory. If one ever goes missing, the build should fail with a 404 naming
  the module, rather than fall through to a git fetch that asks for credentials, which is
  how the original breakage looked in CI.

## When to delete it

Delete this directory, and the `composeGoProxy` call in `scripts/build-signals-pp-cli.mjs`,
when either is true:

- proxy.golang.org serves every file of every module above again (`curl -sI` on each
  `.zip` answers 200), and their repositories are back;
- the generator pinned in the build script no longer needs any of these modules.

Drop a single module's directory, its rows here and its entry in
`scripts/test-signals-pp-cli-goproxy.mjs`, when only that one stops being needed.

Check with a cold build: an empty `GOMODCACHE`, a fresh `GOPATH` and `GOBIN`, and no
`GOPROXY` set. If it still passes without this directory, delete it.
