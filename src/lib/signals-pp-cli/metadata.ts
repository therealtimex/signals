import packageMetadata from "../../../package.json";
import npmRelease from "./npm-release.json";

/** npm package name for the Signals Printing Press CLI (ADR-174 revision). */
export const SIGNALS_PP_CLI_PACKAGE = "@realtimex/signals-pp-cli";

/**
 * The npm version agents run. It follows the app's version, except while `pinnedVersion` in
 * npm-release.json names an earlier one: releases then publish nothing to npm
 * (scripts/publish-signals-pp-cli-npm.mjs). Set it back to null to resume.
 */
export const SIGNALS_PP_CLI_VERSION: string = npmRelease.pinnedVersion || packageMetadata.version;

export function signalsPpCliHealthFields() {
  return {
    cliPackage: SIGNALS_PP_CLI_PACKAGE,
    cliVersion: SIGNALS_PP_CLI_VERSION,
  };
}
