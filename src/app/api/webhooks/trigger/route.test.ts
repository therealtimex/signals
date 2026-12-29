import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetCoreTables } from "@/test/db";
import { getWorkflowRun, listFurtherTemplateThreads } from "@/lib/db/queries/workflows";
import { createTemplate } from "@/lib/db/queries/workflow-templates";
import { POST } from "./route";
import { NextRequest } from "next/server";
import { postWorkflowCompletionThreadMessage } from "@/lib/rtx/workflow-completion-thread";
import { buildSignedWebhookHeaders } from "@/lib/webhooks/workflow-events";

describe("POST /api/webhooks/trigger", () => {
  beforeEach(() => {
    resetCoreTables();
    delete process.env.SIGNALS_WEBHOOK_SECRET;
    delete process.env.REALTIMEX_WEBHOOK_SECRET;
  });

  it("triggers a Network Snowball run successfully without auth when secret is unset", async () => {
    createTemplate({
      name: "Network Snowball",
      templateType: "prospecting",
      status: "active",
      config: JSON.stringify({ focus: "investors_and_angels" }),
    });

    const body = JSON.stringify({
      templateName: "Network Snowball",
      seedValue: "https://x.com/spectre_intel/status/123",
      focus: "investors_and_angels",
      followOnActions: ["profile_pipeline"],
    });

    const req = new NextRequest("http://localhost:3000/api/webhooks/trigger", {
      method: "POST",
      body,
    });

    const res = await POST(req);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.success).toBe(true);
    expect(data.runId).toBeDefined();
    expect(data.templateName).toBe("Network Snowball");
  });

  describe.each([
    ["at the top", (config: object) => config],
    ["in config", (config: object) => ({ config })],
  ])("a thread that the caller names %s (#556)", (_name, place) => {
    const thread = { rtxWorkspaceSlug: "signals", rtxThreadSlug: "theirs" };
    const trigger = async (config: object) => {
      const template = createTemplate({ name: "Network Snowball", templateType: "prospecting", status: "active" });
      const body = JSON.stringify(place({ seedValue: "a", ...config }));
      const res = await POST(new NextRequest("http://localhost:3000/api/webhooks/trigger", { method: "POST", body }));
      return { templateId: template.id, run: getWorkflowRun((await res.json()).runId)! };
    };

    it("gets the run's completion report", async () => {
      const { run } = await trigger({ ...thread, _replyThread: { workspaceSlug: "other", threadSlug: "unchecked" } });
      const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ success: true })));
      const env = { RTX_APP_ID: "app", RTX_API_BASE_URL: "http://127.0.0.1:3001" };

      await expect(
        postWorkflowCompletionThreadMessage(run, env, fetchImpl as typeof fetch),
      ).resolves.toMatchObject({ posted: true });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(fetchImpl).toHaveBeenCalledWith(
        "http://127.0.0.1:3001/cli/send-message/signals/theirs",
        expect.anything(),
      );
    });

    it("never becomes one of the template's threads", async () => {
      const { templateId } = await trigger(thread);
      expect(listFurtherTemplateThreads(templateId, "signals").size).toBe(0);
    });

    it("isn't taken for one through a record that the caller sends", async () => {
      const { templateId, run } = await trigger({ ...thread, _runThread: { number: 2, claimedAt: 1 } });
      expect(JSON.parse(run.config!)).toMatchObject(thread);
      expect(JSON.parse(run.config!)).not.toHaveProperty("_runThread");
      expect(listFurtherTemplateThreads(templateId, "signals").size).toBe(0);
    });
  });

  it("verifies HMAC signature when secret is configured", async () => {
    process.env.SIGNALS_WEBHOOK_SECRET = "secret-test-key-123";

    createTemplate({
      name: "Network Snowball",
      templateType: "prospecting",
      status: "active",
    });

    const body = JSON.stringify({
      templateName: "Network Snowball",
      seedValue: "https://linkedin.com/posts/xyz",
    });

    // 1. Request with invalid signature
    const badReq = new NextRequest("http://localhost:3000/api/webhooks/trigger", {
      method: "POST",
      headers: { "x-realtimex-signature": "sha256=invalidhex" },
      body,
    });

    const badRes = await POST(badReq);
    expect(badRes.status).toBe(401);

    // 2. Request with valid HMAC signature
    const signedHeaders = buildSignedWebhookHeaders(body, {
      secret: "secret-test-key-123",
    });

    const goodReq = new NextRequest("http://localhost:3000/api/webhooks/trigger", {
      method: "POST",
      headers: signedHeaders,
      body,
    });

    const goodRes = await POST(goodReq);
    expect(goodRes.status).toBe(200);
    const goodData = await goodRes.json();
    expect(goodData.success).toBe(true);
    expect(goodData.runId).toBeDefined();
  });
});
