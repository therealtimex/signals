# Go module fallback proxy

A [module-proxy](https://go.dev/ref/mod#goproxy-protocol) directory holding one module:
`github.com/enetx/http3@v1.0.7`. `scripts/build-signals-pp-cli.mjs` adds it to `GOPROXY`
(after the last proxy, before `direct`) for every `go` command it runs, so CI,
`release.yml` and local builds all use it.

## Why it exists

The CLI generator pinned in the build script, `cli-printing-press@v4.20.1`, depends on
`github.com/enetx/surf@v1.0.199`, which depends on `github.com/enetx/http3@v1.0.7`. In
November 2026 the `enetx` repositories disappeared from GitHub. proxy.golang.org still
lists v1.0.7 but answers 404 for its `.info`, `.mod` and `.zip`, and Go's next step,
`git ls-remote`, asks for credentials. A build with a cold module cache could not install
the generator. cli-printing-press v4.36.1, the latest at the time, still needs this module.

## Where the bytes came from

They were copied from a Go module cache that had downloaded the module from
proxy.golang.org before it went missing. Nothing in them was rebuilt or edited.

| File | sha256 |
|---|---|
| `github.com/enetx/http3/@v/list` | `cc5e332c7c29133db3c97f81740a55b6ec7e9826d1b856b13a21b71ff37c09fa` |
| `github.com/enetx/http3/@v/v1.0.7.info` | `474b6bf6c01e41a9c44382804e879a8506945f16fe3d8b6c896773e7fba855e8` |
| `github.com/enetx/http3/@v/v1.0.7.mod` | `372356d40464660badc2cbbc1814e86be88aaaa7ff575f9113c9ad4196cab086` |
| `github.com/enetx/http3/@v/v1.0.7.zip` | `5d171af8604f2948d00fd6a497641b22dd31f0fe31bd3f3be6cae8f00db82cc1` |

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
- `GOSUMDB` is left alone. Go checks the zip against the checksum database, which records
  `github.com/enetx/http3 v1.0.7 h1:daFhveKBtv8rRallCjaHErzzSHIrq07ovoSvVkvhcMM=`
  (<https://sum.golang.org/lookup/github.com/enetx/http3@v1.0.7>). A changed zip fails the
  build with a checksum mismatch rather than being used.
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

- proxy.golang.org serves `github.com/enetx/http3/@v/v1.0.7.zip` again
  (`curl -sI https://proxy.golang.org/github.com/enetx/http3/@v/v1.0.7.zip` answers 200);
- the generator pinned in the build script no longer needs `github.com/enetx/http3`.

Check with a cold build: an empty `GOMODCACHE`, a fresh `GOPATH` and `GOBIN`, and no
`GOPROXY` set. If it still passes without this directory, delete it.
