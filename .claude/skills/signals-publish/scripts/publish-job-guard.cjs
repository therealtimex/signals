"use strict";

function fail(message) {
  throw { message: `Signals publish preflight: ${message}`, errorCode: "unknown" };
}

function localBaseUrl(value) {
  if (!value) fail("SIGNALS_BASE_URL is required for a live post");
  let url;
  try {
    url = new URL(value);
  } catch {
    fail("SIGNALS_BASE_URL is not a URL");
  }
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password ||
    (url.pathname !== "/" && url.pathname !== "") ||
    url.search ||
    url.hash
  ) {
    fail("SIGNALS_BASE_URL must be a local HTTP origin");
  }
  return url.origin;
}

/** What this skill says it can do, when it asks for the job of a LinkedIn repost. */
const REPOST_ADAPTER = "linkedin-quote";

async function readJson(fetchImpl, url) {
  let response;
  try {
    response = await fetchImpl(url, { signal: AbortSignal.timeout(10_000) });
  } catch {
    fail("Signals is unavailable; no public post was submitted");
  }
  if (!response.ok) {
    const { error } = (await response.json().catch(() => null)) ?? {};
    fail(`Signals returned HTTP ${response.status}${typeof error === "string" && error ? `: ${error}` : ""}`);
  }
  try {
    return await response.json();
  } catch {
    fail("Signals returned invalid JSON");
  }
}

function equalArray(left, right) {
  return JSON.stringify(left ?? []) === JSON.stringify(right ?? []);
}

function matchesAsset(filePath, asset) {
  if (typeof filePath !== "string" || !filePath.trim() || !asset) return false;
  const normalized = filePath.replace(/\\/g, "/");
  const basename = normalized.split("/").pop();
  if (asset.path && (filePath === asset.path || normalized === String(asset.path).replace(/\\/g, "/"))) {
    return true;
  }
  if (asset.storagePath) {
    const storageNormalized = String(asset.storagePath).replace(/\\/g, "/");
    if (normalized === storageNormalized || normalized.endsWith(`/${storageNormalized}`)) {
      return true;
    }
  }
  if (asset.filename && basename === asset.filename) {
    return true;
  }
  return false;
}

/**
 * Fail closed before a public browser click unless the supplied text and target
 * still match a live Signals job and an existing Content item.
 */
async function verifyPublishJob({ payload, platform, baseUrl, fetchImpl = fetch }) {
  const jobId = String(payload?.jobId ?? "").trim();
  const contentItemId = String(payload?.contentItemId ?? "").trim();
  if (!jobId || !contentItemId) {
    fail("payload.jobId and payload.contentItemId are required for a live post");
  }
  const origin = localBaseUrl(baseUrl);
  const isRepost = platform === "linkedin" && payload.kind === "quote";
  const jobResponse = await readJson(
    fetchImpl,
    `${origin}/api/content/publish-jobs/${encodeURIComponent(jobId)}${isRepost ? `?adapter=${REPOST_ADAPTER}` : ""}`
  );
  const job = jobResponse?.job;
  if (jobResponse?.success !== true || job?.id !== jobId) fail("publish job was not found");
  if (job.contentItemId !== contentItemId) fail("job points to a different Content item");
  // A repost that another run has taken may be out, whatever became of the job since.
  if (isRepost && (job.targets ?? []).some((target) => target.platform === platform && target.repostRun && target.status !== "published")) {
    throw { message: "another run has taken this job", errorCode: "verify_uncertain", isTaken: true };
  }
  if (job.status !== "publishing" || job.stale) fail("job is not actively publishing");
  if (!Array.isArray(job.payload?.platforms) || !job.payload.platforms.includes(platform)) {
    fail("job does not include this platform");
  }
  if (
    String(job.payload.text ?? "") !== String(payload.text ?? "") ||
    !equalArray(job.payload.threadTexts, payload.threadTexts)
  ) {
    fail("browser payload differs from the queued post text");
  }
  if (String(job.payload.kind || "original") !== String(payload.kind || "original")) {
    fail("browser payload differs from the queued post kind");
  }
  if (
    String(job.payload.sourcePostUrl || "") !== String(payload.sourcePostUrl || "") ||
    String(job.payload.sourcePostId || "") !== String(payload.sourcePostId || "")
  ) {
    fail("browser payload differs from the queued source post");
  }
  const { author, opening } = job.payload.sourcePost ?? {};
  if (author !== payload.sourcePost?.author || opening !== payload.sourcePost?.opening) {
    fail("browser payload differs from the approved author and first words of the source post");
  }
  const mediaIds = Array.isArray(job.payload.mediaAssetIds) ? job.payload.mediaAssetIds : [];
  const mediaPaths = Array.isArray(payload.mediaPaths) ? payload.mediaPaths.flat(Infinity) : [];
  if (mediaIds.length !== mediaPaths.length || mediaPaths.some((path) => typeof path !== "string" || !path)) {
    fail("browser payload omits queued media");
  }

  const matchingTargets = (job.targets ?? []).filter(
    (target) => target.platform === platform && target.status === "publishing"
  );
  const target = payload.targetId
    ? matchingTargets.find((candidate) => candidate.targetId === payload.targetId)
    : matchingTargets.length === 1 ? matchingTargets[0] : null;
  if (!target) fail("the requested platform target is not actively publishing");
  if (target.expectedHandle && target.expectedHandle !== payload.expectedHandle) {
    fail("browser payload differs from the queued account identity");
  }

  const itemResponse = await readJson(
    fetchImpl,
    `${origin}/api/content/${encodeURIComponent(contentItemId)}`
  );
  if (itemResponse?.item?.id !== contentItemId) fail("Content item was not found");
  if (itemResponse.item.status !== "publishing") fail("Content item is not publishing");
  const itemPlatforms = String(itemResponse.item.platformTarget ?? "").split(",");
  if (!itemPlatforms.includes(platform)) fail("Content item belongs to another platform");

  if (mediaIds.length) {
    const mediaResponse = await readJson(
      fetchImpl,
      `${origin}/api/media?contentItemId=${encodeURIComponent(contentItemId)}`
    );
    const attachedAssets = new Map(
      (mediaResponse?.assets ?? []).map((asset) => [asset.id, asset])
    );
    for (let i = 0; i < mediaIds.length; i++) {
      const id = mediaIds[i];
      const asset = attachedAssets.get(id);
      if (!asset) fail("queued media is not attached to the Content item");
      if (!matchesAsset(mediaPaths[i], asset)) {
        fail("browser payload media does not match the attached Content asset");
      }
    }
  }
  return { jobId, contentItemId, targetId: target.targetId ?? null };
}

/**
 * Asks Signals once to give the job of a LinkedIn repost to this run ("take"), or tells it that this run
 * posted nothing ("give_back"). `answer` is null when no clear one came: then the script doesn't know
 * who holds the job.
 */
async function askForRepostJob(action, { payload, run, baseUrl, fetchImpl = fetch }) {
  const url = `${localBaseUrl(baseUrl)}/api/content/publish-jobs/${encodeURIComponent(String(payload.jobId))}`;
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, run, adapter: REPOST_ADAPTER, targetId: payload.targetId }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = await response.json();
    if (response.ok && body?.success === true) return { answer: "done" };
    return { answer: response.status === 409 ? "refused" : null, code: body?.code, error: body?.error };
  } catch {
    return { answer: null };
  }
}

module.exports = { askForRepostJob, localBaseUrl, verifyPublishJob };
