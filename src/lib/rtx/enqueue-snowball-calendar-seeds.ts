import { createHash } from "node:crypto";
import {
  reserveCalendarIntent, acceptCalendarIntent, rejectCalendarIntent, retainedCalendarIntent, reserveCalendarDeployment,
  FINAL_CALENDAR_REJECTION_CODES, calendarProposalDigest, rejectedCalendarProposal, rejectFinalCalendarIntent,
} from "@/lib/db/queries/snowball-calendar-submissions";
import {
  resolveNetworkSnowballDispatchThread,
  resolveSignalsRtxWorkspaceSlug,
} from "@/lib/rtx/cli-provisioning";
import {
  SNOWBALL_SEED_CLAIM_TTL_MS,
  claimSeedWithSchedule,
  confirmSeed,
  findRecentlyQueuedSeedHashes,
  pruneSnowballSeedLedger,
  releaseSeedClaim,
} from "@/lib/db/queries/snowball-seed-ledger";
import { type EnvLike } from "@/lib/rtx/env";
import { trustedCalendarOrigin } from "@/lib/rtx/calendar-origin";
import { ensureCalendarConnectionBinding } from "@/lib/rtx/calendar-connection";
import { calendarFetch } from "@/lib/rtx/calendar-fetch";
import { resolveSignalsBaseUrlFromEnv } from "@/lib/rtx/resolve-signals-base-url";
import {
  NETWORK_SNOWBALL_TEMPLATE_NAME,
  sanitizeNetworkSnowballConfigRecord,
} from "@/lib/workflows/network-snowball";
import {
  fetchPublicSnowballSource,
  PUBLIC_SOURCE_READ_TIMEOUT_MS,
  type PublicSourceTransport,
} from "@/lib/workflows/snowball-sources/public-fetch";
import type { UnreadableSnowballSource } from "@/lib/workflows/snowball-sources/types";
import { resolveSnowballSourceUrl } from "@/lib/workflows/snowball-sources/url";
import {
  checkXPostReadable,
  isXPostSource,
  X_POST_UNREADABLE_CODE,
} from "@/lib/workflows/snowball-sources/x-post";
import type { SnowballSeedScoutConfig, SnowballSeedScoutDeploymentState } from "@/lib/workflows/snowball-seed-scout";

export interface EnqueueSnowballSeedInput {
  url: string;
  platform?: string | null;
  producerRunId?: string | null;
  scheduledAt?: string | null;
}

export type EnqueueSnowballSeedsResult =
  | {
      success: true;
      queued: Array<{
        url: string;
        calendarEventUuid: string | null;
        externalTaskUuid: string | null;
        scheduledAt: string;
        admissionState: string;
        submissionRequestKey: string;
      }>;
      /** Seeds intentionally not queued (blank URL, X post that can't be read) — not an error. */
      skipped: string[];
      /** Why a skipped seed was skipped. Every URL here is also in `skipped`; blank URLs have no entry. */
      skippedReasons: Array<{ url: string; code: string; reason: string }>;
      /** Seeds already queued inside the dedupe window — not an error. */
      deduped: string[];
      /** Seeds the calendar API rejected; the caller must surface these as failures. */
      failed: Array<{ url: string; reason: string; status?: number; code?: string; rejection?: unknown }>;
      /** Seeds left unattempted because the batch ran out of time. */
      deferred: string[];
    }
  | { success: false; error: string };

/**
 * Per-seed calendar POST budget. Must stay well under
 * SNOWBALL_SEED_CLAIM_TTL_MS so a request cannot outlive its own claim.
 */
const CALENDAR_POST_TIMEOUT_MS = 60_000;

/**
 * Whole-batch budget. `enqueue.sh` gives this route 120s, so a sequential batch
 * of slow POSTs must stop short of that: blowing the caller's deadline makes the
 * scout retry seeds that may already be on the calendar.
 */
const ENQUEUE_BATCH_BUDGET_MS = 90_000;

/** Below this there is not enough budget left to be worth starting a POST. */
const MIN_POST_BUDGET_MS = 5_000;

/**
 * How long one call may spend reading X posts before it proposes them (#756). Reads run one after
 * the other, so without this limit a slow X would use up the batch budget that the POSTs need.
 */
