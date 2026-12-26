import { describe, expect, it } from "vitest";
import { isAnotherAccount, type Account } from "@/lib/avatars/account-pictures";

const on = (platform: Account["platform"]) => (platformUserId: string, platformHandle: string | null = null): Account =>
  ({ platform, platformUserId, platformHandle });
const [x, linkedin, bluesky] = [on("x"), on("linkedin"), on("bluesky")];

describe("isAnotherAccount", () => {
  it.each([
    ["a handle in other letters", x("4711", "Alice"), x("4711", "@alice")],
    ["a handle that was missing", x("4711"), x("4711", "alice")],
    ["a handle that is removed", x("4711", "alice"), x("4711")],
    ["the numeric ID in place of the handle", x("alice", "alice"), x("4711", "alice")],
    ["the numeric ID, with the handle filled in", x("alice"), x("4711", "alice")],
    ["a handle of digits that gets its ID", x("2024", "2024"), x("4711", "2024")],
    ["an ID that was an older handle", x("al", "alice"), x("4711", "alice")],
    ["LinkedIn's own ID in place of the handle", linkedin("alice-hill", "alice-hill"), linkedin("ACoAAB1", "alice-hill")],
    ["LinkedIn's own ID, when the handle stood only in the ID", linkedin("alice-hill"), linkedin("ACoAAB1", "alice-hill")],
    ["a LinkedIn handle in another form", linkedin("ACoAAB1", "/in/alice-hill"), linkedin("ACoAAB1", "https://www.linkedin.com/in/alice-hill/")],
    ["a LinkedIn name that gets its handle", linkedin("ACoAAB1", "Alice Hill"), linkedin("ACoAAB1", "alice-h")],
    ["the DID of a Bluesky account", bluesky("alice.test"), bluesky("did:plc:1", "alice.test")],
  ])("%s: no", (_what, before, after) => {
    expect(isAnotherAccount(before, after)).toBe(false);
  });

  it.each([
    ["another handle", x("4711", "alice"), x("4711", "bob")],
    ["another ID", x("4711", "alice"), x("4712", "alice")],
    ["another handle in place of the ID", x("alice"), x("bob")],
    ["another handle beside the numeric ID", x("alice"), x("4711", "bob")],
    ["an ID that nothing connects with the handle", x("alice"), x("4711")],
    ["another platform", x("alice", "alice"), bluesky("alice", "alice")],
    ["another LinkedIn handle", linkedin("alice-hill", "alice-hill"), linkedin("ACoAAB1", "bob-hill")],
    ["LinkedIn's own ID with another handle than the one in the ID", linkedin("alice-hill"), linkedin("ACoAAB1", "bob-hill")],
    ["a number that is another account's handle on X", x("2024"), x("4711", "2024")],
    ["another DID", bluesky("did:plc:1", "alice.test"), bluesky("did:plc:2", "alice.test")],
  ])("%s: yes", (_what, before, after) => {
    expect(isAnotherAccount(before, after)).toBe(true);
  });
});
