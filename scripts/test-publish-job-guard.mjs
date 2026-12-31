#!/usr/bin/env node
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "./lib/child-with-limit.mjs";

const require = createRequire(import.meta.url);
const { askForRepostJob, verifyPublishJob } = require("../.claude/skills/signals-publish/scripts/publish-job-guard.cjs");

const baseUrl = "http://127.0.0.1:3010";
const payload = {
  jobId: "job-1",
  contentItemId: "item-1",
  targetId: "target-1",
  expectedHandle: "@author",
  text: "Research update",
  mediaPaths: [["/tmp/chart.jpg"]],
};
const job = {
  id: payload.jobId,
  contentItemId: payload.contentItemId,
  status: "publishing",
  payload: {
    text: payload.text,
    platforms: ["x"],
    mediaAssetIds: ["chart-1"],
  },
  targets: [{ platform: "x", targetId: payload.targetId, expectedHandle: payload.expectedHandle, status: "publishing" }],
};
const item = { id: payload.contentItemId, status: "publishing", platformTarget: "x" };

const defaultAssets = [{ id: "chart-1", filename: "chart.jpg", storagePath: "chart.jpg" }];

function fakeFetch({ jobValue = job, jobError, itemValue = item, assets = defaultAssets } = {}) {
  return async (input) => {
    const url = new URL(input);
    const path = url.pathname;
    if (path === `/api/content/publish-jobs/${payload.jobId}`) {
      if (jobError) return new Response(jobError, { status: 409 });
      return Response.json({ success: Boolean(jobValue), job: jobValue }, { status: jobValue ? 200 : 404 });
    }
    if (path === `/api/content/${payload.contentItemId}`) {
      return Response.json({ item: itemValue }, { status: itemValue ? 200 : 404 });
    }
    if (path === "/api/media") {
      assert.equal(
        url.searchParams.get("contentItemId"),
        payload.contentItemId,
        "/api/media query must include contentItemId"
      );
      return Response.json({ assets });
    }
    throw new Error(`Unexpected URL: ${input}`);
  };
}

async function rejects(message, changes = {}) {
  await assert.rejects(
    verifyPublishJob({ payload: { ...payload, ...changes.payload }, platform: "x", baseUrl, fetchImpl: fakeFetch(changes) }),
    (error) => error?.message?.includes(message)
  );
}

assert.deepEqual(
  await verifyPublishJob({ payload, platform: "x", baseUrl, fetchImpl: fakeFetch() }),
  { jobId: "job-1", contentItemId: "item-1", targetId: "target-1" }
);
await rejects("jobId and payload.contentItemId", { payload: { jobId: undefined } });
await rejects("Signals returned HTTP 404", { jobValue: null });
await rejects("Signals returned HTTP 404", { itemValue: null });
await rejects("Signals returned HTTP 409: Update the skill.", { jobError: '{"success":false,"error":"Update the skill."}' });
for (const jobError of ["not JSON", "null", '{"error":[{"message":"x"}]}', '{"error":""}']) {
  await assert.rejects(
    verifyPublishJob({ payload, platform: "x", baseUrl, fetchImpl: fakeFetch({ jobError }) }),
    (error) => error?.message === "Signals publish preflight: Signals returned HTTP 409"
  );
}
await rejects("browser payload differs from the queued post text", { payload: { text: "Changed text" } });
await rejects("browser payload differs from the queued source post", { payload: { sourcePostUrl: "https://x.com/a/status/1" } });
const sourcePost = { author: "Alex Example", opening: "Most teams" };
const approvedJob = { ...job, payload: { ...job.payload, sourcePost } };
for (const other of [undefined, { ...sourcePost, author: "Kim" }, { ...sourcePost, opening: "Most" }]) {
  await rejects("approved author and first words", { jobValue: approvedJob, payload: { sourcePost: other } });
}
await rejects("approved author and first words", { payload: { sourcePost } });
await rejects("browser payload omits queued media", { payload: { mediaPaths: [] } });
await rejects("queued media is not attached", { assets: [] });
await rejects("browser payload media does not match the attached Content asset", {
  payload: { mediaPaths: [["/tmp/untracked-other.jpg"]] },
});
await rejects("requested platform target is not actively publishing", { payload: { targetId: "another-target" } });
for (const expectedHandle of [undefined, "@another"]) await rejects("queued account identity", { payload: { expectedHandle } });
await rejects("job is not actively publishing", { jobValue: { ...job, status: "completed" } });
await rejects("Content item is not publishing", { itemValue: { ...item, status: "draft" } });
await assert.rejects(
  verifyPublishJob({ payload, platform: "x", baseUrl: "https://example.com", fetchImpl: fakeFetch() }),
  (error) => error?.message?.includes("local HTTP origin")
);