export const X_POST_READ_BUDGET_MS = 45_000;

/**
 * How many calendar POSTs may be in flight at once.
 *
 * Sequential posting made a slow calendar defer most of the batch: 20 seeds at a
 * 60s ceiling cannot fit the caller's 120s deadline. Running a few concurrently
 * keeps wall time near a single request while still bounding the burst — the
 * route accepts a caller-supplied list, so this must not scale with input size.
 */
const CALENDAR_POST_CONCURRENCY = 4;

function hashUrl(url: string): string {
  return createHash("sha256").update(url.trim()).digest("hex");
}

/** Calendar titles must stay readable; never embed a truncated post URL (breaks Facebook pfbid links). */
export function formatSnowballCalendarTitle(url: string): string {
  const prefix = "[Signals] Snowball";
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^www\./, "");
    const parts = parsed.pathname.split("/").filter(Boolean);
    if (parts.length >= 2) {
      return `${prefix}: ${host}/${parts.slice(0, 2).join("/")}`;
    }
    return `${prefix}: ${host}${parsed.pathname}`;
  } catch {
    return prefix;
  }
}

/**
 * The dispatcher's whole job (#679): send one request, repeat it until the run has a result, report
 * that result. The endpoint decides what to report; the numbers here only bound the turn.
 */
export function snowballDispatchPrompt(signalsBaseUrl: string): string {
  return [
    "This is a dispatcher-only task. Do not inspect files, source code, package metadata, skills, or implementation details.",
    `Copy the JSON object inside <calendar_dispatch_context> below unchanged and POST it as application/json to ${signalsBaseUrl}/api/snowball-seed-scout/calendar-dispatch. Allow 180 seconds for the answer.`,
    "The Signals endpoint resolves the template and starts the workflow using the bounded post link in queueMeta.seedValue. Sending the same request again never starts a second run; it only asks how the run is doing.",
    "Then do what calendarTaskAction in the answer says, whatever the HTTP status is:",
    "- complete: run the complete command exactly as webhook_auth gives it.",
    "- fail: run the fail command exactly as webhook_auth gives it, with calendarTaskError as its message.",
    "- wait: the run has no result yet. Wait 60 seconds, then send the same request again.",
    "Also wait 60 seconds and send the same request again when there is no answer or the answer has no calendarTaskAction. Stop after 15 requests or 15 minutes, whichever comes first. If there is still no complete or fail by then, run the complete command if the last answer has dispatchState=accepted, otherwise the fail command with the message 'Signals gave no result for the run in time. The run may still have started.'",
    "The commands use the assigned realtimex-task reporter. Do not add --run: this context has no RealTimeX run ID, and the workflowRunId Signals returns is not one. If the reporter answers with outcome not_sent, run the same command once more. If it refuses the report or the outcome is unknown, do not try another way: end the turn and state the error code.",
    "Report once, before you end this turn. Do not continue into the Snowball research workflow in this thread.",
  ].join("\n");
}

