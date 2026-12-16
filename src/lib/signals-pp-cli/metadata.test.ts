import { describe, expect, it } from "vitest";
import npmRelease from "./npm-release.json";
import packageMetadata from "../../../package.json";
import {
  SIGNALS_PP_CLI_PACKAGE,
  SIGNALS_PP_CLI_VERSION,
  signalsPpCliHealthFields,
} from "@/lib/signals-pp-cli/metadata";

describe("signals-pp-cli metadata", () => {
  it("reports the app release version, or the pinned one while npm publishing is on hold", () => {
    expect(SIGNALS_PP_CLI_PACKAGE).toBe("@realtimex/signals-pp-cli");
    expect(SIGNALS_PP_CLI_VERSION).toBe(npmRelease.pinnedVersion ?? packageMetadata.version);
    expect(signalsPpCliHealthFields()).toEqual({
      cliPackage: "@realtimex/signals-pp-cli",
      cliVersion: npmRelease.pinnedVersion ?? packageMetadata.version,
    });
  });
});