// Repost jobs with empty or omitted text must pass preflight
const repostJob = {
  ...job,
  payload: {
    ...job.payload,
    kind: "repost",
    text: "",
    sourcePostUrl: "https://x.com/author/status/123",
    mediaAssetIds: [],
  },
};
const repostPayload = {
  ...payload,
  kind: "repost",
  text: undefined,
  sourcePostUrl: "https://x.com/author/status/123",
  mediaPaths: [],
};
assert.deepEqual(
  await verifyPublishJob({
    payload: repostPayload,
    platform: "x",
    baseUrl,
    fetchImpl: fakeFetch({ jobValue: repostJob }),
  }),
  { jobId: "job-1", contentItemId: "item-1", targetId: "target-1" }
);

// A LinkedIn repost: the skill names what it can do, and a job that a run has taken is never repeated.
const linkedInItem = { ...item, platformTarget: "linkedin" };
const quotePayload = { ...payload, kind: "quote", mediaPaths: [], sourcePostUrl: "https://www.linkedin.com/feed/update/urn:li:activity:7300000000000000001/", sourcePost };
const quoteTarget = { ...job.targets[0], platform: "linkedin" };
const quoteJob = (target = {}, over = {}) => ({
  ...job, ...over, targets: [{ ...quoteTarget, ...target }],
  payload: { ...job.payload, kind: "quote", platforms: ["linkedin"], mediaAssetIds: [], sourcePostUrl: quotePayload.sourcePostUrl, sourcePost },
});
async function checkQuote(jobValue) {
  const asked = [];
  const answer = fakeFetch({ jobValue, itemValue: linkedInItem });
  const fetchImpl = (input, init) => (asked.push(String(input)), answer(input, init));
  try {
    return { asked, ...(await verifyPublishJob({ payload: quotePayload, platform: "linkedin", baseUrl, fetchImpl })) };
  } catch (error) {
    return { asked, error };
  }
}
const free = await checkQuote(quoteJob());
assert.equal(free.jobId, "job-1");
assert.equal(free.asked[0], `${baseUrl}/api/content/publish-jobs/job-1?adapter=linkedin-quote`);
assert.match((await checkQuote(quoteJob({ expectedHandle: "/in/another" }))).error.message, /queued account identity/);
const repostRun = { id: "hash", takenAt: 1 };
for (const taken of [
  quoteJob({ repostRun }), quoteJob({ repostRun }, { stale: true }), quoteJob({ repostRun, status: "failed" }, { status: "failed" }),
]) {
  const { error } = await checkQuote(taken);
  assert.deepEqual([error?.errorCode, error?.isTaken], ["verify_uncertain", true]);
}
const { error: published } = await checkQuote(quoteJob({ repostRun, status: "published" }, { status: "completed" }));
assert.match(published.message, /not actively publishing/);

const asked = [];
const answering = (response) => async (url, init) => {
  asked.push([url, init.method, JSON.parse(init.body)]);
  return response();
};
const ask = (response) => askForRepostJob("take", { payload: quotePayload, run: "run-1", baseUrl, fetchImpl: answering(response) });
assert.deepEqual(await ask(() => Response.json({ success: true })), { answer: "done" });
assert.deepEqual(asked, [[
  `${baseUrl}/api/content/publish-jobs/job-1`, "POST",
  { action: "take", run: "run-1", adapter: "linkedin-quote", targetId: "target-1" },
]]);
assert.equal((await ask(() => Response.json({ success: false, code: "REPOST_MAY_BE_OUT" }, { status: 409 }))).answer, "refused");
for (const unclear of [
  () => Response.json({ success: true }, { status: 500 }), () => Response.json({}), () => new Response("not JSON"), () => new Response("", { status: 405 }),
  () => { throw new Error("offline"); },
]) assert.equal((await ask(unclear)).answer, null);
await assert.rejects(
  askForRepostJob("take", { payload: quotePayload, run: "run-1", baseUrl: "https://example.com", fetchImpl: answering(() => Response.json({ success: true })) }),
  (error) => error?.message?.includes("local HTTP origin")
);

const workDir = mkdtempSync(join(tmpdir(), "signals-publish-guard-test-"));
try {
  const payloadPath = join(workDir, "untracked-post.json");
  const browserStatePath = join(workDir, "browser-state.json");
  writeFileSync(payloadPath, JSON.stringify({ text: "Untracked post" }));
  for (const platform of ["x", "facebook", "linkedin"]) {
    const script = join(import.meta.dirname, "..", ".claude", "skills", "signals-publish", "scripts", `${platform}-publish.cjs`);
    const result = spawnSync(process.execPath, [script, "--port", "9222", "--payload", payloadPath], {
      encoding: "utf8",
      env: {
        ...process.env,
        AGENT_BROWSER_BIN: process.execPath,
        AGENT_BROWSER_BIN_ARGS: join(import.meta.dirname, "fixtures", "fake-agent-browser.cjs"),
        FAKE_AB_STATE_FILE: browserStatePath,
        SIGNALS_BASE_URL: baseUrl,
      },
    });
    assert.equal(result.status, 1, `${platform} must reject an untracked live post`);
    assert.match(result.stdout, /Signals publish preflight: payload\.jobId and payload\.contentItemId are required/);
    assert.equal(existsSync(browserStatePath), false, `${platform} must not touch the browser`);
  }
} finally {
  rmSync(workDir, { recursive: true, force: true });
}

console.log("publish-job guard: OK");
