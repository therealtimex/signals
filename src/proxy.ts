import { NextResponse, type NextRequest } from "next/server";
import { checkRequest } from "@/lib/security/request-guard";

/** Refuse requests other websites make through the user's browser (see request-guard.ts). */
export function proxy(request: NextRequest): NextResponse {
  const refusal = checkRequest({
    method: request.method,
    pathname: request.nextUrl.pathname,
    headers: request.headers,
  });
  if (!refusal) return NextResponse.next();
  return NextResponse.json({ success: false, ...refusal }, { status: 403 });
}

/**
 * Only requests that could be refused come through here. Next.js buffers the whole body of every
 * request a proxy handles and cuts it at `experimental.proxyClientMaxBodySize`, so the ordinary ones
 * (a loopback host, from Signals' own pages or from a program) must skip it: media uploads reach
 * 512 MB. Each condition errs towards running the proxy, which then decides.
 *
 * Next.js reads this statically, so the values have to be literals.
 */
export const config = {
  matcher: [
    // A host other than plain loopback.
    {
      source: "/:path*",
      missing: [
        { type: "header", key: "host", value: "(localhost|127\\.0\\.0\\.1|\\[::1\\])(:\\d+)?" },
      ],
    },
    // Sent by a web page, unless the browser vouches that the page is Signals itself.
    {
      source: "/:path*",
      has: [{ type: "header", key: "origin" }],
      missing: [{ type: "header", key: "sec-fetch-site", value: "same-origin" }],
    },
    {
      source: "/:path*",
      has: [{ type: "header", key: "sec-fetch-site", value: "(cross-site|same-site)" }],
    },
  ],
};
