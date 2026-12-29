"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { PublishJobKind, PublishJobTarget, PublishPlatformTarget } from "@/lib/publish/types";

export type PublishJobSummary = {
  id: string;
  contentItemId: string;
  status: string;
  targets: PublishJobTarget[];
  payload: {
    text: string;
    platforms: PublishPlatformTarget[];
    mediaAssetIds: string[];
    kind?: PublishJobKind;
    sourcePostUrl?: string;
    threadTexts?: string[];
  };
  rtxWorkspaceSlug: string | null;
  rtxThreadSlug: string | null;
  stale: boolean;
  /** The attempt of this post that hasn't reported anything for a long time: this job or an earlier one. */
  stalledJobId: string | null;
  /** An attempt of this post waits or runs: this job or an earlier one. */
  hasOpenAttempt: boolean;
  /** An agent reported the post as published for every profile of this job, on this attempt or on another one. */
  publishedEverywhere: boolean;
  /** Every attempt that is reported as published had another text or other media than this job. */
  publishedAsOther: boolean;
  threadPath: string | null;
  error?: string | null;
  errorCode?: string | null;
};

type DerivedKey = "stalledJobId" | "hasOpenAttempt" | "publishedAsOther";

const POLL_MS = 5000;
const isOpen = ({ status }: { status: string }) => status === "queued" || status === "publishing";

const contentOf = ({ payload }: Pick<PublishJobSummary, "payload">) =>
  JSON.stringify([
    payload?.kind ?? "original", payload?.sourcePostUrl ?? "", payload?.text?.trim() ?? "", payload?.threadTexts ?? [], payload?.mediaAssetIds ?? [],
  ]);
const isSamePost = (one: Pick<PublishJobSummary, "payload">, other: Pick<PublishJobSummary, "payload">) => contentOf(one) === contentOf(other);

/**
 * The last publish job of each item: null when it has none, undefined while that isn't known. A read that fails
 * leaves what was known, and the jobs are read again until each item's are known.
 */
export function usePublishJobs(contentItemIds: string[]) {
  const [jobsByItemId, setJobsByItemId] = useState<Record<string, PublishJobSummary | null>>({});
  const fetchJobs = useCallback(async () => {
    if (contentItemIds.length === 0) return;

    const results = await Promise.all(
      contentItemIds.map(async (id) => {
        try {
          const res = await fetch(`/api/content/publish-jobs?contentItemId=${encodeURIComponent(id)}`);
          if (!res.ok) return [id, undefined] as const;
          const data = await res.json();
          const jobs = (data.jobs ?? []) as Omit<PublishJobSummary, DerivedKey>[];
          const latest = jobs[0]
            ? {
                ...jobs[0],
                stalledJobId: jobs.find(({ stale }) => stale)?.id ?? null,
                hasOpenAttempt: jobs.some(isOpen),
                publishedAsOther: !jobs.some((job) => job.targets.some(({ status }) => status === "published") && isSamePost(job, jobs[0])),
              }
            : null;
          return [id, latest] as const;
        } catch {
          return [id, undefined] as const;
        }
      })
    );

    setJobsByItemId((prev) => {
      const next = { ...prev };
      for (const [id, job] of results) {
        if (job !== undefined) next[id] = job;
      }
      return next;
    });
    return new Map(results);
  }, [contentItemIds]);

  const prevTerminalRef = useRef<Set<string>>(new Set());

  const needsPolling = contentItemIds.some((id) => {
    const job = jobsByItemId[id];
    return job === undefined || Boolean(job?.hasOpenAttempt);
  });

  useEffect(() => {
    void fetchJobs();
  }, [fetchJobs]);

  useEffect(() => {
    if (!needsPolling) return;
    const timer = setInterval(() => void fetchJobs(), POLL_MS);
    return () => clearInterval(timer);
  }, [needsPolling, fetchJobs]);

  const checkTerminalTransitions = useCallback(
    (onTerminal: () => void) => {
      const terminal = new Set<string>();
      for (const id of contentItemIds) {
        const job = jobsByItemId[id];
        if (
          job &&
          (job.status === "completed" ||
            job.status === "partial" ||
            job.status === "failed" ||
            job.status === "superseded")
        ) {
          // An earlier attempt that ends later changes the post, too.
          terminal.add(`${id} ${job.hasOpenAttempt}`);
        }
      }
      const prev = prevTerminalRef.current;
      let transitioned = false;
      for (const key of terminal) {
        if (!prev.has(key)) {
          const job = jobsByItemId[key.split(" ")[0]];
          if (job && (job.status === "completed" || job.status === "partial" || job.status === "failed")) {
            transitioned = true;
          }
        }
      }
      prevTerminalRef.current = terminal;
      if (transitioned) onTerminal();
    },
    [contentItemIds, jobsByItemId]
  );

  return { jobsByItemId, fetchJobs, checkTerminalTransitions };
}
