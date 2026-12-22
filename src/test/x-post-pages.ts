import type { PublicSourceTransport } from "@/lib/workflows/snowball-sources/public-fetch";

/**
 * A page like the one X has sent visitors who aren't signed in since 20 December 2026 (#756). Written
 * by hand from what was observed: HTTP 200, the title "X", no description, no post text and no link.
 */
export const EMPTY_X_PAGE = `<!DOCTYPE html><html dir="ltr" lang="en"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" /><meta property="og:site_name" content="X" />
<title>X</title></head><body><noscript><h1>JavaScript is not available.</h1></noscript>
<div id="react-root"></div><script>window.__INITIAL_STATE__={}</script></body></html>`;

/** A hand-written page like X's up to 16 December 2026, with the post's text in the description. */
export function readableXPage(text = "We just raised our seed round to build Acme."): string {
  const escaped = text.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return `<!DOCTYPE html><html lang="en"><head><title>Acme on X</title>
<meta property="og:title" content="Acme (@acme) on X" /><meta property="og:description" content="${escaped}" />
</head><body><div id="react-root"></div></body></html>`;
}

export function htmlResponse(url: string, body: string) {
  return { url, status: 200, contentType: "text/html; charset=utf-8", body };
}

/** Answers every read like X did while posts were readable. No request leaves the test. */
export const readableXPostTransport: PublicSourceTransport = async (url) =>
  htmlResponse(url, readableXPage());

/** Answers every read like X does now. */
export const emptyXPostTransport: PublicSourceTransport = async (url) =>
  htmlResponse(url, EMPTY_X_PAGE);
