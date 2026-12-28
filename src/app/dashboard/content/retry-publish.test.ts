// @vitest-environment happy-dom
// The list, its hook, the routes and the database are real; RealTimeX is a stand-in and nothing leaves the process.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as listJobs } from "@/app/api/content/publish-jobs/route";
import { POST as markFailed } from "@/app/api/content/publish-jobs/[id]/fail/route";
import { POST as retryJob } from "@/app/api/content/publish-jobs/[id]/retry/route";
import { POST as sendToAgent } from "@/app/api/content/send-to-agent/route";
import { ContentListClient } from "@/app/dashboard/content/content-list-client";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { db } from "@/lib/db/client";
import { createContentItem, getContentItem, updateContentItem } from "@/lib/db/queries/content";
import { createPublishJob, listPublishJobsForContentItem, markPublishJobLaunchFailed } from "@/lib/db/queries/publish-jobs";
import { publishJobs } from "@/lib/db/schema";
import type { ContentItemWithPost } from "@/lib/db/types";
import type { PublishJobKind, PublishJobTarget } from "@/lib/publish/types";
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
/** What "Mark failed" meets instead of the real route. */
let markAnswer: (() => Response) | null = null;
/** What reading the jobs meets instead of the real route. */
let readAnswer: (() => Response) | null = null;

