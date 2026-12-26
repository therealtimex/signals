import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { signInErrorMessage } from "@/app/dashboard/settings/sign-in-error";

const GENERAL = "The sign-in didn't work. Start the connection again.";
const PLATFORMS = join(process.cwd(), "src", "app", "api", "platforms");

/** Every code the callback routes write into the address themselves. */
const ownCodes = new Set(
  readdirSync(PLATFORMS, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith("route.ts"))
    .flatMap((file) => [...readFileSync(join(PLATFORMS, file), "utf8").matchAll(/settings\?error=(\w+)/g)])
    .map((match) => match[1]),
);

describe("signInErrorMessage", () => {
  it("has a sentence of its own for every code our routes send", () => {
    expect([...ownCodes].sort()).toEqual([
      "callback_failed",
      "invalid_state",
      "missing_params",
      "profile_fetch_failed",
      "token_exchange_failed",
    ]);
    const sentences = [...ownCodes].map(signInErrorMessage);
    expect(new Set(sentences).size).toBe(ownCodes.size);
    for (const sentence of sentences) expect(sentence).not.toContain("The sign-in didn't work");
  });

  it.each([
    ["access_denied", "cancelled"],
    ["user_cancelled_login", "cancelled"],
    ["user_cancelled_authorize", "cancelled"],
    ["invalid_scope", "permissions"],
    ["unauthorized_scope_error", "permissions"],
    ["invalid_request", "callback address"],
    ["unauthorized_client", "callback address"],
    ["unsupported_response_type", "callback address"],
    ["server_error", "Try again later"],
    ["temporarily_unavailable", "Try again later"],
  ])("explains the platforms' %s", (code, words) => {
    expect(signInErrorMessage(code)).toContain(words);
  });

  it.each(["slow_down", "error_42", "constructor", "a".repeat(40)])("shows the unknown code %s", (code) => {
    expect(signInErrorMessage(code)).toBe(`The sign-in didn't work (code: ${code}). Start the connection again.`);
  });

  it.each(["not a code", "https://other.example", "INVALID_STATE", "a".repeat(41), "slow_down\n", " ", ""])(
    "doesn't show %j",
    (value) => {
      expect(signInErrorMessage(value)).toBe(GENERAL);
    },
  );
});
