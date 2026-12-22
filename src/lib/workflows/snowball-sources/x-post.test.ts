import { describe, expect, it, vi } from "vitest";
import { extractPublicSnowballSource } from "@/lib/workflows/snowball-sources/extract";
import { resolveSnowballSourceUrl } from "@/lib/workflows/snowball-sources/url";
import { checkXPostReadable, isUnreadableXPost } from "@/lib/workflows/snowball-sources/x-post";
import { emptyXPostTransport, htmlResponse, readableXPage, readableXPostTransport } from "@/test/x-post-pages";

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
    expect(isUnreadableXPost({ requested, resolved, publicSource: { title: "Acme on X", facts: [...facts] } })).toBe(expected);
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

  const SLOGAN = "From breaking news and entertainment to sports and politics, get the full story with all the live commentary.";
  it.each([
    ["an empty description", '<title>X</title><meta name="description" content="">'],
    ["X's slogan", `<title>X</title><meta property="og:description" content="${SLOGAN}">`],
    ["a slogan that isn't in the list, under X's own title", '<title>X</title><meta name="description" content="A new way to see the world.">'],
    ["X's slogan under the author's name", `<title>Acme on X</title><meta name="description" content="${SLOGAN}">`],
    ["X's newer slogan under the author's name", '<title>Acme on X</title><meta name="description" content="The everything app.">'],
    ["a visible JavaScript notice", "<title>X</title><h1>JavaScript is not available.</h1>"],
    ["a JavaScript notice under the author's name", "<title>Acme on X</title><h1>JavaScript is not available.</h1>"],
    ["a sign-in wall", "<title>Log in to X / X</title><h1>Sign in to X</h1><h2>Happening now</h2><h2>Join today.</h2>"],
    ["a sign-in wall under the author's name", "<title>Acme on X</title><h1>Don’t miss what’s happening</h1><h2>New to X?</h2><h2>Sign up</h2>"],
    ["X's welcome page", "<title>X. It’s what’s happening / X</title><h1>Happening now</h1>"],
    ["structured data about X itself", '<title>Acme on X</title><script type="application/ld+json">{"@type":"WebSite","name":"X"}</script>'],
    ["no title, only X's slogan", `<meta name="description" content="${SLOGAN}">`],
    ["no title and no text", '<div id="react-root"></div>'],
  ])("does not count %s as the post", async (_name, html) => {
    expect(await check(async (requested) => htmlResponse(requested, html))).toMatchObject({ reason: "no_text" });
  });

  it.each([
    "Log in to X and tell us what you think of the new Acme rocket.",
    "Something new went live today: Acme 2.0.",
    "X is where we first showed Acme.",
    "Join today's launch at 5 pm.",
    "Don't miss what's happening at Acme this week.",
    "Something went wrong with our launch, and here is what we learned.",
    "JavaScript is not available on our new chip.",
  ])("counts a post that sounds like X's own text: %s", async (text) => {
    expect(await check(async (requested) => htmlResponse(requested, readableXPage(text)))).toBeNull();
  });

  it("counts the text of a page without a title", async () => {
    const page = '<meta name="description" content="We raised a round.">';
    expect(await check(async (requested) => htmlResponse(requested, page))).toBeNull();
  });

  it("counts a post with quotes and markup, and keeps its text whole", async () => {
    const text = 'We said "ship it" & <b>did</b>.';
    const transport = async (requested: string) => htmlResponse(requested, readableXPage(text));
    expect(await check(transport)).toBeNull();
    const source = resolveSnowballSourceUrl(url)!;
    expect(extractPublicSnowballSource({ source, finalUrl: url, html: readableXPage(text) }).envelope.facts)
      .toEqual([{ label: "description", value: text }]);
  });

  it.each(["SignUp Genius on X", "Login.gov on X", "X Corp on X", "Something Went Wrong Club on X"])(
    "counts a post by an author whose name sounds like X's own title: %s", async (title) => {
      const page = `<title>${title}</title><meta name="description" content="We raised a round.">`;
      expect(await check(async (requested) => htmlResponse(requested, page))).toBeNull();
    });

  it("makes one read with the given time limit", async () => {
    const transport = vi.fn(emptyXPostTransport);
    await check(transport);
    expect(transport).toHaveBeenCalledExactlyOnceWith(url, { timeoutMs: 1_000 });
  });
});
