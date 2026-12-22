import { expect, it } from "vitest";
import { xReplySourceId } from "./x-reply-source";

it("counts mobile and media links when checking for ambiguous X sources", () => {
  const first = { kind: "url", url: "https://x.com/person/status/123" };
  const mobile = { kind: "url", url: "https://mobile.twitter.com/person/status/123/photo/1" };
  expect(xReplySourceId([first, mobile])).toBe("123");
  expect(xReplySourceId([first, { ...mobile, url: "https://mobile.x.com/person/status/456" }])).toBeNull();
  expect(xReplySourceId([first, { ...mobile, url: "https://twitter.com/person/status/456/photo/1" }])).toBeNull();
});
