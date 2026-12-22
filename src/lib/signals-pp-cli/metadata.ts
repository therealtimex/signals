import fs from "node:fs";
import path from "node:path";
import packageMetadata from "../../../package.json";
import npmRelease from "./npm-release.json";

/** npm package name for the Signals Printing Press CLI (ADR-174 revision). */
export const SIGNALS_PP_CLI_PACKAGE = "@realtimex/signals-pp-cli";

/**
 * The npm version agents run when this app has no bundled CLI they can use. It follows the app's
 * version, except while `pinnedVersion` in npm-release.json names an earlier one: releases then
 * publish nothing to npm (scripts/publish-signals-pp-cli-npm.mjs). Set it back to null to resume.
 */
export const SIGNALS_PP_CLI_VERSION: string = npmRelease.pinnedVersion || packageMetadata.version;

/** The CLI built from the same tree as this app, as health reports it. */
export type BundledSignalsPpCli = { path: string; version: string };

type BundledCliOptions = {
  /** False leaves `cliBinary` null: the caller is not on this computer (see the health route). */
  includeBinary?: boolean;
  root?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  exists?: (file: string) => boolean;
};

/**
 * The folder the app runs from. The standalone entry sets SIGNALS_RUNTIME_ROOT to its own real
 * folder, because a Local App's working directory may be a `current` symlink that an update
 * moves to the next version while this process still runs the old one.
 */
function runtimeRoot(): string {
  return process.env.SIGNALS_RUNTIME_ROOT || process.cwd();
}

/**
 * The host's signals-pp-cli inside this app's own files (build-signals-pp-cli.mjs and
 * build-standalone-artifact.sh put it there for every release target), or null when this
 * install has none for the host, as in a checkout that never built it.
 */
export function bundledSignalsPpCli({
  root = runtimeRoot(),
  platform = process.platform,
  arch = process.arch,
  exists = fs.existsSync,
}: BundledCliOptions = {}): BundledSignalsPpCli | null {
  const file = path.join(
    root,
    "tools",
    "signals-pp-cli",
    "bin",
    `${platform}-${arch}`,
    platform === "win32" ? "signals-pp-cli.exe" : "signals-pp-cli",
  );
  return exists(file) ? { path: file, version: packageMetadata.version } : null;
}

export function signalsPpCliHealthFields({ includeBinary = true, ...options }: BundledCliOptions = {}) {
  return {
    cliPackage: SIGNALS_PP_CLI_PACKAGE,
    cliVersion: SIGNALS_PP_CLI_VERSION,
    // The skill launcher runs this copy when `--version` prints `signals-pp-cli <version>`, and
    // falls back to npx `cliPackage@cliVersion` otherwise.
    cliBinary: includeBinary ? bundledSignalsPpCli(options) : null,
  };
}
