// @vitest-environment happy-dom
// The list, its hook, the routes and the database are real; RealTimeX is a stand-in and nothing leaves the process.

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as listJobs } from "@/app/api/content/publish-jobs/route";
import { POST as retryJob } from "@/app/api/content/publish-jobs/[id]/retry/route";
import { POST as sendToAgent } from "@/app/api/content/send-to-agent/route";
import { ContentListClient } from "@/app/dashboard/content/content-list-client";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { db } from "@/lib/db/client";
import { createContentItem, getContentItem, updateContentItem } from "@/lib/db/queries/content";
import { listPublishJobsForContentItem } from "@/lib/db/queries/publish-jobs";
import { publishJobs } from "@/lib/db/schema";
import type { ContentItemWithPost } from "@/lib/db/types";
import { resetCoreTables } from "@/test/db";

const router = { refresh: vi.fn(), push: vi.fn() };
const searchParams = new URLSearchParams();
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  useSearchParams: () => searchParams,
}));
vi.mock("@/components/compose-dialog", () => ({ ComposeDialog: () => null }));
// The menu's own open and close need a layout; its entries and what they do come from the list.
vi.mock("@/components/row-actions-menu", () => ({
  RowActionsMenu: ({ actions }: { actions: { label: string; disabled?: boolean; onSelect: () => void }[] }) =>
    createElement("div", null, actions.map((action) =>
      createElement("button", { key: action.label, "data-action": action.label, "data-disabled": String(Boolean(action.disabled)), onClick: action.onSelect }))),
}));

const SOURCE = "https://x.com/example/status/1234567890";
const APP = "http://127.0.0.1:3000";
/** What the next retry meets instead of the real route. */
let retryAnswer: (() => Response) | null = null;
let agentTakesJob = true;
/** What reading the jobs meets instead of the real route. */
let readAnswer: (() => Response) | null = null;

async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input instanceof Request ? input.url : input);
  if (url.startsWith("/api/content/publish-jobs?")) return readAnswer?.() ?? listJobs(new Request(APP + url));
  const retried = /^\/api\/content\/publish-jobs\/([^/]+)\/retry$/.exec(url);
  if (retryAnswer && (retried || url === "/api/content/send-to-agent")) return retryAnswer();
  if (retried) return retryJob(new Request(APP + url, init), { params: Promise.resolve({ id: retried[1] }) });
  if (url === "/api/content/send-to-agent") return sendToAgent(new Request(APP + url, init));
  if (url.endsWith("/cli/get-workspace/signals")) return Response.json({ workspace: { slug: "signals", id: "ws" } });
  if (url.endsWith("/cli/create-thread/signals")) return Response.json({ thread: { slug: "publish-thread" } });
  if (url.endsWith("/cli/send-message/signals/publish-thread")) {
    return agentTakesJob
      ? Response.json({
          success: true, terminalDispatchAccepted: true, descriptor: { id: "runtime-1" },
          workspaceSlug: "signals", threadSlug: "publish-thread",
        })
      : Response.json({ success: false, error: "Agent service is down" }, { status: 503 });
  }
  return Response.json({ error: `Unexpected request: ${url}` }, { status: 500 });
}

async function failedJob(contentType: "post" | "thread", payload: Record<string, unknown>) {
  const item = createContentItem({
    body: String(payload.text), contentType, platformTarget: "x", status: "approved", origin: "authored",
  });
  const first = await sendToAgent(new Request(`${APP}/api/content/send-to-agent`, {
    method: "POST", body: JSON.stringify({ contentItemId: item.id, platforms: ["x"], ...payload }),
  }));
  const { jobId, ...answer } = await first.json();
  expect(first.status, JSON.stringify(answer)).toBe(202);
  await invokeAgentTool("complete_publish", {
    jobId, platform: "x", success: false, error: "The page didn't load", errorCode: "timeout",
  });
  expect(getContentItem(item.id)?.status).toBe("failed");
  return { itemId: item.id, jobId: jobId as string };
}