async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input instanceof Request ? input.url : input);
  if (url.startsWith("/api/content/publish-jobs?")) return readAnswer?.() ?? listJobs(new Request(APP + url));
  const retried = /^\/api\/content\/publish-jobs\/([^/]+)\/retry$/.exec(url);
  if (retryAnswer && (retried || url === "/api/content/send-to-agent")) return retryAnswer();
  const failed = /^\/api\/content\/publish-jobs\/([^/]+)\/fail$/.exec(url);
  if (failed && markAnswer) return markAnswer();
  if (failed) return markFailed(new Request(APP + url, init), { params: Promise.resolve({ id: failed[1] }) });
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
  let storageDir: string;
  let root: Root;

  beforeEach(() => {
    resetCoreTables();
    retryAnswer = null;
    agentTakesJob = true;
    readAnswer = null;
    markAnswer = null;
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    storageDir = mkdtempSync(join(tmpdir(), "signals-retry-list-tests-"));
    vi.stubEnv("STORAGE_DIR", storageDir);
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
    rmSync(storageDir, { recursive: true, force: true });
  });

  async function show(...itemIds: string[]) {
    const content = itemIds.map((id) => ({ ...getContentItem(id)!, post: null }) as unknown as ContentItemWithPost);
    await act(async () => {
      root.render(createElement(ContentListClient, { content, total: content.length, page: 1, pageSize: 25 }));
    });
  }

  const alertShown = () => container.querySelector('tbody [role="alert"]');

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
      const found = alertShown()?.textContent;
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
    await vi.waitFor(async () => {
      await act(async () => {});
      expect([...container.querySelectorAll("button")].map(({ textContent }) => textContent)).toContain("Open thread");
    }, 5_000);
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
    expect(problem).toContain("RealTimeX didn't confirm that an agent took this post");
    expect(problem).not.toContain("Agent service is down");
    expect(problem).toContain("press Retry again");
    expect(getContentItem(itemId)?.status).toBe("failed");

    agentTakesJob = true;
    await show(itemId);
    await pressRetry();
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(getContentItem(itemId)?.status).toBe("queued");
    }, 5_000);
    expect(alertShown()).toBeNull();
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
    expect(await problemShown()).toContain("RealTimeX didn't confirm that an agent took this post");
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

  it("shows a message only in its own row, and only for the attempt that it is about", async () => {
    const [one, two] = [await failedJob("post", { text: "One" }), await failedJob("post", { text: "Two" })];
    await show(one.itemId, two.itemId);
    retryAnswer = () => Response.json({ success: false, errorCode: "launch_failed" }, { status: 502 });
    await pressRetry();
    await problemShown();
    const rows = [...container.querySelectorAll("tbody tr")];
    expect(rows.map((row) => row.querySelectorAll('[role="alert"]').length)).toEqual([1, 0]);

    // The post was sent another way since, and failed again.
    updateContentItem(one.itemId, { status: "published" });
    await show(one.itemId, two.itemId);
    expect(alertShown()).toBeNull();
    const later = createPublishJob({
      contentItemId: one.itemId, platforms: ["x"],
      payload: { kind: "original", text: "One", mediaAssetIds: [], platforms: ["x"], composedAt: 20 },
    });
    markPublishJobLaunchFailed(later.id, "No", "launch_failed");
    updateContentItem(one.itemId, { status: "failed" });
    await show(one.itemId, two.itemId);
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(container.querySelectorAll('[data-action="Retry"]')).toHaveLength(2);
      expect(alertShown()).toBeNull();
    }, 5_000);
  });

  it("names Mark failed on a job that hangs, and then sends the post again", async () => {
    const { itemId, jobId } = await failedJob("post", { text: "Hello" });
    db.update(publishJobs).set({ status: "publishing", updatedAt: 100, targets: JSON.stringify([{ platform: "x", status: "publishing" }]) })
      .where(eq(publishJobs.id, jobId)).run();
    await show(itemId);
    await pressRetry();
    expect(await problemShown()).toContain("choose Mark failed");
    await act(async () => container.querySelector<HTMLButtonElement>('[data-action="Mark failed"]')!.click());
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(alertShown()).toBeNull();
      expect(listPublishJobsForContentItem(itemId)[0].status).toBe("failed");
    }, 5_000);
    await pressRetry();
    await vi.waitFor(() => expect(getContentItem(itemId)?.status).toBe("queued"), 5_000);
  });

  describe("Mark failed (#832)", () => {
    const button = () => container.querySelector<HTMLButtonElement>('[data-action="Mark failed"]');
    const hang = (jobId: string) => db.update(publishJobs)
      .set({ status: "publishing", updatedAt: 100, targets: JSON.stringify([{ platform: "x", status: "publishing" }]) })
      .where(eq(publishJobs.id, jobId)).run();

    async function pressMarkFailed() {
      const found = await vi.waitFor(async () => {
        await act(async () => {});
        const entry = button();
        if (!entry) throw new Error("no Mark failed entry");
        return entry;
      }, 5_000);
      await act(async () => found.click());
    }

    it("ends an earlier attempt that hangs, and then the last one is sent again", async () => {
      const { itemId, jobId: first } = await failedJob("post", { text: "Hello" });
      const { id: last } = createPublishJob({
        contentItemId: itemId, platforms: ["x"],
        payload: { kind: "original", text: "Hello", mediaAssetIds: [], platforms: ["x"], composedAt: 20 },
      });
      markPublishJobLaunchFailed(last, "No", "launch_failed");
      hang(first);
      await show(itemId);
      await pressRetry();
      expect(await problemShown()).toContain("choose Mark failed");
      await pressMarkFailed();
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(listPublishJobsForContentItem(itemId).map(({ status }) => status)).toEqual(["failed", "failed"]);
        expect(button()).toBeNull();
        expect(alertShown()).toBeNull();
      }, 5_000);
      await pressRetry();
      await vi.waitFor(() => expect(getContentItem(itemId)?.status).toBe("queued"), 5_000);
    });

    it("ends an earlier attempt that hangs, too, when the last one is published", async () => {
      const { itemId, jobId: first } = await failedJob("post", { text: "Hello" });
      const { id: last } = createPublishJob({
        contentItemId: itemId, platforms: ["linkedin"], targets: [{ platform: "linkedin", status: "published" }],
        payload: { kind: "original", text: "Hello", mediaAssetIds: [], platforms: ["linkedin"], composedAt: 20 },
      });
      db.update(publishJobs).set({ status: "completed" }).where(eq(publishJobs.id, last)).run();
      updateContentItem(itemId, { status: "published" });
      hang(first);
      await show(itemId);
      await pressMarkFailed();
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(listPublishJobsForContentItem(itemId).map(({ status }) => status)).toEqual(["completed", "failed"]);
        expect(button()).toBeNull();
      }, 5_000);
      expect(getContentItem(itemId)?.status).toBe("published");
    });

    it("notices when an earlier attempt ends after the last one", async () => {
      const { itemId, jobId: first } = await failedJob("post", { text: "Hello" });
      const { id: last } = createPublishJob({
        contentItemId: itemId, platforms: ["x"],
        payload: { kind: "original", text: "Hello", mediaAssetIds: [], platforms: ["x"], composedAt: 20 },
      });
      markPublishJobLaunchFailed(last, "No", "launch_failed");
      hang(first);
      await show(itemId);
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(button()).not.toBeNull();
      }, 5_000);
      router.refresh.mockClear();
      await invokeAgentTool("complete_publish", { jobId: first, platform: "x", success: false, error: "The page didn't load", errorCode: "timeout" });
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(button()).toBeNull();
        expect(router.refresh).toHaveBeenCalled();
      }, 15_000);
    }, 30_000);

    it("takes its message away when the post is published or has another attempt", async () => {
      const { itemId, jobId } = await failedJob("post", { text: "Hello" });
      hang(jobId);
      markAnswer = () => new Response(null, { status: 500 });
      await show(itemId);
      await pressMarkFailed();
      await problemShown();
      updateContentItem(itemId, { status: "published" });
      await show(itemId);
      expect(alertShown()).toBeNull();
      updateContentItem(itemId, { status: "failed" });
      await show(itemId);
      expect(alertShown()).not.toBeNull();
      const { id: later } = createPublishJob({
        contentItemId: itemId, platforms: ["x"],
        payload: { kind: "original", text: "Hello", mediaAssetIds: [], platforms: ["x"], composedAt: 20 },
      });
      markPublishJobLaunchFailed(later, "No", "launch_failed");
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(alertShown()).toBeNull();
      }, 15_000);
    }, 30_000);

    it("isn't offered on a failed post whose attempts have all ended", async () => {
      const { itemId } = await failedJob("post", { text: "Hello" });
      await show(itemId);
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(container.querySelector('[data-action="Retry"]')).not.toBeNull();
      }, 5_000);
      expect(button()).toBeNull();
    });

    it("says why when the attempt has ended or has news since the page was read", async () => {
      const { itemId, jobId } = await failedJob("post", { text: "Hello" });
      for (const [status, reason] of [["publishing", "had news in the last 30 minutes"], ["completed", "has ended already"]] as const) {
        hang(jobId);
        await act(async () => root.render(null));
        await show(itemId);
        await vi.waitFor(async () => {
          await act(async () => {});
          expect(button()).not.toBeNull();
        }, 5_000);
        db.update(publishJobs).set({ status, updatedAt: Math.floor(Date.now() / 1000) }).where(eq(publishJobs.id, jobId)).run();
        await pressMarkFailed();
        expect(await problemShown()).toContain(reason);
        expect(button()).toBeNull();
      }
    });

    it.each([
      ["a server error", () => new Response(null, { status: 500 }), "Signals couldn't mark this attempt as failed"],
      ["no connection", () => { throw new TypeError("Failed to fetch"); }, "Signals didn't answer"],
    ])("says so when it meets %s", async (_name, answer, expected) => {
      const { itemId, jobId } = await failedJob("post", { text: "Hello" });
      hang(jobId);
      markAnswer = answer;
      await show(itemId);
      await pressMarkFailed();
      expect(await problemShown()).toContain(expected);
      expect(button()).not.toBeNull();
    });
  });

  it("offers Edit and names the published post when a report ended the attempt of an edited text (#832)", async () => {
    const { itemId, jobId } = await failedJob("post", { text: "Hello" });
    updateContentItem(itemId, { status: "draft", body: "Edited" });
    await sendToAgent(new Request(`${APP}/api/content/send-to-agent`, {
      method: "POST", body: JSON.stringify({ contentItemId: itemId, platforms: ["x"], text: "Edited" }),
    }));
    await invokeAgentTool("complete_publish", { jobId, platform: "x", success: true, handle: "@me", platformPostId: "123" });
    await show(itemId);
    const link = await vi.waitFor(async () => {
      await act(async () => {});
      const found = container.querySelector<HTMLAnchorElement>("tbody a");
      if (!found) throw new Error("no link in the list");
      return found;
    }, 5_000);
    expect(link.href).toBe("https://x.com/i/status/123");
    expect(container.querySelector("tbody")!.textContent).toContain("An agent reported this post as published with another text or other media.");
    expect(container.querySelector('[data-action="Retry"]')).toBeNull();
    expect(container.querySelector('[data-action="Edit"]')).not.toBeNull();
    expect(container.querySelector("tbody")!.textContent).toContain("choose Edit");

    updateContentItem(itemId, { status: "approved" });
    await show(itemId);
    expect(container.querySelector('[data-action="Edit"]')).toBeNull();
    expect(container.querySelector("tbody")!.textContent).toContain("To send what it has now, ask your agent.");
  });

  it("says of the same text only that it is published, when a replaced attempt reported it (#832)", async () => {
    const { itemId, jobId } = await failedJob("post", { text: "Hello" });
    db.update(publishJobs).set({ status: "superseded" }).where(eq(publishJobs.id, jobId)).run();
    await sendToAgent(new Request(`${APP}/api/content/send-to-agent`, {
      method: "POST", body: JSON.stringify({ contentItemId: itemId, platforms: ["x"], text: "Hello" }),
    }));
    await invokeAgentTool("complete_publish", { jobId, platform: "x", success: true, handle: "@me", platformPostId: "123" });
    await show(itemId);
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(container.querySelector<HTMLAnchorElement>("tbody a")?.href).toBe("https://x.com/i/status/123");
    }, 5_000);
    const text = container.querySelector("tbody")!.textContent;
    expect(text).toContain("An agent reported this post as published, so Retry doesn't send it.");
    expect(text).not.toContain("another text");
    expect(container.querySelector('[data-action="Retry"]')).toBeNull();
  });

  describe("a failed post for which a post is recorded (#832)", () => {
    const actions = () => [...container.querySelectorAll<HTMLElement>("tbody [data-action]")].map(({ dataset }) => dataset.action);
    const rowText = () => container.querySelector("tbody")!.textContent!;
    const report = (jobId: string) => invokeAgentTool("complete_publish", { jobId, platform: "x", success: true, handle: "@me", platformPostId: "123" });
    /** Shows the post once its job is read. */
    async function shows(itemId: string, text: string) {
      const content = [getContentItem(itemId)!];
      await act(async () => {
        root.render(createElement(ContentListClient, { content, total: 1, page: 1, pageSize: 25 }));
      });
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(rowText()).toContain(text);
      }, 5_000);
      expect(getContentItem(itemId)?.status).toBe("failed");
      expect(actions()).not.toContain("Retry");
      expect(container.querySelector<HTMLAnchorElement>("tbody a")?.href).toBe("https://x.com/i/status/123");
    }
    const OTHER = "An agent reported this post as published with another text or other media.";

    it("has Edit and the note when its text was changed since", async () => {
      const { itemId, jobId } = await failedJob("post", { text: "Hello" });
      updateContentItem(itemId, { body: "Changed" });
      await report(jobId);
      await shows(itemId, `${OTHER} To send what it has now, choose Edit`);
      expect(actions()).toContain("Edit");
    });

    it("has Edit and the note when the attempt with the changed text had failed by itself", async () => {
      const { itemId, jobId: first } = await failedJob("post", { text: "Hello" });
      updateContentItem(itemId, { status: "draft", body: "Edited" });
      const second = await sendToAgent(new Request(`${APP}/api/content/send-to-agent`, {
        method: "POST", body: JSON.stringify({ contentItemId: itemId, platforms: ["x"], text: "Edited" }),
      }));
      const { jobId } = await second.json();
      await invokeAgentTool("complete_publish", { jobId, platform: "x", success: false, error: "The page didn't load", errorCode: "timeout" });
      await report(first);
      await shows(itemId, `${OTHER} To send what it has now, choose Edit`);
      expect(actions()).toContain("Edit");
    });

    it("doesn't speak of another text when a replaced attempt had the same", async () => {
      const { itemId, jobId: first } = await failedJob("post", { text: "Hello" });
      db.update(publishJobs).set({ status: "superseded" }).where(eq(publishJobs.id, first)).run();
      const later = createPublishJob({
        contentItemId: itemId, platforms: ["x"], targets: [{ platform: "x", status: "failed", errorCode: "timeout" }],
        payload: { kind: "original", text: "Hello", mediaAssetIds: [], platforms: ["x"], composedAt: 20 },
      });
      db.update(publishJobs).set({ status: "failed" }).where(eq(publishJobs.id, later.id)).run();
      await report(first);
      await show(itemId);
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(rowText()).toContain("An agent reported this post as published, so Retry doesn't send it.");
      }, 5_000);
      expect(rowText()).not.toContain("another text");
      expect(actions()).not.toContain("Retry");
    });

    it("names the agent on a quote, which the editor would send as an ordinary post", async () => {
      const { itemId, jobId } = await failedJob("post", { text: "Worth reading", kind: "quote", sourcePostUrl: SOURCE });
      updateContentItem(itemId, { body: "Changed" });
      await report(jobId);
      await shows(itemId, `${OTHER} To send what it has now, ask your agent.`);
      expect(actions()).not.toContain("Edit");
    });
  });

  describe("on a failed post of the writing workflow", () => {
    const ADVICE = "This post comes from the writing workflow.";
    const MAY_BE_OUT = "Look at the profile first: the post may already be out.";

    /** The text of its row, once its job is read. */
    async function rowText(
      target: Partial<PublishJobTarget>, status: "failed" | "draft" = "failed", kind: PublishJobKind = "original",
      earlier?: PublishJobTarget,
    ): Promise<string> {
      const { id: itemId } = createContentItem({
        body: "Hello", contentType: "post", platformTarget: "linkedin", status, origin: "authored",
        platformData: JSON.stringify({ writing: { schemaVersion: 1 } }),
      });
      if (earlier) {
        createPublishJob({
          contentItemId: itemId, platforms: [earlier.platform], targets: [earlier],
          payload: { kind, text: "Hello", mediaAssetIds: [], platforms: [earlier.platform], composedAt: 5 },
        });
      }
      const { id: jobId } = createPublishJob({
        contentItemId: itemId, platforms: ["linkedin"], targets: [{ platform: "linkedin", status: "failed", ...target }],
        payload: { kind, text: "Hello", mediaAssetIds: [], platforms: ["linkedin"], composedAt: 10 },
      });
      markPublishJobLaunchFailed(jobId, "No", "launch_failed");
      db.update(publishJobs).set({ rtxWorkspaceSlug: "signals", rtxThreadSlug: "publish-thread" }).where(eq(publishJobs.id, jobId)).run();
      await show(itemId);
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(container.querySelector('[data-action="Open thread"]')).not.toBeNull();
      }, 5_000);
      expect(container.querySelector('[data-action="Retry"]')).toBeNull();
      expect(alertShown()).toBeNull();
      return container.querySelector("tbody")!.textContent!;
    }

    it("names the agent instead of offering Retry", async () => {
      const text = await rowText({ errorCode: "session_expired" });
      expect(text).toContain(ADVICE);
      expect(text).not.toContain(MAY_BE_OUT);
    });

    it.each(["unknown", "timeout", "verify_uncertain"])("says first that the post may be out when the outcome is %s", async (errorCode) => {
      expect(await rowText({ errorCode })).toContain(`${MAY_BE_OUT} ${ADVICE}`);
    });

    it("says of a LinkedIn repost that may be out what the publish thread says, and nothing else", async () => {
      const text = await rowText({ errorCode: "unknown", repostRun: { id: "run", takenAt: 10 } }, "failed", "quote");
      expect(text).toContain("Not confirmed");
      expect(text).toContain("This repost may be out, so Signals doesn't send it again.");
      expect(text).not.toContain(ADVICE);
      expect(text).not.toContain(MAY_BE_OUT);
    });

    it.each(["unknown", "timeout", "verify_uncertain"])("names the agent alone on a LinkedIn repost that no run holds, also after %s", async (errorCode) => {
      const text = await rowText({ errorCode }, "failed", "quote");
      expect(text).toContain(ADVICE);
      expect(text).not.toMatch(/may (already )?be out/);
    });

    it("says when an agent reported it as published", async () => {
      const text = await rowText({ status: "published" });
      expect(text).toContain("An agent reported this post as published");
      expect(text).not.toContain(ADVICE);
    });

    it("says so, too, when that was on an earlier attempt for the same profile, and not for another one", async () => {
      const earlier = { platform: "linkedin", targetId: "one", status: "published" } as const;
      expect(await rowText({ targetId: "one" }, "failed", "original", earlier)).toContain("An agent reported this post as published");
      const other = await rowText({ targetId: "two" }, "failed", "original", earlier);
      expect(other).toContain(ADVICE);
      expect(other).not.toContain("An agent reported this post as published");
    });

    it("says nothing on a draft", async () => {
      expect(await rowText({ errorCode: "unknown" }, "draft")).not.toMatch(/writing workflow|may (already )?be out/);
    });
  });

  it.each([
    ["refused with a reason", () => Response.json({ success: false, error: "Publish job not found", errorCode: "not_found" }, { status: 404 }), "Signals can't find this post or its last attempt any more. Reload the page"],
    ["a server error", () => Response.json({ success: false, error: "disk is full" }, { status: 500 }), "Signals couldn't send this post again. Reload the page"],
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
