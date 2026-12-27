import { request } from "node:http";

export function smokeBaseUrl(): string {
  const baseURL = process.env.SMOKE_BASE_URL;
  if (!baseURL) {
    throw new Error("SMOKE_BASE_URL is not set");
  }
  return baseURL.replace(/\/$/, "");
}

export async function smokeFetch(path: string, init?: RequestInit): Promise<Response> {
  const url = `${smokeBaseUrl()}${path.startsWith("/") ? path : `/${path}`}`;
  return fetch(url, init);
}

export async function smokeJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await smokeFetch(path, init);
  return response.json() as Promise<T>;
}

export type RawReply = { status: number; text: string };

/** `fetch` refuses to send Host, Origin and Sec-Fetch-Site as given, so use the raw client. */
export function rawRequest(
  url: URL,
  { method = "GET", headers = {}, body }: { method?: string; headers?: Record<string, string>; body?: string | Buffer } = {},
): Promise<RawReply> {
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method,
        headers: { ...(body ? { "content-length": String(Buffer.byteLength(body)) } : {}), ...headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString() }));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}