describe("Retry in the content list (#823)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    resetCoreTables();
    retryAnswer = null;
    agentTakesJob = true;
    readAnswer = null;
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubEnv("RTX_APP_ID", "app-test");
    vi.stubEnv("RTX_API_BASE_URL", "http://127.0.0.1:3001");
    vi.stubEnv("SIGNALS_RTX_WORKSPACE_SLUG", "signals");
    vi.stubGlobal("fetch", vi.fn(fakeFetch));
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  async function show(itemId: string) {
    const item = { ...getContentItem(itemId)!, post: null } as unknown as ContentItemWithPost;
    await act(async () => {
      root.render(createElement(ContentListClient, { content: [item], total: 1, page: 1, pageSize: 25 }));
    });
  }

  async function pressRetry() {
    const button = await vi.waitFor(async () => {
      await act(async () => {});
      const found = container.querySelector<HTMLButtonElement>('[data-action="Retry"]');
      if (!found) throw new Error("no Retry entry");
      return found;
    }, 20_000);
    await act(async () => button.click());
  }

  async function problemShown(): Promise<string> {
    return vi.waitFor(async () => {
      await act(async () => {});
      const found = container.querySelector('tbody [role="alert"]')?.textContent;
      if (!found) throw new Error("no message in the list");
      return found;
    }, 5_000);
  }

  async function retry(contentType: "post" | "thread", payload: Record<string, unknown>, change?: (itemId: string) => void) {
    const { itemId, jobId } = await failedJob(contentType, payload);
    change?.(itemId);
    await show(itemId);
    await pressRetry();
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(listPublishJobsForContentItem(itemId), "jobs after Retry").toHaveLength(2);
    }, 5_000);
    const jobs = listPublishJobsForContentItem(itemId);
    const { composedAt: _first, ...before } = jobs.find(({ id }) => id === jobId)!.payloadParsed;
    const { composedAt: _second, ...after } = jobs.find(({ id }) => id !== jobId)!.payloadParsed;
    return { before, after };
  }

  it.each([
    ["an ordinary post", "post", { text: "Hello" }, "original"],
    ["a quote", "post", { text: "Worth reading", kind: "quote", sourcePostUrl: SOURCE }, "quote"],
    ["a quote named by its post ID", "post", { text: "Worth reading", kind: "quote", sourcePostId: "1234567890" }, "quote"],
    ["a repost whose draft has a text", "post", { text: "The launch note", kind: "repost", sourcePostUrl: SOURCE }, "repost"],
    ["a repost without a text", "post", { text: "", kind: "repost", sourcePostUrl: SOURCE }, "repost"],
    ["a thread", "thread", { text: "One", threadTexts: ["Two", "Three"] }, "original"],
  ] as const)("sends %s again as it was", async (_name, contentType, payload, kind) => {
    const { before, after } = await retry(contentType, payload);
    expect(after).toEqual(before);
    expect(after).toMatchObject({ ...payload, kind });
  });

  it("sends the failed job's text when the draft was changed after the failure", async () => {
    const { after } = await retry("post", { text: "Hello" }, (itemId) => updateContentItem(itemId, { body: "Changed" }));
    expect(after.text).toBe("Hello");
  });

  it("says so in the list when no agent takes the job, and keeps Retry with the whole job", async () => {
    const quote = { text: "Worth reading", kind: "quote", sourcePostUrl: SOURCE };
    const { itemId } = await failedJob("post", quote);
    await show(itemId);
    agentTakesJob = false;
    await pressRetry();
    const problem = await problemShown();
    expect(problem).toContain("Agent service is down");
    expect(problem).toContain("press Retry again");
    expect(getContentItem(itemId)?.status).toBe("failed");

    agentTakesJob = true;
    await show(itemId);
    await pressRetry();
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(getContentItem(itemId)?.status).toBe("queued");
    }, 5_000);
    expect(container.querySelector('tbody [role="alert"]')).toBeNull();
    const queued = listPublishJobsForContentItem(itemId).find(({ status }) => status === "queued")!;
    expect(queued.payloadParsed).toMatchObject(quote);
  });

  it("offers Retry instead of Edit on a quote that no agent took, and sends the whole job", async () => {
    const quote = { text: "Worth reading", kind: "quote", sourcePostUrl: SOURCE };
    const { id: itemId } = createContentItem({
      body: quote.text, contentType: "post", platformTarget: "x", status: "approved", origin: "authored",
    });
    const send = (payload: object) => sendToAgent(new Request(`${APP}/api/content/send-to-agent`, {
      method: "POST", body: JSON.stringify({ contentItemId: itemId, platforms: ["x"], ...payload }),
    }));
    agentTakesJob = false;
    expect((await send(quote)).status).toBe(503);
    expect(getContentItem(itemId)?.status).toBe("draft");
    await show(itemId);
    await pressRetry();
    expect(container.querySelector('[data-action="Edit"]')).toBeNull();
    expect(await problemShown()).toContain("Agent service is down");
    expect(getContentItem(itemId)?.status).toBe("draft");

    agentTakesJob = true;
    await pressRetry();
    await vi.waitFor(() => expect(getContentItem(itemId)?.status).toBe("queued"), 5_000);
    expect(listPublishJobsForContentItem(itemId).find(({ status }) => status === "queued")?.payloadParsed).toMatchObject(quote);
  });

  it.each([
    ["an error", () => new Response(null, { status: 500 })],
    ["no connection", () => { throw new TypeError("Failed to fetch"); }],
  ])("doesn't open the editor on a quote's draft when reading its job meets %s, and reads it again", async (_name, answer) => {
    const { itemId } = await failedJob("post", { text: "Worth reading", kind: "quote", sourcePostUrl: SOURCE });
    updateContentItem(itemId, { status: "draft" });
    readAnswer = vi.fn(answer);
    await show(itemId);
    await vi.waitFor(() => expect(readAnswer).toHaveBeenCalled());
    await act(async () => {});
    expect(container.querySelector<HTMLButtonElement>('[data-action="Edit"]')?.dataset.disabled).toBe("true");

    readAnswer = null;
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(container.querySelector('[data-action="Retry"]')).not.toBeNull();
    }, 10_000);
    expect(container.querySelector('[data-action="Edit"]')).toBeNull();
  });

  it("keeps Retry on a failed post when a later read of its job fails", async () => {
    const { itemId } = await failedJob("post", { text: "Hello" });
    await show(itemId);
    retryAnswer = () => Response.json({ success: false, error: "disk is full" }, { status: 500 });
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(container.querySelector('[data-action="Retry"]')).not.toBeNull();
    }, 10_000);
    readAnswer = vi.fn(() => new Response(null, { status: 500 }));
    await pressRetry();
    await problemShown();
    await vi.waitFor(() => expect(readAnswer).toHaveBeenCalled());
    await act(async () => {});
    expect(container.querySelector('[data-action="Retry"]')).not.toBeNull();
  });

  it("keeps Edit on a quote's draft whose last job didn't fail", async () => {
    const { itemId, jobId } = await failedJob("post", { text: "Worth reading", kind: "quote", sourcePostUrl: SOURCE });
    updateContentItem(itemId, { status: "draft" });
    db.update(publishJobs).set({ status: "superseded" }).where(eq(publishJobs.id, jobId)).run();
    await show(itemId);
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(container.querySelector<HTMLButtonElement>('[data-action="Edit"]')?.dataset.disabled).toBe("false");
    }, 5_000);
    expect(container.querySelector('[data-action="Retry"]')).toBeNull();
  });

  it("keeps Edit on an ordinary draft that no agent took", async () => {
    const { id: itemId } = createContentItem({
      body: "Hello", contentType: "post", platformTarget: "x", status: "approved", origin: "authored",
    });
    agentTakesJob = false;
    await sendToAgent(new Request(`${APP}/api/content/send-to-agent`, {
      method: "POST", body: JSON.stringify({ contentItemId: itemId, platforms: ["x"], text: "Hello" }),
    }));
    await show(itemId);
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(container.querySelector<HTMLButtonElement>('[data-action="Edit"]')?.dataset.disabled).toBe("false");
    }, 5_000);
    expect(container.querySelector('[data-action="Retry"]')).toBeNull();
  });

  it.each([
    ["refused with a reason", () => Response.json({ success: false, error: "Publish job not found", errorCode: "not_found" }, { status: 404 }), "Publish job not found. Reload the page"],
    ["a server error", () => Response.json({ success: false, error: "disk is full" }, { status: 500 }), "disk is full. Reload the page"],
    ["an answer that isn't from Signals", () => new Response("<html>Bad gateway</html>", { status: 502 }), "Signals couldn't send this post again. Reload the page"],
    ["no connection", () => { throw new TypeError("Failed to fetch"); }, "Signals didn't answer"],
  ])("shows the reason and what to do: %s", async (_name, answer, expected) => {
    const { itemId } = await failedJob("post", { text: "Hello" });
    await show(itemId);
    retryAnswer = answer;
    await pressRetry();
    expect(await problemShown()).toContain(expected);
    expect(listPublishJobsForContentItem(itemId)).toHaveLength(1);
    expect(container.querySelector<HTMLButtonElement>('[data-action="Retry"]')).not.toBeNull();
  });
});
