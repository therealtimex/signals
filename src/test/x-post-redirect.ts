import {
  createPublicSnowballSourceTransport,
  type PublicSourceTransport,
} from "@/lib/workflows/snowball-sources/public-fetch";
import { htmlResponse } from "@/test/x-post-pages";

// Not in x-post-pages.ts: some tests load that file while they mock the reader imported here.
/** The real reader, with every address answered here: a redirect to `to`, which answers `status`. */
export function redirectTransport(to: string, status: number, body = ""): PublicSourceTransport {
  return createPublicSnowballSourceTransport({
    requestPinned: async (url) => ({
      ...htmlResponse(url, url === to ? body : ""),
      status: url === to ? status : 302,
      bytes: 0,
      ...(url === to ? {} : { location: to }),
    }),
  });
}
