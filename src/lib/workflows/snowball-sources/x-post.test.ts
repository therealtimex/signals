import { describe, expect, it, vi } from "vitest";
import { checkXPostReadable, isUnreadableXPost } from "@/lib/workflows/snowball-sources/x-post";
import { emptyXPostTransport, htmlResponse, readableXPostTransport } from "@/test/x-post-pages";

const post = { provider: "x", kind: "post" } as const;
const text = [{ label: "description", value: "We raised a round." }];

describe("#756 which reads of an X post count as unreadable", () => {
  it.each([
    ["an X post without any fact", post, post, [], true],
    ["an X post with only a date", post, post, [{ label: "date published", value: "2026-12-20" }], true],
    ["an X post with text", post, post, text, false],
    ["another site's link that ends on an empty X post", { provider: "generic", kind: "unknown" }, post, [], true],
    ["an X post that ends on X's sign-in page", post, { provider: "x", kind: "profile" }, text, true],
    ["an X profile without facts", { provider: "x", kind: "profile" }, { provider: "x", kind: "profile" }, [], false],
    ["a LinkedIn post without facts", { provider: "linkedin", kind: "post" }, { provider: "linkedin", kind: "post" }, [], false],
    ["a Facebook post without facts", { provider: "facebook", kind: "post" }, { provider: "facebook", kind: "post" }, [], false],
    ["a plain page without facts", { provider: "generic", kind: "page" }, { provider: "generic", kind: "page" }, [], false],
  ] as const)("%s", (_name, requested, resolved, facts, expected) => {
    expect(isUnreadableXPost({ requested, resolved, publicSource: { facts: [...facts] } })).toBe(expected);
  });
});

describe("#756 checkXPostReadable", () => {
  const url = "https://x.com/acme/status/756";
  const check = (transport: Parameters<typeof checkXPostReadable>[0]["transport"]) =>
    checkXPostReadable({ url, transport, timeoutMs: 1_000 });

  it("tells a post with text, an empty page and a failed read apart", async () => {
    expect(await check(readableXPostTransport)).toBeNull();
    expect(await check(emptyXPostTransport)).toMatchObject({ reason: "no_text" });
    expect(await check(async () => { throw new Error("source_http_404"); })).toMatchObject({ reason: "read_failed" });
  });

  it("does not count links as text", async () => {
    const linksOnly = '<title>X</title><a href="https://x.com/acme">Acme</a><a href="https://acme.test/">Site</a>';
    expect(await check(async (requested) => htmlResponse(requested, linksOnly))).toMatchObject({ reason: "no_text" });
  });

  it("makes one read with the given time limit", async () => {
    const transport = vi.fn(emptyXPostTransport);
    await check(transport);
    expect(transport).toHaveBeenCalledExactlyOnceWith(url, { timeoutMs: 1_000 });
  });
});
