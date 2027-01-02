"use strict";

const { existsSync, readFileSync, unlinkSync, writeFileSync } = require("node:fs");

/** Who holds the job of a LinkedIn repost, as Signals keeps it: a file that only one run can create. */
const runFile = process.env.FAKE_SIGNALS_RUN_FILE;
/** What goes wrong when a run takes the job or gives it back: { take | give_back: "no answer" | "error" | "lost" | "refused" }, or "other run first" for a take. */
const trouble = JSON.parse(process.env.FAKE_SIGNALS_TROUBLE || "{}");

function changeRepostRun({ action, run, adapter }) {
  const refuse = (code) => Response.json({ success: false, code, error: code }, { status: 409 });
  if (trouble[action] === "no answer") throw new Error("connect ECONNREFUSED");
  if (trouble[action] === "error") return Response.json({ success: false }, { status: 500 });
  if (adapter !== "linkedin-quote" || typeof run !== "string" || run.length < 16) return refuse("PUBLISH_SKILL_OUTDATED");
  if (trouble[action] === "refused") return refuse("PUBLISH_JOB_NOT_STARTED");
  if (action === "take") {
    if (trouble.take === "other run first") writeFileSync(runFile, "another run");
    try {
      writeFileSync(runFile, run, { flag: "wx" });
    } catch {
      return refuse("REPOST_MAY_BE_OUT");
    }
  } else {
    if (!existsSync(runFile) || readFileSync(runFile, "utf8") !== run) return refuse("NOT_THIS_RUN");
    unlinkSync(runFile);
  }
  if (trouble[action] === "lost") throw new Error("socket hang up");
  return Response.json({ success: true });
}

global.fetch = async (input, init) => {
  const payload = JSON.parse(readFileSync(process.env.FAKE_SIGNALS_PUBLISH_PAYLOAD_FILE, "utf8"));
  const url = new URL(input);
  if (process.env.FAKE_SIGNALS_REQUESTS_FILE) {
    const { appendFileSync } = require("node:fs");
    appendFileSync(
      process.env.FAKE_SIGNALS_REQUESTS_FILE,
      JSON.stringify({ url: String(input), pathname: url.pathname, time: Date.now(), ...(init?.method === "POST" ? { action: JSON.parse(init.body).action } : {}) }) + "\n"
    );
  }
  if (url.pathname === "/api/platforms/x/replies") {
    const body = JSON.parse(init.body);
    if (body.action === "begin" && body.browserHandle === "@smokeuser" && body.approval?.text === payload.text &&
        body.text === payload.text && body.contentItemId === "reply_fixture" &&
        body.targetId === "tgt_test_x" && body.targetId === body.approval.targetId &&
        body.tweetId === body.approval.tweetId && /^\d+$/.test(body.tweetId) &&
        body.sourcePostUrl === "https://x.com/JaeHokes/status/" + body.tweetId) {
      return Response.json({ contentItemId: "reply_fixture", attemptId: "attempt_fixture" });
    }
    if (body.attemptId !== "attempt_fixture") return Response.json({}, { status: 409 });
    if (body.action === "reject" && body.contentItemId === "reply_fixture") return Response.json({ released: true });
    if (body.action === "confirm" && body.contentItemId === "reply_fixture" && typeof body.platformPostId === "string" && /^\d+$/.test(body.platformPostId) && body.platformPostId !== payload.tweetId) {
      return Response.json({ engagementId: "engagement_fixture" });
    }
    return Response.json({ error: "Invalid reply callback" }, { status: 400 });
  }
  const flatPaths = Array.isArray(payload.mediaPaths) ? payload.mediaPaths.flat(Infinity) : [];
  const mediaAssetIds = flatPaths.map((_, index) => `asset_${index}`);
  if (url.pathname === `/api/content/publish-jobs/${payload.jobId}`) {
    if (init?.method === "POST") return changeRepostRun(JSON.parse(init.body));
    if (payload.kind === "quote" && /linkedin/.test(payload.sourcePostUrl) && url.searchParams.get("adapter") !== "linkedin-quote") {
      return Response.json({ success: false, code: "PUBLISH_SKILL_OUTDATED" }, { status: 409 });
    }
    return Response.json({
      success: true,
      job: {
        id: payload.jobId,
        contentItemId: payload.contentItemId,
        status: "publishing",
        payload: {
          kind: payload.kind ?? "original",
          text: payload.text,
          threadTexts: payload.threadTexts,
          sourcePostUrl: payload.sourcePostUrl,
          sourcePostId: payload.sourcePostId,
          sourcePost: payload.sourcePost,
          platforms: ["x", "facebook", "linkedin"],
          mediaAssetIds,
        },
        targets: [{
          platform: "x",
          targetId: payload.targetId,
          expectedHandle: payload.expectedHandle,
          status: "publishing",
        }, {
          platform: "facebook",
          targetId: payload.targetId,
          expectedHandle: payload.expectedHandle,
          status: "publishing",
        }, {
          platform: "linkedin",
          targetId: payload.targetId,
          expectedHandle: payload.expectedHandle,
          status: "publishing",
          ...(runFile && existsSync(runFile) ? { repostRun: { id: "hash", takenAt: 1 } } : {}),
        }],
      },
    });
  }
  if (url.pathname === `/api/content/${payload.contentItemId}`) {
    return Response.json({
      item: {
        id: payload.contentItemId,
        status: "publishing",
        platformTarget: "x,facebook,linkedin",
      },
    });
  }
  if (url.pathname === "/api/media") {
    const assets = flatPaths.map((filePath, index) => {
      const filename = String(filePath).split("/").pop() || `media_${index}`;
      return {
        id: mediaAssetIds[index] || `asset_${index}`,
        filename,
        storagePath: filename,
      };
    });
    return Response.json({ assets });
  }
  return Response.json({ error: "Unexpected fake Signals request" }, { status: 404 });
};
