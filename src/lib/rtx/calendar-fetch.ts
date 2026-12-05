import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { trustedCalendarOrigin } from "./calendar-origin";

/** Dedicated transport: never inherit fetch's environment proxy or follow redirects. */
export const calendarFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  if (!trustedCalendarOrigin(url.origin)) throw new Error("Invalid Calendar origin");
  if (init?.body != null && typeof init.body !== "string") throw new Error("Invalid Calendar body");
  return new Promise<Response>((resolve, reject) => {
    const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
      method: init?.method ?? "GET",
      headers: Object.fromEntries(new Headers(init?.headers)),
      signal: init?.signal ?? undefined,
      // Explicitly bypass environment proxy support in Node 24, including
      // NODE_USE_ENV_PROXY. TLS still verifies the original server name.
      agent: false,
      ...(url.hostname === "localhost" ? {
        // Node asks for every address (options.all) when autoSelectFamily is on,
        // its default since Node 20; answer in the shape each mode expects.
        lookup: (_hostname, options, callback) => options.all
          ? (callback as (error: null, addresses: Array<{ address: string; family: number }>) => void)(null, [{ address: "127.0.0.1", family: 4 }])
          : callback(null, "127.0.0.1", 4),
      } : {}),
    }, (response) => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      response.on("error", reject);
      response.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 65_536) {
          response.destroy(new Error("Calendar response exceeded 64 KiB"));
          return;
        }
        chunks.push(chunk);
      });
      // The result carries the status and body only: Calendar callers read
      // nothing else, and upstream headers (for example a redirect's location)
      // are deliberately not passed on.
      response.on("end", () => {
        const status = response.statusCode ?? 503;
        try {
          resolve(new Response([204, 205, 304].includes(status) ? null : Buffer.concat(chunks), { status }));
        } catch {
          reject(new Error("Invalid Calendar response"));
        }
      });
    });
    request.on("error", reject);
    request.end(init?.body);
  });
};