export async function enqueueSnowballCalendarSeeds(
  seeds: EnqueueSnowballSeedInput[],
  scoutConfig: SnowballSeedScoutConfig & Partial<Pick<SnowballSeedScoutDeploymentState, "templateId">>,
  env: EnvLike = process.env,
  fetchImpl: typeof fetch = calendarFetch,
  sourceTransport: PublicSourceTransport = fetchPublicSnowballSource,
): Promise<EnqueueSnowballSeedsResult> {
  const apiBase = trustedCalendarOrigin(env.REALTIMEX_CALENDAR_SUBMISSION_BASE_URL);
  const credential = env.REALTIMEX_CALENDAR_SUBMISSION_TOKEN;
  if (!apiBase || !credential) {
    return { success: false, error: "Signals is not connected for verified Calendar tasks. Restart it through RealTimeX Local Apps." };
  }

  const queued: Array<{
    url: string;
    calendarEventUuid: string | null;
    externalTaskUuid: string | null;
    scheduledAt: string;
    admissionState: string;
    submissionRequestKey: string;
  }> = [];
  const skipped: string[] = [];
  const skippedReasons: Array<{ url: string; code: string; reason: string }> = [];
  const deduped: string[] = [];
  const failed: Array<{ url: string; reason: string; status?: number; code?: string; rejection?: unknown }> = [];
  const deferred: string[] = [];
  const batchDeadline = Date.now() + ENQUEUE_BATCH_BUDGET_MS;
  let workspaceSlug = env.SIGNALS_RTX_WORKSPACE_SLUG?.trim() || "signals";
  try {
    workspaceSlug = await resolveSignalsRtxWorkspaceSlug(env, fetchImpl);
  } catch {
    // Fall back to configured slug when RTX CLI resolution is unavailable.
  }

  // Resolve the handoff target before any seed is claimed. A thread we cannot
  // resolve must abort the batch: queueing against a known-bad thread would claim
  // and confirm the seeds, deduping them permanently against a dispatch that can
  // never succeed. Failing here leaves every seed retryable on the next tick.
  let dispatchThreadSlug: string;
  try {
    dispatchThreadSlug = await resolveNetworkSnowballDispatchThread(
      workspaceSlug,
      env,
      fetchImpl,
    );
  } catch (error) {
    return {
      success: false,
      error:
        error instanceof Error
          ? error.message
          : "Could not resolve the Network Snowball dispatch thread",
    };
  }

  const platformHosts: Record<string, readonly string[]> = { x: ["x.com", "twitter.com"], linkedin: ["linkedin.com", "lnkd.in"], facebook: ["facebook.com"] };
  const platforms = [...new Set(scoutConfig.platforms)].sort();
  if (!platforms.length || platforms.some((platform) => !platformHosts[platform])) return { success: false, error: "The Scout configuration contains an unsupported platform." };
  const hosts = [...new Set(platforms.flatMap((platform) => platformHosts[platform]))].sort();
  const templateName = scoutConfig.networkSnowballTemplateName || NETWORK_SNOWBALL_TEMPLATE_NAME;
  const signalsBaseUrl = resolveSignalsBaseUrlFromEnv(env);
  const definition = {
    version: 1, label: templateName, titleFormat: "[Signals] Snowball",
    instructions: snowballDispatchPrompt(signalsBaseUrl), dispatchKind: "workflow.run", workflowTemplate: templateName,
    callbackUrl: `${signalsBaseUrl}/api/snowball-seed-scout/calendar-dispatch`,
    workflowRunConfig: { seedType: "source_url", focus: scoutConfig.snowballFocus },
    dataSchema: { type: "object", additionalProperties: false, required: ["seedValue", "platform"], properties: {
      seedValue: { type: "string", minLength: 1, maxLength: 4096, format: "uri", schemes: ["https"], hosts },
      platform: { type: "string", minLength: 1, maxLength: 100, enum: platforms },
    } }, fieldLabels: { seedValue: "Post link", platform: "Platform" },
  };
  // Every new intent records the producer that sends it, deployed Scout or not:
  // an unbound intent could later be resent under another producer.
  const binding = await ensureCalendarConnectionBinding(env, fetchImpl);
  if (scoutConfig.templateId && !binding) {
    return { success: false, error: "The host has not confirmed this Scout deployment's Calendar identity. Restart Signals through RealTimeX Local Apps and retry." };
  }
  // Host idempotency is scoped to (owner, producer, requestKey). An unresolved
  // intent may only be resent by the producer and installation that first sent
  // it; a credential rotation under the same producer keeps the same binding.
  const producerBindingOf = (value: { producerId: string; installationRef: string }) =>
    hashUrl(JSON.stringify([value.producerId, value.installationRef]));
  const sendingProducerBinding = binding ? producerBindingOf(binding) : null;
  const deployment = binding && scoutConfig.templateId ? reserveCalendarDeployment(
    hashUrl(JSON.stringify([binding.producerId, binding.installationRef, workspaceSlug, dispatchThreadSlug, scoutConfig.templateId])),
    hashUrl(JSON.stringify(definition)),
  ) : null;

  // Rows past the dedupe window can never match again; dropping them here keeps
  // the ledger bounded without needing a separate sweeper.
  pruneSnowballSeedLedger();

  // #756: an X post is proposed only when Signals can read it, because a run can't work without its
  // text. Reads are serialized, share one time budget, and happen at most once per link and call.
  type XPostRead = UnreadableSnowballSource | "readable" | "already_claimed" | "out_of_time";
  const isAlreadyClaimed = (urlHash: string) => findRecentlyQueuedSeedHashes([urlHash]).has(urlHash);
  const xPostReads = new Map<string, Promise<XPostRead>>();
  let previousXPostRead: Promise<unknown> = Promise.resolve();
  let xPostReadBudgetMs = X_POST_READ_BUDGET_MS;
  const readXPost = async (urlHash: string, url: string): Promise<XPostRead> => {
    // An overlapping call may have claimed the link while this one waited for its turn.
    if (isAlreadyClaimed(urlHash)) return "already_claimed";
    const timeoutMs = Math.min(
      PUBLIC_SOURCE_READ_TIMEOUT_MS,
      xPostReadBudgetMs,
      batchDeadline - MIN_POST_BUDGET_MS - Date.now(),
    );
    if (timeoutMs <= 0) return "out_of_time";
    const startedAt = Date.now();
    const unreadable = await checkXPostReadable({ url, transport: sourceTransport, timeoutMs });
    const elapsedMs = Date.now() - startedAt;
    xPostReadBudgetMs -= elapsedMs;
    // Cut short by this call's budget rather than by the reader's own limit: that says nothing
    // about the post, so leave it for the next tick.
    const usedWholeTimeout = elapsedMs >= timeoutMs - 50; // Timers can fire a moment early.
    if (unreadable && timeoutMs < PUBLIC_SOURCE_READ_TIMEOUT_MS && usedWholeTimeout) {
      return "out_of_time";
    }
    return unreadable ?? "readable";
  };
  const readXPostOnce = (urlHash: string, url: string): Promise<XPostRead> => {
    const known = xPostReads.get(urlHash);
    if (known) return known;
    const read = previousXPostRead.then(() => readXPost(urlHash, url));
    previousXPostRead = read;
    xPostReads.set(urlHash, read);
    return read;
  };

  const processSeed = async (seed: EnqueueSnowballSeedInput): Promise<void> => {
    const url = String(
      sanitizeNetworkSnowballConfigRecord({
        seedType: "source_url",
        seedValue: String(seed.url || ""),
      }).seedValue ?? "",
    ).trim();
    if (!url) {
      skipped.push(url);
      return;
    }

    const dedupeKey = hashUrl(url);
    const retained = retainedCalendarIntent(dedupeKey);
    const hostname = new URL(url).hostname;
    const inferred = Object.keys(platformHosts).find((platform) => platformHosts[platform].includes(hostname));
    const platform = String(seed.platform || inferred || "").trim().toLowerCase();
    if (!inferred || (!retained && (platform !== inferred || !platforms.includes(platform as typeof platforms[number])))) {
      failed.push({ url, reason: "This post link and platform are not supported by the deployed Scout configuration." });
      return;
    }

    if (!sendingProducerBinding) {
      // Fail closed before any claim: without a confirmed producer, a new intent
      // would be stored unbound and a retained one cannot be matched to its sender.
      failed.push({
        url,
        reason: "The host has not confirmed which RealTimeX installation Signals sends Calendar proposals from, so nothing was sent. Restart Signals through RealTimeX Local Apps and retry.",
        code: "CALENDAR_PRODUCER_UNCONFIRMED",
      });
      return;
    }

    // Everything the proposal asks for except its per-offer due time and key.
    const proposal = { target: { workspaceSlug, threadSlug: dispatchThreadSlug },
      template: { definition }, data: { seedValue: url, platform },
      ...(deployment?.predecessorTemplateDigest ? { predecessorTemplateDigest: deployment.predecessorTemplateDigest } : {}),
    };
    if (!retained) {
      // RealTimeX refused this exact proposal under its template contract;
      // sending it again under a new key would be refused the same way.
      const proposalDigest = calendarProposalDigest(proposal);
      const rejected = proposalDigest ? rejectedCalendarProposal(dedupeKey, proposalDigest) : null;
      if (rejected) {
        failed.push({
          url,
          reason: `RealTimeX rejected this Calendar proposal (${rejected.rejectionCode}); it is not sent again until the Scout's proposal for this post changes.`,
          code: "CALENDAR_SUBMISSION_REJECTED",
          rejection: { code: rejected.rejectionCode, requestKey: rejected.requestKey },
        });
        return;
      }
    }

    // Read before the claim, so a skipped link stays free for a later offer. A retained proposal is
    // settled as before, and a link that is already queued or in flight is answered as deduped below.
    if (
      !retained
      && isXPostSource(resolveSnowballSourceUrl(url))
      && !isAlreadyClaimed(dedupeKey)
    ) {
      const read = await readXPostOnce(dedupeKey, url);
      if (read === "out_of_time") {
        deferred.push(url);
        return;
      }
      if (typeof read === "object") {
        skipped.push(url);
        skippedReasons.push({ url, code: X_POST_UNREADABLE_CODE, reason: `${read.message} The link was not proposed.` });
        return;
      }
    }

    const remainingBudget = batchDeadline - Date.now();
    if (remainingBudget < MIN_POST_BUDGET_MS) {
      // Stop cleanly rather than overrunning the caller's deadline. Nothing has
      // been claimed for this seed yet, so the next tick picks it up untouched.
      deferred.push(url);
      return;
    }

    // Signals owns "which seeds exist", so a post already queued must not be sent
    // again: the scout has no memory across ticks and the calendar ingest path we
    // use does not enforce queueMeta.dedupeKey. Claim before the POST so two
    // overlapping runs cannot both queue the same URL.
    const reservation = claimSeedWithSchedule(
      {
        urlHash: dedupeKey,
        url,
        platform: seed.platform ?? null,
        producerRunId: seed.producerRunId ?? null,
      },
      {
        saltMinMinutes: scoutConfig.saltMinMinutes,
        saltMaxMinutes: scoutConfig.saltMaxMinutes,
        explicitScheduledAtIso: seed.scheduledAt,
      },
    );
    if (!reservation) {
      deduped.push(url);
      return;
    }

    const { claimToken, scheduledAtIso: scheduledAt } = reservation;
    const body = { dueAt: scheduledAt, ...proposal };
    const intent = reserveCalendarIntent(dedupeKey, body, deployment, sendingProducerBinding);
    // Accepted or not, a stored intent is resent only by the producer that first
    // sent it: host idempotency is per producer, so another producer's host would
    // create a second event. An intent with no stored binding (written before
    // bindings existed) cannot be matched to its sender, so it is treated as
    // another producer's.
    const sameProducer = intent.producerBinding !== null && intent.producerBinding === sendingProducerBinding;
    if (!sameProducer) {
      // Fail closed, and never mint a new key: it could duplicate an event the
      // original host accepted.
      releaseSeedClaim(dedupeKey, claimToken);
      failed.push({
        url,
        reason: intent.acceptedAt === null
          ? "An earlier Calendar proposal for this post was sent by a different RealTimeX installation and its outcome is unknown; it stays unresolved and is not sent again from this one."
          : "An earlier Calendar proposal for this post was accepted through a different RealTimeX installation; it is not sent again from this one.",
        code: "CALENDAR_PRODUCER_CHANGED",
      });
      return;
    }
    const stableBody = intent.intentJson;

    try {
      const storedIntent: unknown = JSON.parse(stableBody);
      if (!storedIntent || typeof storedIntent !== "object" || Array.isArray(storedIntent) ||
          !("dueAt" in storedIntent) || typeof storedIntent.dueAt !== "string" ||
          !Number.isFinite(new Date(storedIntent.dueAt).getTime())) {
        throw new Error("The original Calendar intent cannot be read. Keep this occurrence unresolved.");
      }
      const stableScheduledAt = storedIntent.dueAt;
      const response = await fetchImpl(new URL("/api/calendar-agent-submissions", apiBase).href, {
        method: "POST",
        redirect: "error",
        headers: {
          "content-type": "application/json",
          authorization: `RealtimeX-Local-App ${credential}`,
        },
        body: stableBody,
        // Bound the request well inside the claim TTL: a POST that outlived its
        // own claim could be taken over mid-flight and queue the URL twice.
        signal: AbortSignal.timeout(
          Math.min(CALENDAR_POST_TIMEOUT_MS, remainingBudget),
        ),
      });
      const payload = (await response.json().catch(() => ({}))) as {
        eventUuid?: string;
        templateDigest?: string;
        admissionState?: string;
        code?: string;
        reason?: string;
        taskUuid?: string;
        error?: string;
      };

      if (!response.ok) {
        // The host validates a body before it looks up an earlier submission
        // under the same key, so a refusal alone never proves that no event
        // exists. Only a status read under this same producer answering
        // CALENDAR_SUBMISSION_NOT_FOUND does. Keep the live claim meanwhile.
        const missingAtHost = async () => {
          try {
            const status = await fetchImpl(new URL(`/api/calendar-agent-submissions/${encodeURIComponent(intent.requestKey)}`, apiBase).href, {
              method: "GET", redirect: "error", headers: { authorization: `RealtimeX-Local-App ${credential}` },
              signal: AbortSignal.timeout(Math.min(CALENDAR_POST_TIMEOUT_MS, Math.max(1, batchDeadline - Date.now()))),
            });
            const result = await status.json().catch(() => ({})) as { code?: string };
            return status.status === 404 && result.code === "CALENDAR_SUBMISSION_NOT_FOUND";
          } catch { return false; /* Keep the original unresolved intent when reconciliation is unavailable. */ }
        };
        if (response.status === 400 && payload.code === "CALENDAR_PREDECESSOR_INVALID" && deployment?.deploymentKey === intent.deploymentKey) {
          // A typed rejection plus that status read permit recovery only when
          // confirmed history proves immutable self-reference.
          if (await missingAtHost()) rejectCalendarIntent(intent.requestKey, deployment.deploymentKey, claimToken);
        } else if (response.status === 400 && typeof payload.code === "string" && FINAL_CALENDAR_REJECTION_CODES.includes(payload.code)) {
          // A refusal decided by the body against the template contract: once
          // proven, record it so this body is not rebuilt and sent again
          // (#647). Every other refusal, 401/403/409/429/5xx included, keeps
          // its original intent.
          if (await missingAtHost()) rejectFinalCalendarIntent(intent.requestKey, payload.code, claimToken);
        }
        // Release so the seed stays retryable rather than blocked by our own claim.
        releaseSeedClaim(dedupeKey, claimToken);
        failed.push({
          url,
          reason: payload.error || `calendar API responded ${response.status}`,
          status: response.status, code: payload.code, rejection: payload,
        });
        return;
      }

      const calendarEventUuid = payload.eventUuid ?? null;
      const externalTaskUuid = payload.taskUuid ?? null;
      if (!calendarEventUuid || !payload.admissionState) throw new Error("Calendar did not return a submission receipt");
      acceptCalendarIntent(intent.requestKey, calendarEventUuid, payload.admissionState, payload.templateDigest);
      confirmSeed(dedupeKey, claimToken, calendarEventUuid, stableScheduledAt);
      queued.push({ url, calendarEventUuid, externalTaskUuid, scheduledAt: stableScheduledAt, admissionState: payload.admissionState, submissionRequestKey: intent.requestKey });
    } catch (error) {
      // Every thrown request error is ambiguous. A timeout, a connection reset,
      // and a bare `fetch failed` can all occur after the server committed but
      // before the response arrived, so none of them prove the event was not
      // created. HTTP errors above release the worker claim but retain the
      // original request unless a typed rejection plus a missing-key status
      // read proves it was not accepted. Keep this ambiguous claim until TTL rather than
      // retrying straight into a duplicate.
      const detail = error instanceof Error ? error.message : "request failed";
      failed.push({
        url,
        reason: `calendar request failed before a response (${detail}); outcome unknown, retry deferred to ${Math.round(
          SNOWBALL_SEED_CLAIM_TTL_MS / 60_000,
        )}m claim expiry`,
      });
    }
  };

  // Drain a shared queue from a fixed number of workers. Recursive rather than a
  // `while` loop so each worker awaits one request at a time without serializing
  // the whole batch behind a single chain.
  const pending = [...seeds];
  const drain = async (): Promise<void> => {
    const seed = pending.shift();
    if (!seed) return;
    await processSeed(seed);
    return drain();
  };

  await Promise.all(
    Array.from({ length: Math.min(CALENDAR_POST_CONCURRENCY, pending.length) }, () =>
      drain(),
    ),
  );

  return { success: true, queued, skipped, skippedReasons, deduped, failed, deferred };
}
